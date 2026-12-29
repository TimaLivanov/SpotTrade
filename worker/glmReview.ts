import { parseJsonObject, routerAiChatDetailed } from "./ai";
import { fetchCandles, subrequestBudgetLeft } from "./exchanges";
import { glmBudgetState } from "./glmBudget";
import type { Env } from "./types";

/**
 * GLM second opinion on controversial (missed) signals, run in the background
 * every 15 minutes (never on the live entry path — Groq stays there for speed).
 *
 * Batch mode: 5–10 signals are reviewed in ONE GLM request (1–2 requests per
 * tick), so the 24/day signal_review cap buys up to 240 reviews a day and the
 * worst-case budget of a single call stays small.
 *
 * Controversial signals:
 *  - execution-rejected signals where Groq said buy (slots/balance/maker);
 *  - signals where Groq said hold with a confident/strong technical setup.
 *
 * Each review is stored in glm_signal_reviews, then evaluated against the
 * actual price at +1h/+4h/+24h, the 24h high/low and the first hit of the
 * signal's take-profit/stop-loss. The stats (including missed profit: how much
 * the missed entry would have gained or avoided) are passed to analyzeBot.
 */

export interface GlmReviewSummary {
  collected: number;
  reviewed: number;
  evaluated: number;
  requests: number;
  skipped_budget: number;
  failed: number;
  stats: GlmReviewStats;
}

export interface GlmReviewStats {
  total: number;
  approved: number;
  held: number;
  evaluated: number;
  approved_avg_1h: number | null;
  approved_avg_4h: number | null;
  approved_avg_24h: number | null;
  held_avg_1h: number | null;
  held_avg_4h: number | null;
  held_avg_24h: number | null;
  /** GLM rejected (hold) but the missed entry rose: average/max favorable move within 24h, %. */
  held_missed_profit_avg: number | null;
  held_missed_profit_max: number | null;
  /** Drawdown GLM avoided by rejecting the entry (average depth of the drop, %). */
  held_avoided_loss_avg: number | null;
  /** GLM approved (buy) but Groq/execution missed the entry: average/max favorable move, %. */
  approved_missed_profit_avg: number | null;
  approved_missed_profit_max: number | null;
  approved_avoided_loss_avg: number | null;
  /** Average hypothetical result of entering at signal entry with its stop/target (first hit). */
  hypothetical_avg_pct: number | null;
  tp_first: number;
  sl_first: number;
  neither: number;
  both: number;
}

/** Minimum signals per batch; smaller batches wait up to STARVATION_MINUTES. */
export const GLM_REVIEW_BATCH_MIN = 5;
export const GLM_REVIEW_BATCH_MAX = 10;
export const GLM_REVIEW_STARVATION_MIN = 60;

function num(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n !== 0 ? n : null;
}

function avg(values: Array<number | null | undefined>): number | null {
  const vals = values.filter((v): v is number => v != null && Number.isFinite(v));
  if (!vals.length) return null;
  return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

export async function collectControversialSignals(env: Env): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.bot_id, s.strategy_id, s.symbol, s.entry, s.stop_loss, s.take_profit,
            s.confidence, s.reason, s.features, s.ai_action, s.ai_confidence, s.ai_reason, s.decision, s.status
       FROM signals s
      WHERE s.created_at >= datetime('now', '-36 hours')
        AND s.entry IS NOT NULL
        AND (
          (s.status = 'rejected' AND s.ai_action = 'buy')
          OR (s.status = 'rejected' AND s.ai_action = 'hold' AND COALESCE(s.ai_confidence, 0) >= 0.55)
          OR (s.ai_action = 'hold' AND COALESCE(s.confidence, 0) >= 0.75 AND s.status != 'approved')
        )
      ORDER BY s.id DESC
      LIMIT 60`,
  ).all<any>();
  let collected = 0;
  for (const row of results || []) {
    const kind = row.ai_action === "hold" ? "groq_hold_strong" : "execution_rejected";
    const inserted = await env.DB.prepare(
      `INSERT OR IGNORE INTO glm_signal_reviews
         (signal_id, bot_id, strategy_id, symbol, kind, groq_action, groq_reason, technical_confidence,
          entry, stop_loss, take_profit, features)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        Number(row.id),
        row.bot_id ?? null,
        row.strategy_id ?? null,
        String(row.symbol),
        kind,
        row.ai_action ?? null,
        String(row.ai_reason || row.reason || "").slice(0, 600),
        Number(row.confidence ?? 0),
        Number(row.entry ?? 0),
        row.stop_loss ?? null,
        row.take_profit ?? null,
        String(row.features || "").slice(0, 4000),
      )
      .run();
    if (Number(inserted.meta?.changes ?? 0) > 0) collected += 1;
  }
  return collected;
}

