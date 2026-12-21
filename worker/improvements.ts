import { logEvent } from "./db";
import { subrequestBudgetLeft } from "./exchanges";
import {
  analyzeBot,
  applyChanges,
  describeChanges,
  recordVersion,
  setSuggestionStatus,
  type AnalysisFact,
  type SuggestionChange,
} from "./lessons";
import { applyStyle, normalizeCoinStyle } from "./profiles";
import { mergeConfig, type Env, type StrategyConfig } from "./types";

/**
 * Automatic strategy improvement.
 *
 * A running bot is eligible for an automatic review when, since its last
 * review, it has closed at least 10 trades and at least 3 of them were losing.
 * The same bot is reviewed at most once per 24 hours. The AI analysis proposes
 * tunable parameter changes; every change is fact-checked first (stop widening
 * needs post-exit evidence). Accepted changes are applied to a CLONE of the
 * strategy named «<original> · улучш. #N» and the bot is switched to the clone
 * AUTOMATICALLY — even while positions are open: every open position already
 * carries its own exit_config snapshot, so a switch never moves its stop rules.
 *
 * After AUTO_EVAL_MIN_TRADES closed trades on the clone the switch is judged:
 * better than the old strategy -> the old strategy is soft-archived
 * (archived_at); worse -> automatic rollback and the clone is archived.
 */

export interface ImprovementView {
  id: number;
  bot_id: number;
  bot_name: string | null;
  bot_status: string | null;
  current_strategy_id: number | null;
  source_strategy_id: number;
  source_strategy_name: string | null;
  clone_strategy_id: number | null;
  clone_strategy_name: string | null;
  analysis_id: number | null;
  status: string;
  summary: string | null;
  changes: SuggestionChange[];
  closed_since: number;
  losses_since: number;
  note: string | null;
  open_positions: number;
  created_at: string;
  resolved_at: string | null;
}

export interface SwitchView {
  id: number;
  bot_id: number;
  bot_name: string | null;
  current_strategy_id: number | null;
  from_strategy_id: number | null;
  from_strategy_name: string | null;
  to_strategy_id: number;
  to_strategy_name: string | null;
  improvement_id: number | null;
  source: string;
  rollback_of: number | null;
  note: string | null;
  created_at: string;
  reverted_at: string | null;
  open_positions: number;
  can_rollback: boolean;
}

export class ImprovementError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "ImprovementError";
    this.status = status;
  }
}

