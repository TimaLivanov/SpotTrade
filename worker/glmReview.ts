import { parseJsonObject, routerAiChatDetailed } from "./ai";
import { fetchCandles, subrequestBudgetLeft } from "./exchanges";
import { glmBudgetState } from "./glmBudget";
import type { Env } from "./types";

/**
 * GLM second opinion on controversial signals, run in the background every
 * 15 minutes (never on the live entry path — Groq stays there for speed).
 *
 * Controversial signals:
 *  - execution-rejected signals where Groq said buy (slots/balance/maker);
 *  - signals where Groq said hold with a confident/strong technical setup.
 *
 * Each review is stored in glm_signal_reviews, then evaluated against the
 * actual price at +1h/+4h/+24h and the 24h high/low, so the Telegram report
 * shows whether GLM's approve/hold would have made money.
 */

export interface GlmReviewSummary {
  collected: number;
  reviewed: number;
  evaluated: number;
  skipped_budget: number;
  failed: number;
  stats: GlmReviewStats;
}

export interface GlmReviewStats {
  total: number;
  approved: number;
  held: number;
  approved_avg_1h: number | null;
  approved_avg_4h: number | null;
  approved_avg_24h: number | null;
  held_avg_1h: number | null;
  held_avg_4h: number | null;
  held_avg_24h: number | null;
}

function num(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n !== 0 ? n : null;
}