function compactCandles(
  candles: Array<{ ts: number; open: number; high: number; low: number; close: number; volume: number }>,
  bars = 12,
) {
  return candles.slice(-bars).map((c) => ({
    t: new Date(c.ts).toISOString().slice(5, 16),
    o: +c.open.toFixed(6),
    h: +c.high.toFixed(6),
    l: +c.low.toFixed(6),
    c: +c.close.toFixed(6),
  }));
}

function compactFeatures(raw: unknown): unknown {
  const text = String(raw || "").trim();
  if (!text) return undefined;
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      const out: Record<string, unknown> = {};
      let budget = 900;
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        const size = k.length + (typeof v === "object" ? JSON.stringify(v).length : String(v).length);
        if (size > budget) continue;
        out[k] = v;
        budget -= size;
        if (budget <= 0) break;
      }
      return Object.keys(out).length ? out : undefined;
    }
  } catch {
    // fall through to a plain cut
  }
  return text.slice(0, 900);
}

interface BatchItem {
  row: any;
  priceNow: number | null;
  payload: Record<string, unknown>;
}

async function buildBatchItem(env: Env, row: any): Promise<BatchItem | null> {
  let candles: Array<{ ts: number; open: number; high: number; low: number; close: number; volume: number }> = [];
  if (subrequestBudgetLeft() >= 4) {
    try {
      candles = await fetchCandles(env, "okx", String(row.symbol), "1h", 48);
    } catch {
      // Without candles GLM can still judge from the stored features; but if we
      // have no price context at all, leave the row pending for the next tick.
    }
  }
  const priceNow = candles.length ? candles[candles.length - 1].close : null;
  if (!candles.length && !row.features) return null;
  const entry = Number(row.entry || 0);
  const moveSinceSignal = priceNow && entry ? round2(((priceNow - entry) / entry) * 100) : null;
  return {
    row,
    priceNow,
    payload: {
      signal_id: Number(row.signal_id),
      symbol: row.symbol,
      kind: row.kind,
      groq: { action: row.groq_action, reason: String(row.groq_reason || "").slice(0, 300) },
      technical_confidence: row.technical_confidence,
      entry: row.entry,
      stop_loss: row.stop_loss,
      take_profit: row.take_profit,
      price_now: priceNow,
      move_since_signal_pct: moveSinceSignal,
      features: compactFeatures(row.features),
      candles_1h: compactCandles(candles, 12),
    },
  };
}

const BATCH_SYSTEM =
  "Ты риск-менеджер крипто-спота (только спот, без плеча/шортов/усреднения). " +
  "Оцениваешь пачку спорных сигналов и отвечаешь строго JSON.";

function parseBatchReviews(parsed: any, items: BatchItem[]): Map<number, any> {
  const out = new Map<number, any>();
  const ids = new Set(items.map((it) => Number(it.row.signal_id)));
  let list: any[] = [];
  if (Array.isArray(parsed?.reviews)) list = parsed.reviews;
  else if (Array.isArray(parsed)) list = parsed;
  else if (parsed && typeof parsed === "object") {
    if (parsed.signal_id != null || parsed.action) list = [parsed];
    else {
      // Tolerate a map keyed by signal_id: {"123": {...}, "124": {...}}.
      for (const [key, value] of Object.entries(parsed)) {
        if (/^\d+$/.test(key) && value && typeof value === "object") {
          list.push({ signal_id: Number(key), ...(value as object) });
        }
      }
    }
  }
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const sid = Number((item as any).signal_id);
    if (ids.has(sid)) out.set(sid, item);
  }
  // Positional fallback: same-length answer without signal_id fields.
  if (!out.size && list.length === items.length) {
    items.forEach((it, index) => {
      const item = list[index];
      if (item && typeof item === "object") out.set(Number(it.row.signal_id), item);
    });
  }
  return out;
}