function parseJson<T>(text: unknown, fallback: T): T {
  if (typeof text !== "string" || !text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function dbTimeMs(value: unknown): number {
  if (!value) return 0;
  const text = String(value).trim();
  const ms = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text : `${text.replace(" ", "T")}Z`);
  return Number.isFinite(ms) ? ms : 0;
}

/** Removes a trailing « · улучш. ИИ #N» from a bot name. */
function stripImprovementSuffix(name: string): string {
  const base = String(name || "").replace(/\s*·\s*улучш\. ИИ #\d+\s*$/, "").trim();
  return base || String(name || "");
}

function rowToImprovement(row: any): ImprovementView {
  const changes = parseJson<unknown>(row.changes, []);
  return {
    id: Number(row.id),
    bot_id: Number(row.bot_id),
    bot_name: row.bot_name ?? null,
    bot_status: row.bot_status ?? null,
    current_strategy_id: row.current_strategy_id == null ? null : Number(row.current_strategy_id),
    source_strategy_id: Number(row.source_strategy_id),
    source_strategy_name: row.source_strategy_name ?? null,
    clone_strategy_id: row.clone_strategy_id == null ? null : Number(row.clone_strategy_id),
    clone_strategy_name: row.clone_strategy_name ?? null,
    analysis_id: row.analysis_id == null ? null : Number(row.analysis_id),
    status: String(row.status || "running"),
    summary: row.summary ?? null,
    changes: Array.isArray(changes) ? (changes as SuggestionChange[]) : [],
    closed_since: Number(row.closed_since || 0),
    losses_since: Number(row.losses_since || 0),
    note: row.note ?? null,
    open_positions: Number(row.open_positions || 0),
    created_at: row.created_at,
    resolved_at: row.resolved_at ?? null,
  };
}

function rowToSwitch(row: any): SwitchView {
  const current = row.current_strategy_id == null ? null : Number(row.current_strategy_id);
  const reverted = row.reverted_at ?? null;
  return {
    id: Number(row.id),
    bot_id: Number(row.bot_id),
    bot_name: row.bot_name ?? null,
    current_strategy_id: current,
    from_strategy_id: row.from_strategy_id == null ? null : Number(row.from_strategy_id),
    from_strategy_name: row.from_strategy_name ?? null,
    to_strategy_id: Number(row.to_strategy_id),
    to_strategy_name: row.to_strategy_name ?? null,
    improvement_id: row.improvement_id == null ? null : Number(row.improvement_id),
    source: String(row.source || "auto_improvement"),
    rollback_of: row.rollback_of == null ? null : Number(row.rollback_of),
    note: row.note ?? null,
    created_at: row.created_at,
    reverted_at: reverted,
    open_positions: Number(row.open_positions || 0),
    can_rollback:
      String(row.source || "auto_improvement") === "auto_improvement" &&
      !reverted &&
      row.from_strategy_id != null &&
      current !== null &&
      current === Number(row.to_strategy_id),
  };
}

const IMPROVEMENT_SELECT = `
  SELECT i.*, b.name AS bot_name, b.status AS bot_status, b.strategy_id AS current_strategy_id,
         s1.name AS source_strategy_name, s2.name AS clone_strategy_name,
         (SELECT COUNT(*) FROM positions p
           WHERE p.bot_id = i.bot_id AND p.status = 'open' AND p.amount > 0) AS open_positions
    FROM strategy_improvements i
    LEFT JOIN bots b ON b.id = i.bot_id
    LEFT JOIN strategies s1 ON s1.id = i.source_strategy_id
    LEFT JOIN strategies s2 ON s2.id = i.clone_strategy_id
`;

const SWITCH_SELECT = `
  SELECT w.*, b.name AS bot_name, b.strategy_id AS current_strategy_id,
         sf.name AS from_strategy_name, st.name AS to_strategy_name,
         (SELECT COUNT(*) FROM positions p
           WHERE p.bot_id = w.bot_id AND p.status = 'open' AND p.amount > 0) AS open_positions
    FROM bot_strategy_switches w
    LEFT JOIN bots b ON b.id = w.bot_id
    LEFT JOIN strategies sf ON sf.id = w.from_strategy_id
    LEFT JOIN strategies st ON st.id = w.to_strategy_id
`;

async function getImprovement(env: Env, id: number): Promise<ImprovementView | null> {
  const row = await env.DB.prepare(`${IMPROVEMENT_SELECT} WHERE i.id = ?`).bind(id).first<any>();
  return row ? rowToImprovement(row) : null;
}

async function getSwitch(env: Env, id: number): Promise<SwitchView | null> {
  const row = await env.DB.prepare(`${SWITCH_SELECT} WHERE w.id = ?`).bind(id).first<any>();
  return row ? rowToSwitch(row) : null;
}

export async function listImprovements(env: Env, limit = 100): Promise<ImprovementView[]> {
  const { results } = await env.DB.prepare(`${IMPROVEMENT_SELECT} ORDER BY i.id DESC LIMIT ?`)
    .bind(limit)
    .all<any>();
  return (results || []).map(rowToImprovement);
}

export async function listSwitches(env: Env, limit = 50): Promise<SwitchView[]> {
  const { results } = await env.DB.prepare(`${SWITCH_SELECT} ORDER BY w.id DESC LIMIT ?`)
    .bind(limit)
    .all<any>();
  return (results || []).map(rowToSwitch);
}

function improvementCloneName(sourceName: string, n: number): string {
  const suffix = ` · улучш. #${n}`;
  const base = sourceName.slice(0, Math.max(1, 120 - suffix.length));
  return `${base}${suffix}`;
}

/** Closed trades on the improved strategy needed before it is judged against the old one. */
export const AUTO_EVAL_MIN_TRADES = 10;

const STOP_WIDENING_PATHS = new Set([
  "indicators.adaptive.initialStopMult",
  "indicators.atr.slMult",
  "exit.stopLossPct",
]);

/**
 * Fact check before an improvement may be applied automatically.
 * The stop-widening advice from analysis #5 was wrong: all losing trades kept
 * falling after the stop-out, so a wider stop would only have lost more.
 * A wider stop is accepted only when most losing trades actually recovered
 * back to entry within 24 h after the exit (post_exit_returned_to_entry),
 * and every change must point at the trades that were really analysed.
 */
export function validateAutoChanges(
  changes: SuggestionChange[],
  facts: AnalysisFact[],
): { accepted: SuggestionChange[]; rejected: Array<{ change: SuggestionChange; reason: string }> } {
  const accepted: SuggestionChange[] = [];
  const rejected: Array<{ change: SuggestionChange; reason: string }> = [];
  const analyzedIds = new Set(facts.map((f) => f.trade_id));
  const withPostExit = facts.filter((f) => f.post_exit_bars > 0 && f.post_exit_returned_to_entry !== null);
  const recovered = withPostExit.filter((f) => f.post_exit_returned_to_entry === true).length;
  const stopsWiderIsJustified =
    withPostExit.length >= 2 && recovered > withPostExit.length / 2;

  for (const change of changes) {
    if (STOP_WIDENING_PATHS.has(change.path) && Number(change.to) > Number(change.from)) {
      if (!stopsWiderIsJustified) {
        rejected.push({
          change,
          reason:
            `расширение стопа не подтверждено post-exit фактами: ` +
            `${recovered}/${withPostExit.length} убыточных сделок вернулись к входу за 24 ч после выхода` +
            (withPostExit.length === 0 ? " (данных после выхода нет)" : ""),
        });
        continue;
      }
    }
    if (change.trade_ids.length > 0 && !change.trade_ids.some((id) => analyzedIds.has(id))) {
      rejected.push({
        change,
        reason: "ссылается на сделки, которых не было в разборе",
      });
      continue;
    }
    if (change.trade_ids.length === 0 && facts.length > 0) {
      rejected.push({
        change,
        reason: "нет ссылки ни на одну разобранную сделку (совет не подтверждён фактами)",
      });
      continue;
    }
    accepted.push(change);
  }
  return { accepted, rejected };
}

/**
 * Freeze the current strategy config into every open position of the bot
 * that has no snapshot yet. After a switch these trades keep their own exits;
 * new entries use the new strategy.
 */
async function snapshotOpenPositions(
  env: Env,
  botId: number,
  strategyId: number,
): Promise<number> {
  const strategy = await env.DB.prepare("SELECT * FROM strategies WHERE id = ?")
    .bind(strategyId)
    .first<any>();
  if (!strategy) return 0;
  const base = mergeConfig(strategy.params);
  const { results } = await env.DB.prepare(
    "SELECT id, exit_config, profile_style FROM positions WHERE bot_id = ? AND status = 'open' AND amount > 0",
  )
    .bind(botId)
    .all<{ id: number; exit_config: string | null; profile_style: string | null }>();
  let updated = 0;
  for (const row of results || []) {
    if (row.exit_config) continue;
    let config = base;
    if (base.kind === "profile" || base.kind === "style") {
      const style =
        normalizeCoinStyle(row.profile_style) ??
        (base.kind === "style" ? normalizeCoinStyle(base.style) : null);
      if (style) config = applyStyle(base, style);
    }
    await env.DB.prepare("UPDATE positions SET exit_config = ? WHERE id = ?")
      .bind(JSON.stringify(config), row.id)
      .run();
    updated += 1;
  }
  return updated;
}

interface BotCandidate {
  id: number;
  name: string;
  strategy_id: number;
  config: string | null;
}

export interface AutoImproveSummary {
  checked: number;
  created: ImprovementView[];
  applied: Array<{ improvement: ImprovementView; switch: SwitchView }>;
  no_changes: number;
  failed: number;
  skipped: number;
  skipped_budget: number;
}

/**
 * Check every running bot and run the automatic review where due.
 * Called after the scheduled market cycle (and from the admin API).
 */
export async function runAutoImprovements(
  env: Env,
  options: { botId?: number } = {},
): Promise<AutoImproveSummary> {
  const summary: AutoImproveSummary = {
    checked: 0,
    created: [],
    applied: [],
    no_changes: 0,
    failed: 0,
    skipped: 0,
    skipped_budget: 0,
  };

  // Judge earlier automatic switches first: it needs no network and should
  // archive/roll back even when no new review is due.
  await evaluateAutoSwitches(env);

  const bots = options.botId
    ? await env.DB.prepare(
        "SELECT id, name, strategy_id, config FROM bots WHERE id = ? AND strategy_id IS NOT NULL ORDER BY id",
      )
        .bind(options.botId)
        .all<BotCandidate>()
    : await env.DB.prepare(
        "SELECT id, name, strategy_id, config FROM bots WHERE status = 'running' AND strategy_id IS NOT NULL ORDER BY id",
      ).all<BotCandidate>();

  const now = Date.now();
  for (const bot of bots.results || []) {
    summary.checked += 1;

    // Max once per 24h per bot, even after a failed attempt.
    const lastAttempt = await env.DB.prepare(
      "SELECT MAX(created_at) AS t FROM strategy_improvements WHERE bot_id = ?",
    )
      .bind(bot.id)
      .first<{ t: string | null }>();
    if (lastAttempt?.t && now - dbTimeMs(lastAttempt.t) < 24 * 60 * 60_000) {
      summary.skipped += 1;
      continue;
    }

    // Trades closed after the bot's last review (manual or automatic) are the
    // only ones that can trigger a new improvement.
    const lastReview = await env.DB.prepare(
      "SELECT MAX(created_at) AS t FROM bot_analyses WHERE bot_id = ?",
    )
      .bind(bot.id)
      .first<{ t: string | null }>();
    const since = lastReview?.t ?? null;
    const sells = await env.DB.prepare(
      `SELECT s.id, COALESCE(s.net_pnl, s.pnl, 0) AS net
         FROM trades s
         LEFT JOIN trades eb ON eb.id = s.entry_trade_id
        WHERE s.side = 'sell' AND COALESCE(eb.bot_id, s.bot_id) = ?
          ${since ? "AND COALESCE(s.closed_at, s.created_at) > ?" : ""}
        ORDER BY s.id DESC LIMIT 300`,
    )
      .bind(...(since ? [bot.id, since] : [bot.id]))
      .all<{ id: number; net: number }>();
    const recent = sells.results || [];
    const closedSince = recent.length;
    const lossesSince = recent.filter((trade) => Number(trade.net) < 0).length;
    if (closedSince < 10 || lossesSince < 3) {
      summary.skipped += 1;
      continue;
    }

    // A review uses up to 5 trade contexts (mostly cached candles) + one Groq
    // call; keep enough of the 50-subrequest budget for the Telegram card.
    if (subrequestBudgetLeft() < 8) {
      summary.skipped_budget += 1;
      continue;
    }

    const queued = await env.DB.prepare(
      `INSERT INTO strategy_improvements (bot_id, source_strategy_id, status, closed_since, losses_since)
       VALUES (?, ?, 'running', ?, ?) RETURNING id`,
    )
      .bind(bot.id, bot.strategy_id, closedSince, lossesSince)
      .first<{ id: number }>();
    const improvementId = Number(queued?.id || 0);
    if (!improvementId) {
      summary.failed += 1;
      continue;
    }

    try {
      const result = await analyzeBot(env, bot, {
        limit: 5,
        since,
        resultOwner: { strategyId: null, botId: bot.id },
      });
      const analysisId = result.analysis?.id ?? null;
      const proposedChanges = result.suggestion?.changes ?? [];
      const validation = validateAutoChanges(proposedChanges, result.facts || []);
      const changes = validation.accepted;
      const rejectedNote = validation.rejected.length
        ? `Отклонено проверкой фактов: ${validation.rejected
            .map((item) => `${item.change.path} — ${item.reason}`)
            .join("; ")}`.slice(0, 500)
        : null;

      if (!changes.length) {
        const note = rejectedNote
          ? `ИИ предложил изменения, но все отклонены: ${rejectedNote}`
          : "ИИ не предложил изменений числовых параметров";
        await env.DB.prepare(
          `UPDATE strategy_improvements
              SET status = 'no_changes', analysis_id = ?, summary = ?, changes = ?, note = ?
            WHERE id = ?`,
        )
          .bind(
            analysisId,
            result.analysis?.summary ?? null,
            JSON.stringify([]),
            note.slice(0, 1000),
            improvementId,
          )
          .run();
        summary.no_changes += 1;
        await logEvent(
          env,
          "info",
          `Автоулучшение бота «${bot.name}»: ${note}`.slice(0, 500),
          bot.id,
        );
        continue;
      }

      const source = await env.DB.prepare("SELECT * FROM strategies WHERE id = ?")
        .bind(bot.strategy_id)
        .first<any>();
      if (!source) throw new Error("Стратегия бота не найдена");
      const sourceParams = mergeConfig(source.params);
      const cloneParams = applyChanges(sourceParams, changes);

      const countRow = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM strategy_improvements WHERE source_strategy_id = ? AND clone_strategy_id IS NOT NULL",
      )
        .bind(bot.strategy_id)
        .first<{ n: number }>();
      let nextNumber = Number(countRow?.n || 0) + 1;
      let cloneName = improvementCloneName(String(source.name), nextNumber);
      for (let guard = 0; guard < 100; guard += 1) {
        const taken = await env.DB.prepare("SELECT id FROM strategies WHERE name = ?")
          .bind(cloneName)
          .first<{ id: number }>();
        if (!taken) break;
        nextNumber += 1;
        cloneName = improvementCloneName(String(source.name), nextNumber);
      }

      const changeSummary = describeChanges(changes, 6);
      const description = `Автоулучшение «${source.name}»: ${result.analysis?.summary || changeSummary}`.slice(0, 500);
      const clone = await env.DB.prepare(
        "INSERT INTO strategies (name, kind, description, params) VALUES (?, ?, ?, ?) RETURNING *",
      )
        .bind(cloneName, source.kind, description, JSON.stringify(cloneParams))
        .first<any>();
      if (!clone) throw new Error("Не удалось создать улучшенную копию стратегии");
      const cloneId = Number(clone.id);

      await recordVersion(
        env,
        cloneId,
        cloneParams as StrategyConfig,
        "clone",
        `Автоулучшение «${source.name}»: ${changeSummary}`,
        cloneName,
      );

      const improvementNote = [
        `Закрыто с прошлого разбора: ${closedSince}, убыточных: ${lossesSince}`,
        rejectedNote,
      ]
        .filter(Boolean)
        .join(" · ")
        .slice(0, 1000);
      await env.DB.prepare(
        `UPDATE strategy_improvements
            SET clone_strategy_id = ?, analysis_id = ?, status = 'proposed', summary = ?, changes = ?, note = ?
          WHERE id = ?`,
      )
        .bind(
          cloneId,
          analysisId,
          result.analysis?.summary ?? null,
          JSON.stringify(changes),
          improvementNote,
          improvementId,
        )
        .run();

      // The AI suggestion now lives in the clone; it must not be applied to
      // the untouched original strategy from the bot review panel.
      if (result.suggestion) {
        await setSuggestionStatus(env, result.suggestion.id, "superseded");
      }
      // Proposed lessons from this analysis belong to the improved clone.
      if (analysisId) {
        await env.DB.prepare(
          `UPDATE strategy_lessons
              SET strategy_id = ?, bot_id = NULL, updated_at = CURRENT_TIMESTAMP
            WHERE bot_id = ? AND strategy_id IS NULL AND analysis_id = ?`,
        )
          .bind(cloneId, bot.id, analysisId)
          .run();
        await env.DB.prepare(
          `UPDATE strategy_suggestions
              SET strategy_id = ?, bot_id = NULL
            WHERE bot_id = ? AND strategy_id IS NULL`,
        )
          .bind(cloneId, bot.id)
          .run();
      }
      // Only one actionable proposal per bot.
      await env.DB.prepare(
        `UPDATE strategy_improvements
            SET status = 'superseded', resolved_at = CURRENT_TIMESTAMP
          WHERE bot_id = ? AND status = 'proposed' AND id != ?`,
      )
        .bind(bot.id, improvementId)
        .run();

      await logEvent(
        env,
        "info",
        `Автоулучшение бота «${bot.name}»: создана копия «${cloneName}» (${changeSummary})`,
        bot.id,
      );

      // Apply automatically: open positions already have their exit_config
      // snapshot, so the switch is safe while they are live.
      try {
        const applied = await applyImprovementSwitch(env, improvementId);
        summary.created.push(applied.improvement);
        summary.applied.push(applied);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        await logEvent(
          env,
          "warning",
          `Автоулучшение бота «${bot.name}»: копия создана, но автопереключение не удалось: ${message}`.slice(0, 500),
          bot.id,
        );
        const view = await getImprovement(env, improvementId);
        if (view) summary.created.push(view);
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      await env.DB.prepare(
        "UPDATE strategy_improvements SET status = 'failed', note = ? WHERE id = ?",
      )
        .bind(message.slice(0, 300), improvementId)
        .run();
      summary.failed += 1;
      await logEvent(
        env,
        "warning",
        `Автоулучшение бота «${bot.name}» не удалось: ${message}`.slice(0, 500),
        bot.id,
      );
    }
  }
  return summary;
}

interface ClosedTradeStats {
  count: number;
  total: number;
  avg: number;
}

async function closedTradeStats(
  env: Env,
  botId: number,
  period: { before?: string; after?: string },
  limit = 100,
): Promise<ClosedTradeStats> {
  const clauses = ["s.side = 'sell'", "COALESCE(eb.bot_id, s.bot_id) = ?"];
  const binds: unknown[] = [botId];
  if (period.before) {
    clauses.push("COALESCE(s.closed_at, s.created_at) <= ?");
    binds.push(period.before);
  }
  if (period.after) {
    clauses.push("COALESCE(s.closed_at, s.created_at) > ?");
    binds.push(period.after);
  }
  const { results } = await env.DB.prepare(
    `SELECT COALESCE(s.net_pnl, s.pnl, 0) AS net
       FROM trades s
       LEFT JOIN trades eb ON eb.id = s.entry_trade_id
      WHERE ${clauses.join(" AND ")}
      ORDER BY s.id DESC LIMIT ?`,
  )
    .bind(...binds, limit)
    .all<{ net: number }>();
  const rows = results || [];
  const total = rows.reduce((sum, row) => sum + Number(row.net || 0), 0);
  const count = rows.length;
  return { count, total, avg: count ? total / count : 0 };
}

async function archiveStrategy(env: Env, strategyId: number): Promise<void> {
  await env.DB.prepare(
    "UPDATE strategies SET archived_at = COALESCE(archived_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP WHERE id = ?",
  )
    .bind(strategyId)
    .run();
}

/**
 * Evaluate automatic strategy switches once the clone has enough closed trades.
 * Better than the previous strategy -> soft-archive the previous one; worse or
 * not profitable -> automatic rollback and archive the failed clone.
 */
export async function evaluateAutoSwitches(env: Env): Promise<{
  evaluated: Array<{ switch_id: number; verdict: "kept" | "rolled_back"; reason: string }>;
}> {
  const evaluated: Array<{ switch_id: number; verdict: "kept" | "rolled_back"; reason: string }> = [];
  const { results } = await env.DB.prepare(
    `SELECT w.id, w.bot_id, w.from_strategy_id, w.to_strategy_id, w.improvement_id, w.created_at,
            b.name AS bot_name, b.strategy_id AS current_strategy_id
       FROM bot_strategy_switches w
       JOIN bots b ON b.id = w.bot_id
      WHERE w.source = 'auto_improvement'
        AND w.reverted_at IS NULL
        AND w.evaluated_at IS NULL
        AND w.from_strategy_id IS NOT NULL
      ORDER BY w.id`,
  ).all<any>();

  for (const row of results || []) {
    const switchId = Number(row.id);
    const botId = Number(row.bot_id);
    if (Number(row.current_strategy_id) !== Number(row.to_strategy_id)) {
      // The bot already moved elsewhere — nothing to judge.
      await env.DB.prepare("UPDATE bot_strategy_switches SET evaluated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .bind(switchId)
        .run();
      continue;
    }
    const after = await closedTradeStats(env, botId, { after: String(row.created_at) }, 100);
    if (after.count < AUTO_EVAL_MIN_TRADES) continue;
    const before = await closedTradeStats(env, botId, { before: String(row.created_at) }, 100);
    const improved = after.total > 0 && after.avg > before.avg;
    const reason =
      `новая: ${after.count} сделок, net ${after.total.toFixed(2)} USDT (средняя ${after.avg.toFixed(2)}), ` +
      `прежняя: ${before.count} сделок, net ${before.total.toFixed(2)} USDT (средняя ${before.avg.toFixed(2)})`;

    if (improved) {
      await archiveStrategy(env, Number(row.from_strategy_id));
      await env.DB.prepare("UPDATE bot_strategy_switches SET evaluated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .bind(switchId)
        .run();
      await logEvent(
        env,
        "info",
        `Автоулучшение бота «${row.bot_name || botId}» подтверждено: ${reason}. Прежняя стратегия #${row.from_strategy_id} скрыта в архив`,
        botId,
      );
      evaluated.push({ switch_id: switchId, verdict: "kept", reason });
    } else {
      try {
        await rollbackSwitch(env, switchId);
        await archiveStrategy(env, Number(row.to_strategy_id));
        await env.DB.prepare("UPDATE bot_strategy_switches SET evaluated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .bind(switchId)
          .run();
        await logEvent(
          env,
          "warning",
          `Автоулучшение бота «${row.bot_name || botId}» не лучше прежней: ${reason}. Авто-откат на стратегию #${row.from_strategy_id}, копия #${row.to_strategy_id} скрыта в архив`,
          botId,
        );
        evaluated.push({ switch_id: switchId, verdict: "rolled_back", reason });
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        await logEvent(
          env,
          "warning",
          `Авто-откат улучшения #${switchId} не удался: ${message}`.slice(0, 500),
          botId,
        );
      }
    }
  }
  return { evaluated };
}

export async function applyImprovementSwitch(
  env: Env,
  improvementId: number,
): Promise<{ improvement: ImprovementView; switch: SwitchView }> {
  const improvement = await getImprovement(env, improvementId);
  if (!improvement) throw new ImprovementError("Предложение автоулучшения не найдено", 404);
  if (improvement.status !== "proposed") {
    throw new ImprovementError("Предложение уже обработано", 409);
  }
  const bot = await env.DB.prepare("SELECT id, name, strategy_id FROM bots WHERE id = ?")
    .bind(improvement.bot_id)
    .first<{ id: number; name: string; strategy_id: number | null }>();
  if (!bot) throw new ImprovementError("Бот не найден", 404);
  if (Number(bot.strategy_id) !== improvement.source_strategy_id) {
    throw new ImprovementError("Бот уже использует другую стратегию — предложение устарело", 409);
  }
  if (!improvement.clone_strategy_id) {
    throw new ImprovementError("У предложения нет улучшенной стратегии", 409);
  }
  const clone = await env.DB.prepare("SELECT id, name, is_active FROM strategies WHERE id = ?")
    .bind(improvement.clone_strategy_id)
    .first<{ id: number; name: string; is_active: number }>();
  if (!clone) throw new ImprovementError("Улучшенная стратегия не найдена", 404);
  if (Number(clone.is_active) !== 1) {
    throw new ImprovementError("Улучшенная стратегия в черновике — активируйте её перед переключением", 409);
  }

  // Freeze the old strategy into open positions without a snapshot yet.
  await snapshotOpenPositions(env, bot.id, improvement.source_strategy_id);

  const updatedBot = await env.DB.prepare(
    `UPDATE bots SET strategy_id = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND strategy_id = ?`,
  )
    .bind(clone.id, bot.id, improvement.source_strategy_id)
    .run();
  if (Number(updatedBot.meta?.changes ?? 0) === 0) {
    throw new ImprovementError("Стратегия бота изменилась во время переключения — обновите страницу", 409);
  }

  // The bot's name carries the improvement counter: «<имя> · улучш. ИИ #N».
  // The counter is the number of applied improvements for this bot; a previous
  // suffix (if any) is replaced so it never stacks.
  const applied = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM bot_strategy_switches WHERE bot_id = ? AND source = 'auto_improvement' AND rollback_of IS NULL",
  )
    .bind(bot.id)
    .first<{ n: number }>();
  const improvementNo = Math.max(1, Number(applied?.n || 0));
  const nextName = `${stripImprovementSuffix(bot.name)} · улучш. ИИ #${improvementNo}`;
  await env.DB.prepare("UPDATE bots SET name = ? WHERE id = ?").bind(nextName, bot.id).run();

  const switchRow = await env.DB.prepare(
    `INSERT INTO bot_strategy_switches
       (bot_id, from_strategy_id, to_strategy_id, improvement_id, source, note)
     VALUES (?, ?, ?, ?, 'auto_improvement', ?) RETURNING id`,
  )
    .bind(
      bot.id,
      improvement.source_strategy_id,
      clone.id,
      improvement.id,
      `Переключение на автоулучшение #${improvement.id}`,
    )
    .first<{ id: number }>();
  const switchId = Number(switchRow?.id || 0);
  if (!switchId) throw new ImprovementError("Не удалось записать переключение", 500);

  await env.DB.prepare(
    `UPDATE strategy_improvements
        SET status = 'switched', resolved_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
  )
    .bind(improvement.id)
    .run();

  await logEvent(
    env,
    "info",
    `Бот «${bot.name}» переключён на улучшенную стратегию «${clone.name}» (вместо #${improvement.source_strategy_id})`,
    bot.id,
  );

  const [freshImprovement, freshSwitch] = await Promise.all([
    getImprovement(env, improvement.id),
    getSwitch(env, switchId),
  ]);
  if (!freshImprovement || !freshSwitch) throw new ImprovementError("Не удалось прочитать результат переключения", 500);
  return { improvement: freshImprovement, switch: freshSwitch };
}

export async function rejectImprovement(env: Env, improvementId: number): Promise<ImprovementView> {
  const improvement = await getImprovement(env, improvementId);
  if (!improvement) throw new ImprovementError("Предложение автоулучшения не найдено", 404);
  if (improvement.status !== "proposed") {
    throw new ImprovementError("Предложение уже обработано", 409);
  }
  await env.DB.prepare(
    `UPDATE strategy_improvements
        SET status = 'rejected', resolved_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'proposed'`,
  )
    .bind(improvement.id)
    .run();
  await logEvent(
    env,
    "info",
    `Предложение автоулучшения #${improvement.id} для бота «${improvement.bot_name || improvement.bot_id}» отклонено`,
    improvement.bot_id,
  );
  const fresh = await getImprovement(env, improvement.id);
  if (!fresh) throw new ImprovementError("Предложение не найдено", 404);
  return fresh;
}

export async function rollbackSwitch(
  env: Env,
  switchId: number,
): Promise<{ switch: SwitchView }> {
  const original = await getSwitch(env, switchId);
  if (!original) throw new ImprovementError("Переключение не найдено", 404);
  if (original.source === "rollback") {
    throw new ImprovementError("Это уже возврат к прежней стратегии", 409);
  }
  if (original.reverted_at) {
    throw new ImprovementError("Переключение уже отменено", 409);
  }
  if (original.from_strategy_id == null) {
    throw new ImprovementError("У переключения нет прежней стратегии", 409);
  }
  const bot = await env.DB.prepare("SELECT id, name, strategy_id FROM bots WHERE id = ?")
    .bind(original.bot_id)
    .first<{ id: number; name: string; strategy_id: number | null }>();
  if (!bot) throw new ImprovementError("Бот не найден", 404);
  if (Number(bot.strategy_id) !== original.to_strategy_id) {
    throw new ImprovementError("Бот уже использует другую стратегию — возврат недоступен", 409);
  }
  const previous = await env.DB.prepare("SELECT id, name, is_active FROM strategies WHERE id = ?")
    .bind(original.from_strategy_id)
    .first<{ id: number; name: string; is_active: number }>();
  if (!previous) throw new ImprovementError("Прежняя стратегия не найдена", 404);
  if (Number(previous.is_active) !== 1) {
    throw new ImprovementError("Прежняя стратегия в черновике — активируйте её перед возвратом", 409);
  }

  // Freeze the current strategy into open positions so they keep their exits.
  await snapshotOpenPositions(env, bot.id, original.to_strategy_id);

  const updatedBot = await env.DB.prepare(
    `UPDATE bots SET strategy_id = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND strategy_id = ?`,
  )
    .bind(previous.id, bot.id, original.to_strategy_id)
    .run();
  if (Number(updatedBot.meta?.changes ?? 0) === 0) {
    throw new ImprovementError("Стратегия бота изменилась во время возврата — обновите страницу", 409);
  }

  // Rollback restores the name without the «улучш. ИИ #N» suffix.
  const restoredName = stripImprovementSuffix(bot.name);
  if (restoredName !== bot.name) {
    await env.DB.prepare("UPDATE bots SET name = ? WHERE id = ?").bind(restoredName, bot.id).run();
  }

  const rollbackRow = await env.DB.prepare(
    `INSERT INTO bot_strategy_switches
       (bot_id, from_strategy_id, to_strategy_id, improvement_id, source, rollback_of, note)
     VALUES (?, ?, ?, ?, 'rollback', ?, 'Возврат прежней стратегии') RETURNING id`,
  )
    .bind(
      bot.id,
      original.to_strategy_id,
      previous.id,
      original.improvement_id,
      original.id,
    )
    .first<{ id: number }>();
  const newId = Number(rollbackRow?.id || 0);
  if (!newId) throw new ImprovementError("Не удалось записать возврат стратегии", 500);

  await env.DB.prepare(
    `UPDATE bot_strategy_switches SET reverted_at = CURRENT_TIMESTAMP WHERE id = ? AND reverted_at IS NULL`,
  )
    .bind(original.id)
    .run();
  if (original.improvement_id) {
    await env.DB.prepare(
      `UPDATE strategy_improvements
          SET status = 'reverted', resolved_at = COALESCE(resolved_at, CURRENT_TIMESTAMP)
        WHERE id = ? AND status = 'switched'`,
    )
      .bind(original.improvement_id)
      .run();
  }

  await logEvent(
    env,
    "info",
    `Бот «${bot.name}» возвращён на прежнюю стратегию «${previous.name}» (отмена переключения #${original.id})`,
    bot.id,
  );

  const fresh = await getSwitch(env, newId);
  if (!fresh) throw new ImprovementError("Не удалось прочитать результат возврата", 500);
  return { switch: fresh };
}