function avg(rows: Array<{ v: number | null }>): number | null {
  const vals = rows.map((r) => r.v).filter((v): v is number => v != null && Number.isFinite(v));
  if (!vals.length) return null;
  return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100;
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

function compactCandles(candles: Array<{ ts: number; open: number; high: number; low: number; close: number; volume: number }>) {
  const last = candles.slice(-24);
  return last.map((c) => ({
    t: new Date(c.ts).toISOString().slice(5, 16),
    o: +c.open.toFixed(6),
    h: +c.high.toFixed(6),
    l: +c.low.toFixed(6),
    c: +c.close.toFixed(6),
  }));
}

async function reviewOne(env: Env, row: any): Promise<boolean> {
  let candles: Array<{ ts: number; open: number; high: number; low: number; close: number; volume: number }> = [];
  try {
    candles = await fetchCandles(env, "okx", String(row.symbol), "1h", 48);
  } catch {
    // Without candles GLM can still judge from the stored features; but if we
    // have no price context at all, leave the row pending for the next tick.
    if (!row.features) return false;
  }
  const priceNow = candles.length ? candles[candles.length - 1].close : null;
  const features = (() => {
    try {
      return JSON.parse(String(row.features || "{}"));
    } catch {
      return {};
    }
  })();
  const payload = {
    symbol: row.symbol,
    signal_id: row.signal_id,
    kind: row.kind,
    groq: { action: row.groq_action, reason: row.groq_reason },
    technical_confidence: row.technical_confidence,
    entry: row.entry,
    stop_loss: row.stop_loss,
    take_profit: row.take_profit,
    price_now: priceNow,
    features,
    recent_1h_candles: compactCandles(candles),
    task:
      "Ты второй эксперт (GLM) по спорному сигналу на споте. Groq уже дал вердикт или исполнение отклонило вход. " +
      "Оцени сетап по цифрам: одобрил бы ты вход (buy) или отклонил (hold)? " +
      "Ответь строго JSON: {\"action\":\"buy\"|\"hold\",\"confidence\":0..1,\"reason\":\"кратко по-русски, 1-2 предложения с цифрами\"}. " +
      "Не предлагай плечо/шорт/усреднение.",
  };
  const reply = await routerAiChatDetailed(
    env,
    [
      { role: "system", content: "Ты риск-менеджер крипто-спота. Отвечай только JSON." },
      { role: "user", content: JSON.stringify(payload) },
    ],
    { json: true, temperature: 0.15, maxTokens: 450, purpose: "signal_review", botId: row.bot_id ?? null },
  );
  const parsed = parseJsonObject<any>(reply.content);
  if (!parsed) throw new Error("GLM вернул ответ без JSON");
  const action = parsed.action === "buy" ? "buy" : "hold";
  const confidence = Math.max(0, Math.min(1, Number(parsed.confidence ?? 0.5)));
  const reason = String(parsed.reason || "").slice(0, 600);
  await env.DB.prepare(
    `UPDATE glm_signal_reviews
        SET status = 'reviewed', glm_action = ?, glm_confidence = ?, glm_reason = ?,
            price_at_review = ?, reviewed_at = CURRENT_TIMESTAMP
      WHERE signal_id = ?`,
  )
    .bind(action, confidence, reason, priceNow ?? row.entry ?? null, Number(row.signal_id))
    .run();
  return true;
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
  const pct = (p: number | null) => (p == null ? null : Math.round(((p - entry) / entry) * 10000) / 100);
  const window24 = after.filter((c) => c.ts <= createdMs + 24 * 3_600_000);
  const max24 = window24.length ? Math.max(...window24.map((c) => c.high)) : null;
  const min24 = window24.length ? Math.min(...window24.map((c) => c.low)) : null;
  const pctRaw = (p: number | null) => (p == null ? null : Math.round(((p - entry) / entry) * 10000) / 100);
  const done = elapsedH >= 24;
  const tp = num(row.take_profit);
  const sl = num(row.stop_loss);
  let outcome: string | null = row.outcome ?? null;
  if (done && max24 != null && min24 != null) {
    const hitTp = tp ? max24 >= tp : false;
    const hitSl = sl ? min24 <= sl : false;
    outcome = hitTp && hitSl ? "both" : hitTp ? "tp_first" : hitSl ? "sl_first" : "neither";
  }
  await env.DB.prepare(
    `UPDATE glm_signal_reviews
        SET price_1h = ?, price_4h = ?, price_24h = ?,
            move_1h_pct = ?, move_4h_pct = ?, move_24h_pct = ?,
            max_24h_pct = ?, min_24h_pct = ?, outcome = ?,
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
      pctRaw(max24),
      pctRaw(min24),
      outcome,
      done ? 1 : 0,
      Number(row.signal_id),
    )
    .run();
  return true;
}

export async function glmReviewStats(env: Env): Promise<GlmReviewStats> {
  const { results } = await env.DB.prepare(
    "SELECT glm_action, move_1h_pct, move_4h_pct, move_24h_pct FROM glm_signal_reviews WHERE glm_action IS NOT NULL",
  ).all<any>();
  const rows = results || [];
  const approved = rows.filter((r) => r.glm_action === "buy");
  const held = rows.filter((r) => r.glm_action === "hold");
  return {
    total: rows.length,
    approved: approved.length,
    held: held.length,
    approved_avg_1h: avg(approved.map((r) => ({ v: r.move_1h_pct == null ? null : Number(r.move_1h_pct) }))),
    approved_avg_4h: avg(approved.map((r) => ({ v: r.move_4h_pct == null ? null : Number(r.move_4h_pct) }))),
    approved_avg_24h: avg(approved.map((r) => ({ v: r.move_24h_pct == null ? null : Number(r.move_24h_pct) }))),
    held_avg_1h: avg(held.map((r) => ({ v: r.move_1h_pct == null ? null : Number(r.move_1h_pct) }))),
    held_avg_4h: avg(held.map((r) => ({ v: r.move_4h_pct == null ? null : Number(r.move_4h_pct) }))),
    held_avg_24h: avg(held.map((r) => ({ v: r.move_24h_pct == null ? null : Number(r.move_24h_pct) }))),
  };
}

export async function runGlmSignalReview(env: Env, options: { maxReviews?: number } = {}): Promise<GlmReviewSummary> {
  const summary: GlmReviewSummary = {
    collected: 0,
    reviewed: 0,
    evaluated: 0,
    skipped_budget: 0,
    failed: 0,
    stats: { total: 0, approved: 0, held: 0, approved_avg_1h: null, approved_avg_4h: null, approved_avg_24h: null, held_avg_1h: null, held_avg_4h: null, held_avg_24h: null },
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
  // Signal reviews have their own approved daily cap (24/day); improvements
  // have a separate cap, so no request needs to be reserved here.
  const maxReviews = Math.min(options.maxReviews ?? 3, budget.signal_reviews_remaining);
  if (maxReviews <= 0) {
    summary.skipped_budget += 1;
    summary.stats = await glmReviewStats(env).catch(() => summary.stats);
    return summary;
  }
  const { results: pending } = await env.DB.prepare(
    "SELECT * FROM glm_signal_reviews WHERE status = 'pending' ORDER BY id LIMIT ?",
  )
    .bind(maxReviews)
    .all<any>();
  for (const row of pending || []) {
    if (subrequestBudgetLeft() < 4) {
      summary.skipped_budget += 1;
      break;
    }
    try {
      if (await reviewOne(env, row)) summary.reviewed += 1;
      else summary.skipped_budget += 1;
    } catch (cause) {
      summary.failed += 1;
      const msg = cause instanceof Error ? cause.message : String(cause);
      if (/дневной лимит|ROUTERAI|не настроен/i.test(msg)) {
        summary.skipped_budget += 1;
        break;
      }
    }
  }
  summary.stats = await glmReviewStats(env).catch(() => summary.stats);
  return summary;
}