async function reviewBatch(env: Env, items: BatchItem[]): Promise<number> {
  const batchId = `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const maxTokens = Math.min(4096, 400 + 150 * items.length);
  const payload = {
    task:
      `Ниже ${items.length} спорных сигналов, которые бот не исполнил (отклонило исполнение или Groq сказал hold). ` +
      "Для каждого оцени сетап по цифрам и свечам: одобрил бы ты вход (buy) или отклонил (hold)? " +
      "Ответь строго JSON: {\"reviews\":[{\"signal_id\":<id>,\"action\":\"buy\"|\"hold\",\"confidence\":0..1," +
      "\"reason\":\"кратко по-русски, 1 предложение с цифрами\"}]} — по одному элементу на каждый сигнал, " +
      "signal_id из входных данных. Не предлагай плечо/шорт/усреднение.",
    signals: items.map((it) => it.payload),
  };
  const reply = await routerAiChatDetailed(
    env,
    [
      { role: "system", content: BATCH_SYSTEM },
      { role: "user", content: JSON.stringify(payload) },
    ],
    // Streaming batch filter: low reasoning is enough and cheaper.
    { json: true, temperature: 0.15, maxTokens, purpose: "signal_review", botId: null, reasoning: "low" },
  );
  const parsed = parseJsonObject<any>(reply.content);
  if (!parsed) throw new Error("GLM вернул ответ без JSON");
  const reviews = parseBatchReviews(parsed, items);
  if (!reviews.size) throw new Error("GLM не вернул вердикты ни по одному сигналу пакета");
  let updated = 0;
  for (const it of items) {
    const sid = Number(it.row.signal_id);
    const review = reviews.get(sid);
    if (!review) continue;
    const action = review.action === "buy" ? "buy" : "hold";
    const confidence = Math.max(0, Math.min(1, Number(review.confidence ?? 0.5)));
    const reason = String(review.reason || "").slice(0, 600);
    const res = await env.DB.prepare(
      `UPDATE glm_signal_reviews
          SET status = 'reviewed', glm_action = ?, glm_confidence = ?, glm_reason = ?,
              price_at_review = ?, reviewed_at = CURRENT_TIMESTAMP, batch_id = ?
        WHERE signal_id = ? AND status = 'pending'`,
    )
      .bind(action, confidence, reason, it.priceNow ?? it.row.entry ?? null, batchId, sid)
      .run();
    updated += Number(res.meta?.changes ?? 0);
  }
  return updated;
}

async function evaluateOne(env: Env, row: any): Promise<boolean> {
  const createdMs = Date.parse(String(row.created_at).replace(" ", "T") + "Z");
  const elapsedH = (Date.now() - createdMs) / 3_600_000;
  if (!Number.isFinite(elapsedH) || elapsedH < 0.9) return false;
  let candles: Array<{ ts: number; open: number; high: number; low: number; close: number; volume: number }> = [];
  try {
    candles = await fetchCandles(env, "okx", String(row.symbol), "1h", 72);
  } catch {
    return false;
  }
  if (!candles.length) return false;
  const entry = Number(row.entry || row.price_at_review || 0);
  if (!entry) return false;
  const after = candles.filter((c) => c.ts >= createdMs - 3_600_000);
  if (!after.length) return false;
  const pick = (hours: number) => {
    if (elapsedH < hours) return null;
    const target = createdMs + hours * 3_600_000;
    let best: (typeof after)[number] | null = null;
    for (const c of after) {
      if (c.ts <= target) best = c;
      else break;
    }
    return best ? best.close : after[after.length - 1].close;
  };
  const p1 = pick(1);
  const p4 = pick(4);
  const p24 = pick(24);
  const pct = (p: number | null) => (p == null ? null : round2(((p - entry) / entry) * 100));
  const window24 = after.filter((c) => c.ts <= createdMs + 24 * 3_600_000);
  const max24 = window24.length ? Math.max(...window24.map((c) => c.high)) : null;
  const min24 = window24.length ? Math.min(...window24.map((c) => c.low)) : null;
  const pctRaw = (p: number | null) => (p == null ? null : round2(((p - entry) / entry) * 100));
  const done = elapsedH >= 24;
  const tp = num(row.take_profit);
  const sl = num(row.stop_loss);
  let outcome: string | null = row.outcome ?? null;
  let hypothetical: number | null = row.hypothetical_pnl_pct == null ? null : Number(row.hypothetical_pnl_pct);
  if (done && window24.length) {
    const tpPct = tp ? round2(((tp - entry) / entry) * 100) : null;
    const slPct = sl ? round2(((sl - entry) / entry) * 100) : null;
    if (tp || sl) {
      // First hit in candle order is the honest hypothetical result.
      let found: "tp_first" | "sl_first" | "both" | null = null;
      for (const c of window24) {
        const hitTp = tp ? c.high >= tp : false;
        const hitSl = sl ? c.low <= sl : false;
        if (hitTp && hitSl) {
          found = "both";
          break;
        }
        if (hitTp) {
          found = "tp_first";
          hypothetical = tpPct;
          break;
        }
        if (hitSl) {
          found = "sl_first";
          hypothetical = slPct;
          break;
        }
      }
      outcome = found ?? "neither";
      if (outcome === "both") hypothetical = null;
      if (outcome === "neither") hypothetical = pct(p24);
    } else {
      outcome = "neither";
      hypothetical = pct(p24);
    }
  }
  const max24Pct = pctRaw(max24);
  const min24Pct = pctRaw(min24);
  const missedProfit = max24Pct == null ? null : Math.max(0, max24Pct);
  const avoidedLoss = min24Pct == null ? null : Math.max(0, -min24Pct);
  await env.DB.prepare(
    `UPDATE glm_signal_reviews
        SET price_1h = ?, price_4h = ?, price_24h = ?,
            move_1h_pct = ?, move_4h_pct = ?, move_24h_pct = ?,
            max_24h_pct = ?, min_24h_pct = ?, outcome = ?,
            missed_profit_pct = ?, avoided_loss_pct = ?, hypothetical_pnl_pct = ?,
            evaluated_at = CASE WHEN ? = 1 THEN CURRENT_TIMESTAMP ELSE evaluated_at END
      WHERE signal_id = ?`,
  )
    .bind(
      p1 ?? null,
      p4 ?? null,
      p24 ?? null,
      pct(p1),
      pct(p4),
      pct(p24),
      max24Pct,
      min24Pct,
      outcome,
      missedProfit,
      avoidedLoss,
      hypothetical,
      done ? 1 : 0,
      Number(row.signal_id),
    )
    .run();
  return true;
}

export async function glmReviewStats(env: Env): Promise<GlmReviewStats> {
  const { results } = await env.DB.prepare(
    `SELECT glm_action, move_1h_pct, move_4h_pct, move_24h_pct,
            max_24h_pct, min_24h_pct, missed_profit_pct, avoided_loss_pct,
            hypothetical_pnl_pct, outcome
       FROM glm_signal_reviews
      WHERE glm_action IS NOT NULL`,
  ).all<any>();
  const rows = results || [];
  const approved = rows.filter((r) => r.glm_action === "buy");
  const held = rows.filter((r) => r.glm_action === "hold");
  const evaluated = rows.filter(
    (r) => r.max_24h_pct != null || r.move_24h_pct != null || r.hypothetical_pnl_pct != null,
  );
  const evalApproved = approved.filter((r) => r.max_24h_pct != null || r.move_24h_pct != null);
  const evalHeld = held.filter((r) => r.max_24h_pct != null || r.move_24h_pct != null);
  const move = (list: any[], key: string) => avg(list.map((r) => (r[key] == null ? null : Number(r[key]))));
  const missed = (list: any[]) =>
    avg(
      list
        .filter((r) => r.missed_profit_pct != null)
        .map((r) => Number(r.missed_profit_pct)),
    );
  const missedMax = (list: any[]) => {
    const vals = list
      .filter((r) => r.missed_profit_pct != null)
      .map((r) => Number(r.missed_profit_pct))
      .filter((v) => Number.isFinite(v));
    return vals.length ? Math.max(...vals) : null;
  };
  const avoided = (list: any[]) =>
    avg(
      list
        .filter((r) => r.avoided_loss_pct != null)
        .map((r) => Number(r.avoided_loss_pct)),
    );
  const countOutcome = (name: string) => rows.filter((r) => r.outcome === name).length;
  return {
    total: rows.length,
    approved: approved.length,
    held: held.length,
    evaluated: evaluated.length,
    approved_avg_1h: move(approved, "move_1h_pct"),
    approved_avg_4h: move(approved, "move_4h_pct"),
    approved_avg_24h: move(approved, "move_24h_pct"),
    held_avg_1h: move(held, "move_1h_pct"),
    held_avg_4h: move(held, "move_4h_pct"),
    held_avg_24h: move(held, "move_24h_pct"),
    held_missed_profit_avg: missed(evalHeld),
    held_missed_profit_max: missedMax(evalHeld),
    held_avoided_loss_avg: avoided(evalHeld),
    approved_missed_profit_avg: missed(evalApproved),
    approved_missed_profit_max: missedMax(evalApproved),
    approved_avoided_loss_avg: avoided(evalApproved),
    hypothetical_avg_pct: avg(
      evaluated.filter((r) => r.hypothetical_pnl_pct != null).map((r) => Number(r.hypothetical_pnl_pct)),
    ),
    tp_first: countOutcome("tp_first"),
    sl_first: countOutcome("sl_first"),
    neither: countOutcome("neither"),
    both: countOutcome("both"),
  };
}

const EMPTY_STATS: GlmReviewStats = {
  total: 0,
  approved: 0,
  held: 0,
  evaluated: 0,
  approved_avg_1h: null,
  approved_avg_4h: null,
  approved_avg_24h: null,
  held_avg_1h: null,
  held_avg_4h: null,
  held_avg_24h: null,
  held_missed_profit_avg: null,
  held_missed_profit_max: null,
  held_avoided_loss_avg: null,
  approved_missed_profit_avg: null,
  approved_missed_profit_max: null,
  approved_avoided_loss_avg: null,
  hypothetical_avg_pct: null,
  tp_first: 0,
  sl_first: 0,
  neither: 0,
  both: 0,
};

/** Recent evaluated reviews for the analyzeBot payload (missed profit digest). */
export async function glmReviewExamples(env: Env, limit = 10): Promise<Array<Record<string, unknown>>> {
  try {
    const { results } = await env.DB.prepare(
      `SELECT symbol, kind, groq_action, glm_action, glm_confidence, glm_reason,
              move_1h_pct, move_4h_pct, move_24h_pct, max_24h_pct, min_24h_pct,
              missed_profit_pct, avoided_loss_pct, hypothetical_pnl_pct, outcome, created_at
         FROM glm_signal_reviews
        WHERE glm_action IS NOT NULL AND (max_24h_pct IS NOT NULL OR move_24h_pct IS NOT NULL)
        ORDER BY created_at DESC LIMIT ?`,
    )
      .bind(limit)
      .all<any>();
    return (results || []).map((r) => ({
      symbol: r.symbol,
      kind: r.kind,
      groq_action: r.groq_action,
      glm_action: r.glm_action,
      glm_confidence: r.glm_confidence == null ? null : Number(r.glm_confidence),
      glm_reason: r.glm_reason ? String(r.glm_reason).slice(0, 180) : null,
      move_1h_pct: r.move_1h_pct == null ? null : Number(r.move_1h_pct),
      move_4h_pct: r.move_4h_pct == null ? null : Number(r.move_4h_pct),
      move_24h_pct: r.move_24h_pct == null ? null : Number(r.move_24h_pct),
      max_24h_pct: r.max_24h_pct == null ? null : Number(r.max_24h_pct),
      min_24h_pct: r.min_24h_pct == null ? null : Number(r.min_24h_pct),
      missed_profit_pct: r.missed_profit_pct == null ? null : Number(r.missed_profit_pct),
      avoided_loss_pct: r.avoided_loss_pct == null ? null : Number(r.avoided_loss_pct),
      hypothetical_pnl_pct: r.hypothetical_pnl_pct == null ? null : Number(r.hypothetical_pnl_pct),
      outcome: r.outcome ?? null,
      created_at: r.created_at,
    }));
  } catch {
    return [];
  }
}

export async function runGlmSignalReview(
  env: Env,
  options: { maxBatches?: number; maxReviews?: number } = {},
): Promise<GlmReviewSummary> {
  const summary: GlmReviewSummary = {
    collected: 0,
    reviewed: 0,
    evaluated: 0,
    requests: 0,
    skipped_budget: 0,
    failed: 0,
    stats: { ...EMPTY_STATS },
  };
  try {
    summary.collected = await collectControversialSignals(env);
  } catch {
    // collection is best-effort
  }
  // Evaluate earlier reviews first — it needs no GLM requests.
  const { results: evalRows } = await env.DB.prepare(
    `SELECT * FROM glm_signal_reviews
      WHERE status = 'reviewed' AND evaluated_at IS NULL
        AND reviewed_at <= datetime('now', '-1 hour')
      ORDER BY reviewed_at LIMIT 8`,
  ).all<any>();
  for (const row of evalRows || []) {
    if (subrequestBudgetLeft() < 3) break;
    try {
      if (await evaluateOne(env, row)) summary.evaluated += 1;
    } catch {
      // retry on the next tick
    }
  }

  const budget = await glmBudgetState(env).catch(() => null);
  if (!budget || budget.blocked || budget.signal_reviews_remaining <= 0) {
    summary.skipped_budget += 1;
    summary.stats = await glmReviewStats(env).catch(() => summary.stats);
    return summary;
  }
  // Each batch is ONE signal_review request (5–10 signals inside), so the
  // request cap is shared with batches and 1–2 batches are sent per tick.
  const legacyBatches = options.maxReviews != null ? Math.ceil(options.maxReviews / GLM_REVIEW_BATCH_MAX) : null;
  const maxBatches = Math.max(
    1,
    Math.min(options.maxBatches ?? legacyBatches ?? 2, budget.signal_reviews_remaining),
  );
  for (let batch = 0; batch < maxBatches; batch++) {
    const { results: pending } = await env.DB.prepare(
      "SELECT * FROM glm_signal_reviews WHERE status = 'pending' ORDER BY id LIMIT ?",
    )
      .bind(GLM_REVIEW_BATCH_MAX)
      .all<any>();
    const pendingRows = pending || [];
    if (!pendingRows.length) break;
    // Wait until 5 signals accumulate, unless the oldest has waited long enough.
    if (pendingRows.length < GLM_REVIEW_BATCH_MIN) {
      const oldestMs = Date.parse(String(pendingRows[0].created_at).replace(" ", "T") + "Z");
      const ageMin = Number.isFinite(oldestMs) ? (Date.now() - oldestMs) / 60_000 : Infinity;
      if (ageMin < GLM_REVIEW_STARVATION_MIN) break;
    }
    if (subrequestBudgetLeft() < 8) {
      summary.skipped_budget += 1;
      break;
    }
    const items: BatchItem[] = [];
    for (const row of pendingRows) {
      const item = await buildBatchItem(env, row);
      if (item) items.push(item);
    }
    if (!items.length) {
      summary.skipped_budget += 1;
      break;
    }
    if (items.length < GLM_REVIEW_BATCH_MIN && pendingRows.length >= GLM_REVIEW_BATCH_MIN) {
      // Could not load context for enough rows (exchange budget); try next tick.
      summary.skipped_budget += 1;
      break;
    }
    try {
      summary.requests += 1;
      const updated = await reviewBatch(env, items);
      summary.reviewed += updated;
      if (!updated) summary.failed += 1;
    } catch (cause) {
      summary.failed += 1;
      const msg = cause instanceof Error ? cause.message : String(cause);
      if (/дневной лимит|ROUTERAI|не настроен|бюджет/i.test(msg)) {
        summary.skipped_budget += 1;
        break;
      }
    }
  }
  summary.stats = await glmReviewStats(env).catch(() => summary.stats);
  return summary;
}
