import { logEvent, getSetting, setSetting } from "./db";
import { subrequestBudgetLeft } from "./exchanges";
import { fetchCandleHistory } from "./exchanges";
import { backtestPortfolio, BACKTEST_FEE_PCT, BACKTEST_SLIPPAGE_PCT } from "./backtest";
import {
  closedTradeSlices,
  closedTradeStats,
  compactSlices,
  evaluateTrialOutcome,
  logLearning,
  MIN_LESSON_TRADE_REFS,
  MIN_SLICE_TRADES,
  MIN_STRATEGY_CHANGE_TRADES,
  TRIAL_MAX_DAYS,
  validateAutoLessons,
  type ClosedTradeStats,
  type LessonCandidate,
  type MarketSlices,
  type TrialCriteria,
} from "./learning";
import {
  analyzeBot,
  applyChanges,
  DEFAULT_REVIEW_TRADES,
  describeChanges,
  recordVersion,
  setSuggestionStatus,
  type AnalysisFact,
  type SuggestionChange,
} from "./lessons";
import { parseJsonObject, routerAiChatDetailed } from "./ai";
import { glmBudgetState } from "./glmBudget";
import { applyStyle, normalizeCoinStyle } from "./profiles";
import { mergeConfig, type Candle, type Env, type StrategyConfig } from "./types";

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
  gate: unknown;
  evaluation: unknown;
  lesson_ids: number[];
  provider?: string | null;
  trial_started_at: string | null;
  trial_until: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface SwitchView {
  id: number;
  bot_id: number;
  from_bot_id: number | null;
  to_bot_id: number | null;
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

/** Turns raw model/provider failures into a short readable reason. */
function humanizeImprovementError(message: string): string {
  const text = String(message || "").trim();
  if (/request too large|tokens per min|\bTPM\b|rate.?limit|429|too many requests/i.test(text)) {
    return "ИИ временно недоступен: превышен лимит запросов (tokens per minute). Попробуем позже, сделки не потеряны.";
  }
  if (/timeout|timed out|aborted/i.test(text)) {
    return "ИИ не ответил вовремя (таймаут запроса). Попробуем позже.";
  }
  if (/ENCRYPTION_KEY|GROQ_API_KEY|ROUTERAI_API_KEY|not configured/i.test(text)) {
    return `Ошибка настройки сервера: ${text}`;
  }
  return text || "Неизвестная ошибка";
}

/** Removes a trailing improvement suffix from a bot name. */
function stripImprovementSuffix(name: string): string {
  const base = String(name || "")
    .replace(/\s*·\s*улучш(?:\.|ено)\s*(?:ИИ|GLM)?\s*#?\s*\d*\s*$/i, "")
    .replace(/\s*·\s*улучшеный ИИ\s*$/i, "")
    .trim();
  return base || String(name || "");
}

function rowToImprovement(row: any): ImprovementView {
  const changes = parseJson<unknown>(row.changes, []);
  const lessonIds = parseJson<unknown>(row.lesson_ids, []);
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
    gate: parseJson(row.gate, null),
    evaluation: parseJson(row.evaluation, null),
    lesson_ids: Array.isArray(lessonIds) ? lessonIds.map(Number).filter((n) => Number.isInteger(n)) : [],
    provider: row.provider ?? null,
    trial_started_at: row.trial_started_at ?? null,
    trial_until: row.trial_until ?? null,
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
    from_bot_id: row.from_bot_id == null ? null : Number(row.from_bot_id),
    to_bot_id: row.to_bot_id == null ? null : Number(row.to_bot_id),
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
  const baseName = stripImprovementSuffix(sourceName);
  const suffix = ` · улучшено GLM #${n}`;
  const base = baseName.slice(0, Math.max(1, 120 - suffix.length));
  return `${base}${suffix}`;
}

/** Closed trades on the improved strategy needed before it is judged against the old one. */
export const AUTO_EVAL_MIN_TRADES = 10;

const STOP_WIDENING_PATHS = new Set([
  "indicators.adaptive.initialStopMult",
  "indicators.atr.slMult",
  "exit.stopLossPct",
  "exit.breakoutExit.emergencyPct",
]);

const RISK_INCREASE_PATHS = new Set([
  "indicators.adaptive.bearSizeFactor",
  "risk.riskPerTradePct",
  "risk.maxPositionQuotePct",
  "risk.maxOpenTrades",
  "risk.dailyLossLimitPct",
  "risk.maxRiskMultiplier",
  "risk.maxPositionsPerCoin",
  "risk.maxCorrelatedPositions",
]);

/**
 * Hard risk direction check for the expanded Level-1 control:
 *  - risk sizing/count/daily-loss/bear-size/multiplier may only go down;
 *  - minEdgeFeeMult (minimum target vs fees) may only go up;
 *  - dynamicRisk may be enabled but not disabled;
 *  - portfolio caps: 0 = off, so 0 → positive tightens (allowed), positive → 0
 *    or a higher positive value loosens (rejected).
 */
function riskIncreaseReason(path: string, from: number, to: number): string | null {
  if (RISK_INCREASE_PATHS.has(path) && to > from) {
    return "увеличение риска/лимита запрещено (можно только снижать)";
  }
  if (path === "risk.dynamicRisk" && from >= 0.5 && to < 0.5) {
    return "отключение динамического риска запрещено (риск не увеличивать)";
  }
  if (path === "risk.minEdgeFeeMult" && to < from) {
    return "снижение минимального edge к комиссиям запрещено (можно только повышать)";
  }
  if (path === "risk.maxTotalRiskPct" || path === "risk.maxTotalExposurePct") {
    if (to <= 0 && from > 0) return "отключение портфельного лимита запрещено (риск не увеличивать)";
    if (from > 0 && to > from) return "увеличение портфельного лимита запрещено (можно только снижать)";
  }
  if (path === "risk.maxPositionsPerCoin" || path === "risk.maxCorrelatedPositions") {
    if (to <= 0 && from > 0) return "отключение корреляционного лимита запрещено (риск не увеличивать)";
  }
  return null;
}

/**
 * Fact check before an improvement may be applied automatically.
 * The stop-widening advice from analysis #5 was wrong: all losing trades kept
 * falling after the stop-out, so a wider stop would only have lost more.
 * A wider stop is accepted only when most losing trades actually recovered
 * back to entry within 24 h after the exit (post_exit_returned_to_entry),
 * and every change must point at the trades that were really analysed.
 * Deterministic hard limits stay on top of that: initialStopMult never goes
 * above 0.75 and no risk limit may be loosened.
 */
export function validateAutoChanges(
  changes: SuggestionChange[],
  facts: AnalysisFact[],
  options: { closedTrades?: number; force?: boolean } = {},
): { accepted: SuggestionChange[]; rejected: Array<{ change: SuggestionChange; reason: string }> } {
  const accepted: SuggestionChange[] = [];
  const rejected: Array<{ change: SuggestionChange; reason: string }> = [];
  const closedTrades = options.closedTrades;
  const force = Boolean(options.force);
  if (!force && closedTrades != null && closedTrades < MIN_STRATEGY_CHANGE_TRADES) {
    const reason =
      `выборка ${closedTrades} закрытых сделок < ${MIN_STRATEGY_CHANGE_TRADES}: ` +
      `менять числовые параметры всей стратегии запрещено (защита от подгонки под шум)`;
    return { accepted, rejected: changes.map((change) => ({ change, reason })) };
  }
  const analyzedIds = new Set(facts.map((f) => f.trade_id));
  const withPostExit = facts.filter((f) => f.post_exit_bars > 0 && f.post_exit_returned_to_entry !== null);
  const recovered = withPostExit.filter((f) => f.post_exit_returned_to_entry === true).length;
  const stopsWiderIsJustified =
    withPostExit.length >= MIN_SLICE_TRADES && recovered > withPostExit.length / 2;

  for (const change of changes) {
    const numeric = typeof change.from !== "string" && typeof change.to !== "string";
    const from = numeric ? Number(change.from) : NaN;
    const to = numeric ? Number(change.to) : NaN;
    if (numeric && change.path === "indicators.adaptive.initialStopMult") {
      if (to > 0.75) {
        rejected.push({
          change,
          reason: "initialStopMult нельзя ставить выше 0.75 ATR — жёсткий лимит",
        });
        continue;
      }
      if (to <= 0 && from > 0) {
        rejected.push({
          change,
          reason: "отключение жёсткого стопа (initialStopMult=0) запрещено — риск не увеличивать",
        });
        continue;
      }
    }
    if (numeric) {
      const riskReason = riskIncreaseReason(change.path, from, to);
      if (riskReason) {
        rejected.push({ change, reason: riskReason });
        continue;
      }
    }
    if (numeric && STOP_WIDENING_PATHS.has(change.path) && to > from) {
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
    const referenced = new Set(change.trade_ids.map(Number).filter((id) => analyzedIds.has(id)));
    if (change.trade_ids.length > 0 && referenced.size === 0) {
      rejected.push({
        change,
        reason: "ссылается на сделки, которых не было в разборе",
      });
      continue;
    }
    if (!force && referenced.size < MIN_LESSON_TRADE_REFS) {
      rejected.push({
        change,
        reason:
          `изменение подтверждено ${referenced.size} разобранными сделками, ` +
          `нужно минимум ${MIN_LESSON_TRADE_REFS} (защита от подгонки под шум)`,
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
  symbols: string | null;
}

export interface AutoImproveSummary {
  checked: number;
  created: ImprovementView[];
  applied: Array<{ improvement: ImprovementView; switch: SwitchView }>;
  gate_rejected_items: ImprovementView[];
  pending: ImprovementView[];
  no_changes: number;
  failed: number;
  skipped: number;
  skipped_pilot: number;
  skipped_budget: number;
  gate_rejected: number;
  evaluated: SwitchEvaluationItem[];
  progress: SwitchProgressItem[];
}

/** Keeps the continuous pilot lineage: an auto-switched replacement bot inherits the slot. */
async function addPilotBot(env: Env, newBotId: number): Promise<void> {
  try {
    const raw = await getSetting(env.DB, "learning_pilot_bots", "");
    const ids = String(raw || "")
      .split(/[^0-9]+/)
      .map((part) => Number(part))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (!ids.length || ids.includes(newBotId)) return;
    ids.push(newBotId);
    await setSetting(env.DB, "learning_pilot_bots", ids.join(","));
  } catch {
    // membership transfer is best-effort diagnostics; never break the switch
  }
}

async function pilotBotIds(env: Env): Promise<Set<number>> {
  const raw = await getSetting(env.DB, "learning_pilot_bots", "");
  return new Set(
    String(raw || "")
      .split(/[^0-9]+/)
      .map((part) => Number(part))
      .filter((n) => Number.isInteger(n) && n > 0),
  );
}

// ---------------------------------------------------------------------------
// Backtest gate: an automatic change is applied only when a replay on real
// history shows it is robust, not merely lucky on one window.
//
// The gate splits the loaded 90-day history into two independent periods
// (A = older half, B = newer half), runs baseline and candidate on both and
// rejects the change unless:
//   • both periods have enough trades (scaled from the 9-coin/185-day bar),
//     positive net, PF >= 1.3, no worse drawdown/losing streak than base;
//   • PF in each period is not worse than the current config;
//   • the combined net is strictly better than the current config;
//   • a cost stress test (fees 0.15 %, slippage 0.10 % per side) stays
//     profitable.
// History comes from the shared D1 candle_cache first; a cold cache fetches
// at most GATE_FETCH_SYMBOLS new symbols per run, so the pool grows to the
// 9-coin target over subsequent reviews without burning the 50-request budget.
// ---------------------------------------------------------------------------

export const GATE_DAYS = 90;
export const GATE_SYMBOLS = 9;
const GATE_FETCH_SYMBOLS = 3;
const GATE_MIN_SYMBOLS = 3;
const GATE_CACHE_BARS = 2280; // 90 days + warm-up, shared with /backtest/run keys
const GATE_CACHE_TTL_MS = 7 * 24 * 60 * 60_000;
const GATE_WARMUP = 120;
const GATE_MIN_PF = 1.3;
const GATE_MAX_DD_EXTRA = 5;
const GATE_STRESS_FEE_PCT = 0.15;
const GATE_STRESS_SLIPPAGE_PCT = 0.1;

interface GateReportStats {
  symbols: number;
  days: number;
  trades: number;
  net_pnl: number;
  gross_win: number;
  gross_loss: number;
  fees: number;
  profit_factor: number;
  max_drawdown_pct: number;
  win_rate: number;
  max_losing_streak: number;
}

export interface BacktestGateResult {
  evaluated: boolean;
  passed: boolean;
  lessons_only?: boolean;
  reason: string;
  symbols: string[];
  periods?: {
    A: { before: GateReportStats; candidate: GateReportStats };
    B: { before: GateReportStats; candidate: GateReportStats };
  };
  stress?: { before?: GateReportStats; candidate: GateReportStats };
  thresholds?: { min_pf: number; symbols_target: number; days: number; stress_fee_pct: number; stress_slippage_pct: number };
  baseline?: GateReportStats;
  candidate?: GateReportStats;
}

function r2(value: number): number {
  return Math.round(value * 100) / 100;
}

function gateStats(report: { stats: any; trades?: any[] }): GateReportStats {
  let streak = 0;
  let maxStreak = 0;
  for (const trade of report.trades || []) {
    if (Number(trade.net_pnl || 0) < 0) {
      streak += 1;
      if (streak > maxStreak) maxStreak = streak;
    } else {
      streak = 0;
    }
  }
  const grossWin = Number(report.stats.gross_pnl || 0) >= 0
    ? Number(report.stats.gross_pnl || 0) + Number(report.stats.fees || 0)
    : 0;
  // Backtest stats carry gross_pnl, fees, net_pnl: net = gross - fees, so the
  // winning side is reconstructed from net and the loss side from fees.
  const net = Number(report.stats.net_pnl || 0);
  const fees = Number(report.stats.fees || 0);
  const gross = net + fees;
  const pfFromStats = report.stats.profit_factor == null ? null : Number(report.stats.profit_factor);
  const losses = Number(report.stats.losses || 0);
  let grossWinCalc = grossWin;
  let grossLossCalc = Math.max(0, gross - grossWinCalc);
  if (pfFromStats !== null && pfFromStats > 0 && pfFromStats < 99) {
    // Use winner/loser sums from the trade list when available for an exact
    // gross win / gross loss split (needed for combined PF over A+B).
    const trades = report.trades || [];
    if (trades.length) {
      grossWinCalc = trades.filter((t: any) => Number(t.net_pnl || 0) > 0).reduce((s: number, t: any) => s + Number(t.net_pnl || 0), 0);
      grossLossCalc = Math.abs(trades.filter((t: any) => Number(t.net_pnl || 0) <= 0).reduce((s: number, t: any) => s + Number(t.net_pnl || 0), 0));
    }
  } else if (losses === 0 && net > 0) {
    grossWinCalc = net;
    grossLossCalc = 0;
  }
  return {
    symbols: Number(report.stats.symbols || 0),
    days: Number(report.stats.days || 0),
    trades: Number(report.stats.trades || 0),
    net_pnl: r2(net),
    gross_win: r2(grossWinCalc),
    gross_loss: r2(grossLossCalc),
    fees: r2(fees),
    profit_factor: pfFromStats == null ? (grossLossCalc > 0 ? r2(grossWinCalc / grossLossCalc) : grossWinCalc > 0 ? 99 : 0) : r2(pfFromStats),
    max_drawdown_pct: r2(Number(report.stats.max_drawdown_pct || 0)),
    win_rate: r2(Number(report.stats.win_rate || 0)),
    max_losing_streak: maxStreak,
  };
}

function combineGateStats(parts: GateReportStats[]): GateReportStats {
  const gw = parts.reduce((s, p) => s + p.gross_win, 0);
  const gl = parts.reduce((s, p) => s + p.gross_loss, 0);
  return {
    symbols: Math.max(0, ...parts.map((p) => p.symbols)),
    days: parts.reduce((s, p) => s + p.days, 0),
    trades: parts.reduce((s, p) => s + p.trades, 0),
    net_pnl: r2(parts.reduce((s, p) => s + p.net_pnl, 0)),
    gross_win: r2(gw),
    gross_loss: r2(gl),
    fees: r2(parts.reduce((s, p) => s + p.fees, 0)),
    profit_factor: gl > 0 ? r2(gw / gl) : gw > 0 ? 99 : 0,
    max_drawdown_pct: r2(Math.max(0, ...parts.map((p) => p.max_drawdown_pct))),
    win_rate: 0,
    max_losing_streak: Math.max(0, ...parts.map((p) => p.max_losing_streak)),
  };
}

function gateStatsText(s: GateReportStats): string {
  return (
    `net ${s.net_pnl.toFixed(2)}, сделок ${s.trades}, PF ${s.profit_factor.toFixed(2)}, ` +
    `DD ${s.max_drawdown_pct.toFixed(1)}%, серия ${s.max_losing_streak}, комиссии ${s.fees.toFixed(2)}`
  );
}

async function readGateHistory(env: Env, symbol: string): Promise<Candle[] | null> {
  const key = `bt:${symbol}|1h|${GATE_CACHE_BARS}`;
  try {
    const row = await env.DB.prepare("SELECT candles, fetched_at FROM candle_cache WHERE key = ?")
      .bind(key)
      .first<{ candles: string; fetched_at: number }>();
    if (!row || Date.now() - Number(row.fetched_at || 0) >= GATE_CACHE_TTL_MS) return null;
    const parsed = JSON.parse(row.candles);
    return Array.isArray(parsed) && parsed.length >= 300 ? (parsed as Candle[]) : null;
  } catch {
    return null;
  }
}

async function loadGateHistory(env: Env, symbol: string, allowFetch: boolean): Promise<Candle[] | null> {
  const cached = await readGateHistory(env, symbol);
  if (cached) return cached;
  if (!allowFetch || subrequestBudgetLeft() < 6) return null;
  for (const venue of ["bybit", "okx"]) {
    const need = venue === "bybit" ? 4 : 9;
    if (subrequestBudgetLeft() < need) return null;
    try {
      const candles = await fetchCandleHistory(venue, symbol, "1h", GATE_CACHE_BARS, venue === "bybit" ? 3 : 8);
      if (candles.length >= 300) {
        const key = `bt:${symbol}|1h|${GATE_CACHE_BARS}`;
        await env.DB.prepare(
          "INSERT INTO candle_cache (key, source, candles, fetched_at) VALUES (?, ?, ?, ?) " +
            "ON CONFLICT(key) DO UPDATE SET source = excluded.source, candles = excluded.candles, fetched_at = excluded.fetched_at",
        )
          .bind(key, `backtest:${venue}`, JSON.stringify(candles), Date.now())
          .run()
          .catch(() => undefined);
        return candles as Candle[];
      }
    } catch {
      // try the next venue, budget permitting
    }
  }
  return null;
}

function gateCandidates(botSymbols: string | null, recentSymbols: string[]): string[] {
  const own = parseJson<string[]>(botSymbols, []);
  const ordered: string[] = [];
  for (const symbol of [...(Array.isArray(own) ? own : []), ...recentSymbols]) {
    const s = String(symbol || "").trim();
    if (s && !ordered.includes(s) && s !== "BTC/USDT") ordered.push(s);
  }
  return ordered;
}

function splitGatePeriods(
  picked: Array<{ symbol: string; candles: Candle[] }>,
  btc: Candle[],
): {
  aCoins: Array<{ symbol: string; candles: Candle[] }>;
  bCoins: Array<{ symbol: string; candles: Candle[] }>;
  aBtc: Candle[];
  bBtc: Candle[];
} | null {
  const btcSorted = btc.slice().sort((a, b) => a.ts - b.ts);
  if (btcSorted.length < GATE_WARMUP * 2 + 240) return null;
  const splitTs = btcSorted[Math.floor(btcSorted.length / 2)].ts;
  const warmMs = GATE_WARMUP * 60 * 60_000;
  const aCoins: Array<{ symbol: string; candles: Candle[] }> = [];
  const bCoins: Array<{ symbol: string; candles: Candle[] }> = [];
  for (const part of picked) {
    const sorted = part.candles.slice().sort((a, b) => a.ts - b.ts);
    const a = sorted.filter((c) => c.ts < splitTs);
    const idx = sorted.findIndex((c) => c.ts >= splitTs);
    const startB = Math.max(0, (idx < 0 ? sorted.length : idx) - GATE_WARMUP);
    const b = sorted.slice(startB);
    if (a.length > GATE_WARMUP + 240) aCoins.push({ symbol: part.symbol, candles: a });
    if (b.length > GATE_WARMUP + 240) bCoins.push({ symbol: part.symbol, candles: b });
  }
  const aBtc = btcSorted.filter((c) => c.ts < splitTs);
  const bBtc = btcSorted.filter((c) => c.ts >= splitTs - warmMs);
  if (aCoins.length < 2 || bCoins.length < 2) return null;
  return { aCoins, bCoins, aBtc, bBtc };
}

function gateMinTrades(symbols: number, days: number): number {
  // The acceptance bar is 30 trades on 9 coins over ~185 days. Scale it by
  // the actual pool and window so a cold 3-coin/45-day run is not held to a
  // trade count its window can never produce, while a 9-coin run still
  // demands a statistically meaningful sample.
  const scaled = 30 * (symbols / 9) * (days / 185);
  return Math.max(3, Math.round(scaled));
}

function periodFailures(base: GateReportStats, candidate: GateReportStats, minTrades: number): string[] {
  const out: string[] = [];
  if (candidate.trades < minTrades) out.push(`сделок ${candidate.trades} < ${minTrades}`);
  if (candidate.net_pnl <= 0) out.push(`net ${candidate.net_pnl.toFixed(2)} ≤ 0`);
  if (candidate.profit_factor < GATE_MIN_PF) out.push(`PF ${candidate.profit_factor.toFixed(2)} < ${GATE_MIN_PF}`);
  if (candidate.profit_factor + 0.05 < base.profit_factor) out.push(`PF ниже базы ${base.profit_factor.toFixed(2)}`);
  if (candidate.max_drawdown_pct > base.max_drawdown_pct + GATE_MAX_DD_EXTRA) {
    out.push(`DD ${candidate.max_drawdown_pct.toFixed(1)}% > базы ${base.max_drawdown_pct.toFixed(1)}% + ${GATE_MAX_DD_EXTRA}`);
  }
  if (candidate.max_losing_streak > Math.max(base.max_losing_streak + 1, 4)) {
    out.push(`серия убытков ${candidate.max_losing_streak} > базы ${base.max_losing_streak}`);
  }
  return out;
}

export async function runBacktestGate(
  env: Env,
  args: {
    botSymbols: string | null;
    recentSymbols: string[];
    sourceParams: StrategyConfig;
    candidateParams: StrategyConfig;
  },
): Promise<BacktestGateResult> {
  const candidates = gateCandidates(args.botSymbols, args.recentSymbols);
  const maxBars = GATE_DAYS * 24 + GATE_WARMUP;
  const picked: Array<{ symbol: string; candles: Candle[] }> = [];
  const seen = new Set<string>();
  // Prefer symbols that already have fresh cached history: no network cost.
  for (const symbol of candidates) {
    if (picked.length >= GATE_SYMBOLS) break;
    const candles = await readGateHistory(env, symbol);
    if (candles) {
      picked.push({ symbol, candles: candles.slice(-maxBars) });
      seen.add(symbol);
    }
  }
  // Fill remaining slots from the venue, capped per run so the pool grows
  // over reviews instead of exhausting the invocation's request budget.
  let fetched = 0;
  if (picked.length < GATE_SYMBOLS) {
    for (const symbol of candidates) {
      if (picked.length >= GATE_SYMBOLS || fetched >= GATE_FETCH_SYMBOLS) break;
      if (seen.has(symbol)) continue;
      if (subrequestBudgetLeft() < 6) break;
      const candles = await loadGateHistory(env, symbol, true);
      if (candles) {
        picked.push({ symbol, candles: candles.slice(-maxBars) });
        seen.add(symbol);
        fetched += 1;
      }
    }
  }
  if (picked.length < GATE_MIN_SYMBOLS) {
    return {
      evaluated: false,
      passed: false,
      reason: `недостаточно истории для бэктеста (монет ${picked.length} из ${GATE_SYMBOLS})`,
      symbols: picked.map((p) => p.symbol),
      thresholds: { min_pf: GATE_MIN_PF, symbols_target: GATE_SYMBOLS, days: GATE_DAYS, stress_fee_pct: GATE_STRESS_FEE_PCT, stress_slippage_pct: GATE_STRESS_SLIPPAGE_PCT },
    };
  }
  let btcRaw = await readGateHistory(env, "BTC/USDT");
  if (!btcRaw) btcRaw = await loadGateHistory(env, "BTC/USDT", true);
  if (!btcRaw) {
    return {
      evaluated: false,
      passed: false,
      reason: "нет истории BTC/USDT для бэктеста",
      symbols: picked.map((p) => p.symbol),
      thresholds: { min_pf: GATE_MIN_PF, symbols_target: GATE_SYMBOLS, days: GATE_DAYS, stress_fee_pct: GATE_STRESS_FEE_PCT, stress_slippage_pct: GATE_STRESS_SLIPPAGE_PCT },
    };
  }
  const split = splitGatePeriods(picked, btcRaw.slice(-maxBars));
  if (!split) {
    return {
      evaluated: false,
      passed: false,
      reason: "недостаточно общей истории для двух периодов A/B",
      symbols: picked.map((p) => p.symbol),
      thresholds: { min_pf: GATE_MIN_PF, symbols_target: GATE_SYMBOLS, days: GATE_DAYS, stress_fee_pct: GATE_STRESS_FEE_PCT, stress_slippage_pct: GATE_STRESS_SLIPPAGE_PCT },
    };
  }
  const baseOptions = {
    startBalance: 1000,
    use4h: true,
    env,
    feePct: BACKTEST_FEE_PCT,
    slippagePct: BACKTEST_SLIPPAGE_PCT,
  };
  const stressOptions = {
    startBalance: 1000,
    use4h: true,
    env,
    feePct: GATE_STRESS_FEE_PCT,
    slippagePct: GATE_STRESS_SLIPPAGE_PCT,
  };
  let baseA: GateReportStats;
  let candA: GateReportStats;
  let baseB: GateReportStats;
  let candB: GateReportStats;
  let stressA: GateReportStats;
  let stressB: GateReportStats;
  try {
    const [baseAReport, candAReport, baseBReport, candBReport, stressAReport, stressBReport] = await Promise.all([
      backtestPortfolio(split.aCoins, args.sourceParams, { ...baseOptions, btcCandles: split.aBtc }),
      backtestPortfolio(split.aCoins, args.candidateParams, { ...baseOptions, btcCandles: split.aBtc }),
      backtestPortfolio(split.bCoins, args.sourceParams, { ...baseOptions, btcCandles: split.bBtc }),
      backtestPortfolio(split.bCoins, args.candidateParams, { ...baseOptions, btcCandles: split.bBtc }),
      backtestPortfolio(split.aCoins, args.candidateParams, { ...stressOptions, btcCandles: split.aBtc }),
      backtestPortfolio(split.bCoins, args.candidateParams, { ...stressOptions, btcCandles: split.bBtc }),
    ]);
    baseA = gateStats(baseAReport);
    candA = gateStats(candAReport);
    baseB = gateStats(baseBReport);
    candB = gateStats(candBReport);
    stressA = gateStats(stressAReport);
    stressB = gateStats(stressBReport);
  } catch (cause) {
    return {
      evaluated: false,
      passed: false,
      reason: `ошибка бэктеста: ${cause instanceof Error ? cause.message : String(cause)}`.slice(0, 300),
      symbols: picked.map((p) => p.symbol),
      thresholds: { min_pf: GATE_MIN_PF, symbols_target: GATE_SYMBOLS, days: GATE_DAYS, stress_fee_pct: GATE_STRESS_FEE_PCT, stress_slippage_pct: GATE_STRESS_SLIPPAGE_PCT },
    };
  }
  const minTradesA = gateMinTrades(split.aCoins.length, Math.max(1, candA.days));
  const minTradesB = gateMinTrades(split.bCoins.length, Math.max(1, candB.days));
  const failA = periodFailures(baseA, candA, minTradesA);
  const failB = periodFailures(baseB, candB, minTradesB);
  const combinedBase = combineGateStats([baseA, baseB]);
  const combinedCand = combineGateStats([candA, candB]);
  const combinedStress = combineGateStats([stressA, stressB]);
  if (!(combinedCand.net_pnl > combinedBase.net_pnl)) {
    failA.push(`итог A+B ${combinedCand.net_pnl.toFixed(2)} ≤ базы ${combinedBase.net_pnl.toFixed(2)}`);
  }
  if (combinedCand.profit_factor + 0.05 < combinedBase.profit_factor) {
    failA.push(`PF A+B ${combinedCand.profit_factor.toFixed(2)} ниже базы ${combinedBase.profit_factor.toFixed(2)}`);
  }
  if (!(combinedStress.net_pnl > 0 && combinedStress.profit_factor >= 1.0)) {
    failA.push(`стресс комиссий: net ${combinedStress.net_pnl.toFixed(2)}, PF ${combinedStress.profit_factor.toFixed(2)}`);
  }
  const failures = [...failA.map((x) => `A: ${x}`), ...failB.map((x) => `B: ${x}`)];
  const passed = failures.length === 0;
  const symbolsText = picked.map((p) => p.symbol.replace("/USDT", "")).join(", ");
  const reason =
    `${GATE_DAYS} дн. (A/B), монет ${picked.length}/${GATE_SYMBOLS} (${symbolsText}; A ${split.aCoins.length}, B ${split.bCoins.length}); ` +
    `A: база [${gateStatsText(baseA)}] → улучш. [${gateStatsText(candA)}]; ` +
    `B: база [${gateStatsText(baseB)}] → улучш. [${gateStatsText(candB)}]; ` +
    `стресс комиссий: net ${combinedStress.net_pnl.toFixed(2)}, PF ${combinedStress.profit_factor.toFixed(2)}` +
    (passed ? " · пройден" : ` · отклонён: ${failures.join("; ")}`);
  return {
    evaluated: true,
    passed,
    reason: reason.slice(0, 4000),
    symbols: picked.map((p) => p.symbol),
    periods: { A: { before: baseA, candidate: candA }, B: { before: baseB, candidate: candB } },
    stress: { candidate: combinedStress },
    thresholds: { min_pf: GATE_MIN_PF, symbols_target: GATE_SYMBOLS, days: GATE_DAYS, stress_fee_pct: GATE_STRESS_FEE_PCT, stress_slippage_pct: GATE_STRESS_SLIPPAGE_PCT },
    baseline: combinedBase,
    candidate: combinedCand,
  };
}

/**
 * Check every pilot bot and run the automatic review where due.
 * Called from the dedicated learning cron tick (and from the admin API).
 *
 * Only bots explicitly listed in the `learning_pilot_bots` setting are ever
 * touched: the production bots stay on their current strategies until the
 * pilot has proven the loop end-to-end.
 */
export async function runAutoImprovements(
  env: Env,
  options: { botId?: number; botIds?: number[]; force?: boolean } = {},
): Promise<AutoImproveSummary> {
  const force = Boolean(options.force);
  const summary: AutoImproveSummary = {
    checked: 0,
    created: [],
    applied: [],
    gate_rejected_items: [],
    pending: [],
    no_changes: 0,
    failed: 0,
    skipped: 0,
    skipped_pilot: 0,
    skipped_budget: 0,
    gate_rejected: 0,
    evaluated: [],
    progress: [],
  };

  // Judge earlier automatic switches first: it needs no network and should
  // archive/roll back even when no new review is due.
  const evaluation = await evaluateAutoSwitches(env);
  summary.evaluated = evaluation.evaluated;
  summary.progress = evaluation.progress;

  // Fail safe: without an explicit pilot list no bot is modified automatically.
  // A forced improvement names its bots explicitly and bypasses the pilot list.
  const pilotIds = await pilotBotIds(env);
  const requestedIds = (options.botIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!pilotIds.size && !force) return summary;

  let bots: { results?: BotCandidate[] };
  if (requestedIds.length) {
    const placeholders = requestedIds.map(() => "?").join(",");
    bots = await env.DB.prepare(
      `SELECT id, name, strategy_id, config, symbols FROM bots WHERE id IN (${placeholders}) AND strategy_id IS NOT NULL ORDER BY id`,
    )
      .bind(...requestedIds)
      .all<BotCandidate>();
  } else if (options.botId) {
    bots = await env.DB.prepare(
      "SELECT id, name, strategy_id, config, symbols FROM bots WHERE id = ? AND strategy_id IS NOT NULL AND archived_at IS NULL ORDER BY id",
    )
      .bind(options.botId)
      .all<BotCandidate>();
  } else {
    bots = await env.DB.prepare(
      "SELECT id, name, strategy_id, config, symbols FROM bots WHERE status = 'running' AND strategy_id IS NOT NULL AND archived_at IS NULL ORDER BY id",
    ).all<BotCandidate>();
  }

  const now = Date.now();
  for (const bot of bots.results || []) {
    summary.checked += 1;
    if (!force && !pilotIds.has(Number(bot.id))) {
      summary.skipped_pilot += 1;
      continue;
    }

    if (!force) {
      // Max once per 24h per bot, even after a failed attempt.
      const lastAttempt = await env.DB.prepare(
        "SELECT MAX(created_at) AS t FROM strategy_improvements WHERE bot_id = ? AND status NOT IN ('pending_glm','retry')",
      )
        .bind(bot.id)
        .first<{ t: string | null }>();
      if (lastAttempt?.t && now - dbTimeMs(lastAttempt.t) < 24 * 60 * 60_000) {
        summary.skipped += 1;
        continue;
      }

      // An unevaluated trial blocks another improvement on the same bot lineage.
      const trial = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM bot_strategy_switches
          WHERE source = 'auto_improvement' AND evaluated_at IS NULL AND reverted_at IS NULL
            AND (bot_id = ? OR from_bot_id = ? OR to_bot_id = ?)`,
      )
        .bind(bot.id, bot.id, bot.id)
        .first<{ n: number }>();
      if (Number(trial?.n || 0) > 0) {
        summary.skipped += 1;
        continue;
      }
    }

    // Trades closed after the bot's last automatic attempt or the switch that
    // put it on its current strategy are the only ones that can trigger a new
    // improvement. Force mode reviews ALL closed trades and ignores thresholds.
    const baseline = await env.DB.prepare(
      `SELECT MAX(t) AS t FROM (
         SELECT MAX(created_at) AS t FROM strategy_improvements WHERE bot_id = ?
         UNION ALL
         SELECT MAX(created_at) AS t FROM bot_strategy_switches WHERE to_bot_id = ? AND source = 'auto_improvement'
       )`,
    )
      .bind(bot.id, bot.id)
      .first<{ t: string | null }>();
    const since = force ? null : (baseline?.t ?? null);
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
    if (!force && (closedSince < 10 || lossesSince < 3)) {
      summary.skipped += 1;
      continue;
    }
    if (force && closedSince === 0) {
      summary.skipped += 1;
      continue;
    }

    // A review uses up to 5 trade contexts + Groq + the A/B backtest gate;
    // the dedicated learning tick starts with the full 50-request budget.
    if (subrequestBudgetLeft() < 12) {
      summary.skipped_budget += 1;
      continue;
    }
    // Approved GLM budget: at most 4 improvements/day and never spend the
    // monthly reserve. Do not start a new series when the cap is reached.
    const glmBudget = await glmBudgetState(env).catch(() => null);
    if (!glmBudget || glmBudget.blocked || glmBudget.improvements_remaining <= 0) {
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
    await logLearning(env, {
      bot_id: bot.id,
      strategy_id: bot.strategy_id,
      improvement_id: improvementId,
      kind: "trigger",
      title: `Запущен авторазбор бота «${bot.name}»`,
      summary: `Закрыто ${closedSince}, убыточных ${lossesSince}${since ? ` с ${since} UTC` : ""}`,
      details: { closed_since: closedSince, losses_since: lossesSince, since, trade_ids: recent.slice(0, 20).map((t) => t.id) },
    });

    try {
      const result = await analyzeBot(env, bot, {
        limit: force ? 30 : DEFAULT_REVIEW_TRADES,
        since,
        resultOwner: { strategyId: null, botId: bot.id },
        force,
        requireGlm: true,
      });
      const analysisId = result.analysis?.id ?? null;
      const proposedChanges = result.suggestion?.changes ?? [];
      const validation = validateAutoChanges(proposedChanges, result.facts || [], {
        closedTrades: Number(result.stats?.closed || closedSince || 0),
        force,
      });
      const changes = validation.accepted;
      const rejectedNote = validation.rejected.length
        ? `Отклонено проверкой фактов: ${validation.rejected
            .map((item) => `${item.change.path} — ${item.reason}`)
            .join("; ")}`.slice(0, 500)
        : null;

      const lessonCandidates: LessonCandidate[] = (result.lessons || []).map((lesson) => ({
        id: Number(lesson.id),
        text: lesson.text,
        evidence: lesson.evidence,
      }));
      const lessonValidation = validateAutoLessons(
        lessonCandidates,
        (result.trades_used || []).map((trade) => trade.id),
        3,
        force ? 1 : MIN_LESSON_TRADE_REFS,
      );
      const acceptedLessons = lessonValidation.accepted;
      const rejectedLessonsNote = lessonValidation.rejected.length
        ? lessonValidation.rejected
            .map((item) => `урок #${item.lesson.id}: ${item.reason}`)
            .join("; ")
            .slice(0, 500)
        : null;

      await logLearning(env, {
        bot_id: bot.id,
        strategy_id: bot.strategy_id,
        improvement_id: improvementId,
        kind: "analysis",
        title: `ИИ разобрал бота «${bot.name}»`,
        summary: result.analysis?.summary ?? null,
        details: {
          analysis_id: analysisId,
          closed_since: closedSince,
          losses_since: lossesSince,
          trades_used: result.trades_used,
          proposed_changes: proposedChanges,
          accepted_changes: changes,
          rejected_changes: validation.rejected,
          lessons_proposed: lessonCandidates,
          lessons_accepted: acceptedLessons.map((l) => l.id),
          lessons_rejected: lessonValidation.rejected.map((item) => ({ id: item.lesson.id, reason: item.reason })),
          patterns: result.analysis?.patterns ?? [],
        },
      });
      for (const lesson of acceptedLessons) {
        await logLearning(env, {
          bot_id: bot.id,
          strategy_id: bot.strategy_id,
          improvement_id: improvementId,
          kind: "lesson_accepted",
          title: `Урок принят детерминированной проверкой: ${lesson.text.slice(0, 120)}`,
          summary: `Ссылка на разобранные сделки: ${(lesson.evidence?.trade_ids || []).join(", ")}`,
          details: lesson,
        });
      }
      for (const rejected of lessonValidation.rejected) {
        await logLearning(env, {
          bot_id: bot.id,
          strategy_id: bot.strategy_id,
          improvement_id: improvementId,
          kind: "lesson_rejected",
          title: `Урок отклонён: ${rejected.lesson.text.slice(0, 120)}`,
          summary: rejected.reason,
          details: rejected.lesson,
        });
      }

      const disableAnalysisLessons = async (reasonText: string) => {
        if (!analysisId) return;
        await env.DB.prepare(
          `UPDATE strategy_lessons
              SET status = 'disabled', impact_note = ?, updated_at = CURRENT_TIMESTAMP
            WHERE bot_id = ? AND strategy_id IS NULL AND analysis_id = ?`,
        )
          .bind(reasonText.slice(0, 300), bot.id, analysisId)
          .run();
      };

      if (!changes.length && !acceptedLessons.length) {
        const note = [
          rejectedNote
            ? `ИИ предложил изменения, но все отклонены: ${rejectedNote}`
            : "ИИ не предложил изменений числовых параметров",
          rejectedLessonsNote ? `Уроки отклонены: ${rejectedLessonsNote}` : null,
        ]
          .filter(Boolean)
          .join(" · ")
          .slice(0, 1000);
        await disableAnalysisLessons(note);
        if (result.suggestion) {
          await setSuggestionStatus(env, result.suggestion.id, "rejected");
        }
        await env.DB.prepare(
          `UPDATE strategy_improvements
              SET status = 'no_changes', analysis_id = ?, summary = ?, changes = ?, note = ?
            WHERE id = ?`,
        )
          .bind(
            analysisId,
            result.analysis?.summary ?? null,
            JSON.stringify([]),
            note,
            improvementId,
          )
          .run();
        summary.no_changes += 1;
        await logLearning(env, {
          bot_id: bot.id,
          strategy_id: bot.strategy_id,
          improvement_id: improvementId,
          kind: "no_changes",
          title: `Изменений нет (${bot.name})`,
          summary: note,
          details: { validation, lesson_validation: lessonValidation },
        });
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
      // A style bot needs a valid style; if kind was switched to "style"
      // without an explicit style, default to the conservative "trend" one.
      if (cloneParams.kind === "style" && !normalizeCoinStyle(cloneParams.style)) {
        cloneParams.style = "trend";
      }

      // Backtest gate for numeric changes: A/B periods, PF/drawdown/fees streak
      // and a cost stress test. A lessons-only proposal has no numeric delta to
      // replay and is carried by the deterministic lesson validation + trial.
      let gate: BacktestGateResult;
      if (changes.length > 0 && force) {
        gate = {
          evaluated: false,
          passed: true,
          lessons_only: false,
          reason: "принудительное улучшение GLM: пороги и бэктест-гейт не блокируют (по решению пользователя)",
          symbols: [],
        };
      } else if (changes.length > 0) {
        gate = await runBacktestGate(env, {
          botSymbols: bot.symbols,
          recentSymbols: (result.trades_used || []).map((t) => t.symbol),
          sourceParams,
          candidateParams: cloneParams,
        });
      } else {
        gate = {
          evaluated: false,
          passed: true,
          lessons_only: true,
          reason: "числовые параметры не менялись — только уроки ИИ",
          symbols: [],
        };
      }
      if (gate.evaluated && !gate.passed && !force) {
        const gateNote = `Бэктест-гейт отклонил изменения: ${gate.reason}`.slice(0, 1000);
        await env.DB.prepare(
          `UPDATE strategy_improvements
              SET status = 'rejected', analysis_id = ?, summary = ?, changes = ?, note = ?, gate = ?
            WHERE id = ? AND status = 'running'`,
        )
          .bind(
            analysisId,
            result.analysis?.summary ?? null,
            JSON.stringify(changes),
            gateNote,
            JSON.stringify(gate),
            improvementId,
          )
          .run();
        if (result.suggestion) {
          await setSuggestionStatus(env, result.suggestion.id, "rejected");
        }
        await disableAnalysisLessons(gateNote);
        summary.gate_rejected += 1;
        await logLearning(env, {
          bot_id: bot.id,
          strategy_id: bot.strategy_id,
          improvement_id: improvementId,
          kind: "gate_rejected",
          title: `Бэктест-гейт отклонил изменение (${bot.name})`,
          summary: gate.reason,
          details: { gate, changes, rejected_lessons: lessonValidation.rejected },
        });
        await logEvent(
          env,
          "info",
          `Автоулучшение бота «${bot.name}» отклонено бэктестом: ${gate.reason}`.slice(0, 500),
          bot.id,
        );
        const rejectedView = await getImprovement(env, improvementId);
        if (rejectedView) summary.gate_rejected_items.push(rejectedView);
        continue;
      }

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

      const changeSummary = changes.length
        ? describeChanges(changes, 6)
        : `уроки ИИ (${acceptedLessons.length})`;
      const description = `Автоулучшение «${source.name}»: ${result.analysis?.summary || changeSummary}`.slice(0, 500);
      const clone = await env.DB.prepare(
        "INSERT INTO strategies (name, kind, description, params) VALUES (?, ?, ?, ?) RETURNING *",
      )
        .bind(cloneName, cloneParams.kind || source.kind, description, JSON.stringify(cloneParams))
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
        gate.lessons_only
          ? `Только уроки: ${gate.reason}`
          : gate.evaluated
            ? `Бэктест-гейт: ${gate.reason}`
            : `Бэктест-гейт не выполнен: ${gate.reason}`,
        rejectedNote,
        rejectedLessonsNote ? `Уроки отклонены: ${rejectedLessonsNote}` : null,
      ]
        .filter(Boolean)
        .join(" · ")
        .slice(0, 1000);
      await env.DB.prepare(
        `UPDATE strategy_improvements
            SET clone_strategy_id = ?, analysis_id = ?, status = 'proposed', summary = ?, changes = ?,
                note = ?, gate = ?, lesson_ids = ?, provider = ?
          WHERE id = ?`,
      )
        .bind(
          cloneId,
          analysisId,
          result.analysis?.summary ?? null,
          JSON.stringify(changes),
          improvementNote,
          JSON.stringify(gate),
          JSON.stringify(acceptedLessons.map((lesson) => lesson.id)),
          result.provider,
          improvementId,
        )
        .run();

      // The AI suggestion now lives in the clone; it must not be applied to
      // the untouched original strategy from the bot review panel.
      if (result.suggestion) {
        await setSuggestionStatus(env, result.suggestion.id, "superseded");
      }
      // Lessons from this analysis move to the clone: validated ones become
      // active (the entry filter sees them), rejected ones are disabled with
      // the deterministic reason recorded in impact_note.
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
      for (const lesson of acceptedLessons) {
        await env.DB.prepare(
          `UPDATE strategy_lessons
              SET strategy_id = ?, bot_id = NULL, status = 'active',
                  activated_at = COALESCE(activated_at, CURRENT_TIMESTAMP),
                  impact_note = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`,
        )
          .bind(cloneId, `Активирован на клоне #${cloneId} (автоулучшение #${improvementId})`, lesson.id)
          .run();
      }
      for (const rejected of lessonValidation.rejected) {
        await env.DB.prepare(
          `UPDATE strategy_lessons
              SET strategy_id = ?, bot_id = NULL, status = 'disabled', impact_note = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`,
        )
          .bind(cloneId, rejected.reason.slice(0, 300), rejected.lesson.id)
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

      const shouldApply = force ? true : changes.length > 0 ? gate.evaluated && gate.passed : true;
      await logLearning(env, {
        bot_id: bot.id,
        strategy_id: bot.strategy_id,
        improvement_id: improvementId,
        kind: "gate",
        title: `Бэктест-гейт: ${gate.lessons_only ? "только уроки" : gate.evaluated ? (gate.passed ? "пройден" : "отклонён") : "не выполнен"} (${bot.name})`,
        summary: gate.reason,
        details: { gate, clone_strategy_id: cloneId, clone_name: cloneName, should_apply: shouldApply, lesson_ids: acceptedLessons.map((l) => l.id) },
      });
      await logEvent(
        env,
        "info",
        `Автоулучшение бота «${bot.name}»: создана копия «${cloneName}» (${changeSummary})` +
          (gate.lessons_only
            ? "; только уроки"
            : gate.evaluated
              ? `; бэктест лучше: ${gate.reason}`
              : "; бэктест не выполнен, ждёт решения"),
        bot.id,
      );

      if (shouldApply) {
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
          await logLearning(env, {
            bot_id: bot.id,
            strategy_id: bot.strategy_id,
            improvement_id: improvementId,
            kind: "failed",
            title: `Автопереключение не удалось (${bot.name})`,
            summary: message,
            details: { clone_strategy_id: cloneId },
          });
          const view = await getImprovement(env, improvementId);
          if (view) summary.created.push(view);
        }
      } else {
        // Gate could not evaluate the change: keep the proposal for a manual
        // decision and notify the user.
        const view = await getImprovement(env, improvementId);
        if (view) summary.created.push(view);
      }
    } catch (cause) {
      const raw = cause instanceof Error ? cause.message : String(cause);
      const message = humanizeImprovementError(raw);
      const glmUnavailable =
        /GLM недоступен|ROUTERAI|RouterAI|GLM-бюджет|GLM:|дневной лимит|месячный бюджет|месячный лимит|резерв/i.test(raw);
      await env.DB.prepare(
        `UPDATE strategy_improvements SET status = ?, note = ? WHERE id = ?`,
      )
        .bind(glmUnavailable ? "pending_glm" : "failed", message.slice(0, 300), improvementId)
        .run();
      if (glmUnavailable) {
        await logLearning(env, {
          bot_id: bot.id,
          strategy_id: bot.strategy_id,
          improvement_id: improvementId,
          kind: "no_changes",
          title: `Проверка GLM отложена (${bot.name})`,
          summary: `GLM недоступен: ${message}. Решение не принято, применение отложено до следующего тика.`,
          details: { error: raw.slice(0, 1000), status: "pending_glm" },
        });
        continue;
      }
      summary.failed += 1;
      await logLearning(env, {
        bot_id: bot.id,
        strategy_id: bot.strategy_id,
        improvement_id: improvementId,
        kind: "failed",
        title: `Автоулучшение не удалось (${bot.name})`,
        summary: message,
        details: { error: raw.slice(0, 1000) },
      });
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

async function archiveStrategy(env: Env, strategyId: number): Promise<void> {
  await env.DB.prepare(
    "UPDATE strategies SET archived_at = COALESCE(archived_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP WHERE id = ?",
  )
    .bind(strategyId)
    .run();
}

export interface SwitchEvaluationItem {
  switch_id: number;
  improvement_id: number | null;
  bot_name: string;
  verdict: "kept" | "rolled_back";
  reason: string;
  before: ClosedTradeStats;
  after: ClosedTradeStats;
  criteria: TrialCriteria;
  before_slices?: MarketSlices;
  after_slices?: MarketSlices;
  source_strategy_id: number | null;
  clone_strategy_id: number | null;
}

export interface SwitchProgressItem {
  switch_id: number;
  improvement_id: number | null;
  bot_name: string;
  before: ClosedTradeStats;
  after: ClosedTradeStats;
  min_trades: number;
  trial_until: string | null;
}

/**
 * Evaluate automatic strategy switches against pre-declared trial criteria:
 * after AUTO_EVAL_MIN_TRADES closed trades (or TRIAL_MAX_DAYS timeout, which
 * is judged as not confirmed) the clone is either confirmed and the previous
 * strategy archived, or rolled back automatically and the clone archived.
 */
export async function evaluateAutoSwitches(env: Env): Promise<{
  evaluated: SwitchEvaluationItem[];
  progress: SwitchProgressItem[];
}> {
  const evaluated: SwitchEvaluationItem[] = [];
  const progress: SwitchProgressItem[] = [];
  const { results } = await env.DB.prepare(
    `SELECT w.id, w.bot_id, w.from_bot_id, w.to_bot_id, w.from_strategy_id, w.to_strategy_id,
            w.improvement_id, w.created_at,
            tb.name AS bot_name, tb.strategy_id AS current_strategy_id,
            i.trial_started_at, i.trial_until, i.status AS improvement_status
       FROM bot_strategy_switches w
       LEFT JOIN bots tb ON tb.id = COALESCE(w.to_bot_id, w.bot_id)
       LEFT JOIN strategy_improvements i ON i.id = w.improvement_id
      WHERE w.source = 'auto_improvement'
        AND w.reverted_at IS NULL
        AND w.evaluated_at IS NULL
        AND w.from_strategy_id IS NOT NULL
      ORDER BY w.id`,
  ).all<any>();

  for (const row of results || []) {
    const switchId = Number(row.id);
    const activeBotId = Number(row.to_bot_id ?? row.bot_id);
    const sourceBotId = Number(row.from_bot_id ?? row.bot_id);
    const improvementId = row.improvement_id == null ? null : Number(row.improvement_id);
    const botName = String(row.bot_name || `#${activeBotId}`);
    if (row.current_strategy_id == null || Number(row.current_strategy_id) !== Number(row.to_strategy_id)) {
      // The bot already moved elsewhere — nothing to judge.
      await env.DB.prepare("UPDATE bot_strategy_switches SET evaluated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .bind(switchId)
        .run();
      continue;
    }
    const after = await closedTradeStats(env, activeBotId, { after: String(row.created_at) }, 300, 1000);
    const before = await closedTradeStats(env, sourceBotId, { before: String(row.created_at) }, 300, 1000);
    const startedMs = dbTimeMs(row.trial_started_at ?? row.created_at);
    const elapsedDays = startedMs > 0 ? (Date.now() - startedMs) / (24 * 60 * 60_000) : 0;
    const outcome = evaluateTrialOutcome({
      before,
      after,
      elapsedDays,
      minTrades: AUTO_EVAL_MIN_TRADES,
      maxDays: TRIAL_MAX_DAYS,
    });

    if (!outcome.ready) {
      // One intermediate status message halfway to the trade threshold.
      const half = Math.ceil(AUTO_EVAL_MIN_TRADES / 2);
      if (after.count >= half) {
        const already = await env.DB.prepare(
          "SELECT id FROM learning_journal WHERE switch_id = ? AND kind = 'progress' LIMIT 1",
        )
          .bind(switchId)
          .first<{ id: number }>();
        if (!already) {
          await logLearning(env, {
            bot_id: activeBotId,
            strategy_id: row.to_strategy_id,
            improvement_id: improvementId,
            switch_id: switchId,
            kind: "progress",
            title: `Промежуточный статус испытания (${botName})`,
            summary: `Закрыто ${after.count}/${AUTO_EVAL_MIN_TRADES} сделок: net ${after.total.toFixed(2)} USDT, PF ${after.profit_factor.toFixed(2)}`,
            details: { before, after, elapsed_days: Math.round(elapsedDays * 10) / 10 },
          });
          progress.push({
            switch_id: switchId,
            improvement_id: improvementId,
            bot_name: botName,
            before,
            after,
            min_trades: AUTO_EVAL_MIN_TRADES,
            trial_until: row.trial_until ?? null,
          });
        }
      }
      continue;
    }

    const criteria = outcome.criteria;
    // Deterministic market-condition breakdown for the before/after report
    // (only computed once the trial is decided; one cheap SQL query per side).
    const beforeSlices = await closedTradeSlices(env, sourceBotId, { before: String(row.created_at) });
    const afterSlices = await closedTradeSlices(env, activeBotId, { after: String(row.created_at) });
    if (outcome.verdict === "kept") {
      await archiveStrategy(env, Number(row.from_strategy_id));
      await env.DB.prepare("UPDATE bot_strategy_switches SET evaluated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .bind(switchId)
        .run();
      if (improvementId) {
        await env.DB.prepare(
          `UPDATE strategy_improvements
              SET status = 'confirmed', evaluation = ?, resolved_at = COALESCE(resolved_at, CURRENT_TIMESTAMP)
            WHERE id = ?`,
        )
          .bind(
            JSON.stringify({
              verdict: "kept",
              reason: outcome.reason,
              criteria,
              before,
              after,
              before_slices: compactSlices(beforeSlices),
              after_slices: compactSlices(afterSlices),
            }),
            improvementId,
          )
          .run();
      }
      await logLearning(env, {
        bot_id: activeBotId,
        strategy_id: row.to_strategy_id,
        improvement_id: improvementId,
        switch_id: switchId,
        kind: "confirmed",
        title: `Автоулучшение подтверждено окончательно (${botName})`,
        summary: outcome.reason,
        details: {
          verdict: "kept",
          before,
          after,
          criteria,
          before_slices: compactSlices(beforeSlices),
          after_slices: compactSlices(afterSlices),
          source_strategy_id: row.from_strategy_id,
          clone_strategy_id: row.to_strategy_id,
        },
      });
      await logEvent(
        env,
        "info",
        `Автоулучшение бота «${botName}» подтверждено: ${outcome.reason}. Прежняя стратегия #${row.from_strategy_id} скрыта в архив`,
        activeBotId,
      );
      evaluated.push({
        switch_id: switchId,
        improvement_id: improvementId,
        bot_name: botName,
        verdict: "kept",
        reason: outcome.reason,
        before,
        after,
        criteria,
        before_slices: beforeSlices,
        after_slices: afterSlices,
        source_strategy_id: Number(row.from_strategy_id),
        clone_strategy_id: Number(row.to_strategy_id),
      });
    } else {
      try {
        await rollbackSwitch(env, switchId);
        await archiveStrategy(env, Number(row.to_strategy_id));
        await env.DB.prepare("UPDATE bot_strategy_switches SET evaluated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .bind(switchId)
          .run();
        if (improvementId) {
          await env.DB.prepare(
            `UPDATE strategy_improvements
                SET status = 'reverted', evaluation = ?, resolved_at = COALESCE(resolved_at, CURRENT_TIMESTAMP)
              WHERE id = ?`,
          )
            .bind(
              JSON.stringify({
                verdict: "rolled_back",
                reason: outcome.reason,
                criteria,
                before,
                after,
                before_slices: compactSlices(beforeSlices),
                after_slices: compactSlices(afterSlices),
              }),
              improvementId,
            )
            .run();
        }
        await logLearning(env, {
          bot_id: activeBotId,
          strategy_id: row.to_strategy_id,
          improvement_id: improvementId,
          switch_id: switchId,
          kind: "evaluation",
          title: `Автоулучшение не подтвердилось — выполнен откат (${botName})`,
          summary: outcome.reason,
          details: {
            verdict: "rolled_back",
            before,
            after,
            criteria,
            before_slices: compactSlices(beforeSlices),
            after_slices: compactSlices(afterSlices),
            source_strategy_id: row.from_strategy_id,
            clone_strategy_id: row.to_strategy_id,
          },
        });
        await logEvent(
          env,
          "warning",
          `Автоулучшение бота «${botName}» не подтвердилось: ${outcome.reason}. Авто-откат на стратегию #${row.from_strategy_id}, копия #${row.to_strategy_id} скрыта в архив`,
          activeBotId,
        );
        evaluated.push({
          switch_id: switchId,
          improvement_id: improvementId,
          bot_name: botName,
          verdict: "rolled_back",
          reason: outcome.reason,
          before,
          after,
          criteria,
          before_slices: beforeSlices,
          after_slices: afterSlices,
          source_strategy_id: Number(row.from_strategy_id),
          clone_strategy_id: Number(row.to_strategy_id),
        });
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        await logLearning(env, {
          bot_id: activeBotId,
          improvement_id: improvementId,
          switch_id: switchId,
          kind: "rollback_failed",
          title: `Авто-откат не удался (${botName})`,
          summary: message,
        });
        await logEvent(
          env,
          "warning",
          `Авто-откат улучшения #${switchId} не удался: ${message}`.slice(0, 500),
          activeBotId,
        );
      }
    }
  }
  return { evaluated, progress };
}

async function improvementLineageNumber(env: Env, botId: number): Promise<number> {
  const { results } = await env.DB.prepare(
    "SELECT bot_id, from_bot_id, to_bot_id FROM bot_strategy_switches WHERE source = 'auto_improvement' AND rollback_of IS NULL",
  ).all<any>();
  const rows = results || [];
  const lineage = new Set<number>([botId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      const from = Number(row.from_bot_id ?? row.bot_id);
      const to = Number(row.to_bot_id ?? row.bot_id);
      if (lineage.has(from) || lineage.has(to)) {
        if (!lineage.has(from)) {
          lineage.add(from);
          changed = true;
        }
        if (!lineage.has(to)) {
          lineage.add(to);
          changed = true;
        }
      }
    }
  }
  const relevant = rows.filter((row) => {
    const from = Number(row.from_bot_id ?? row.bot_id);
    const to = Number(row.to_bot_id ?? row.bot_id);
    return lineage.has(from) || lineage.has(to);
  });
  return relevant.length + 1;
}

/**
 * Apply an automatic improvement: the old bot is stopped with the untouched
 * original strategy, and a new bot with the same settings/symbols/account is
 * started on the improved clone. Open positions of the stopped bot stay on
 * it (with exit_config frozen) and are protected by the engine's orphan path.
 */
export async function applyImprovementSwitch(
  env: Env,
  improvementId: number,
): Promise<{ improvement: ImprovementView; switch: SwitchView }> {
  const improvement = await getImprovement(env, improvementId);
  if (!improvement) throw new ImprovementError("Предложение автоулучшения не найдено", 404);
  if (improvement.status !== "proposed") {
    throw new ImprovementError("Предложение уже обработано", 409);
  }
  const bot = await env.DB.prepare("SELECT * FROM bots WHERE id = ?")
    .bind(improvement.bot_id)
    .first<any>();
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
  await snapshotOpenPositions(env, Number(bot.id), improvement.source_strategy_id);

  const improvementNo = await improvementLineageNumber(env, Number(bot.id));
  const nextName = `${stripImprovementSuffix(String(bot.name))} · улучшено GLM #${improvementNo}`;
  const oldStatus = String(bot.status || "stopped");
  const targetStatus = oldStatus === "running" ? "running" : "stopped";

  // Claim the proposal atomically so a double click / concurrent call cannot
  // create two improved bots.
  const claimed = await env.DB.prepare(
    `UPDATE strategy_improvements
        SET status = 'switched', resolved_at = CURRENT_TIMESTAMP,
            trial_started_at = COALESCE(trial_started_at, CURRENT_TIMESTAMP),
            trial_until = COALESCE(trial_until, datetime('now', ?))
      WHERE id = ? AND status = 'proposed'`,
  )
    .bind(`+${TRIAL_MAX_DAYS} days`, improvement.id)
    .run();
  if (Number(claimed.meta?.changes ?? 0) === 0) {
    throw new ImprovementError("Предложение уже обработано", 409);
  }

  let newBotId = 0;
  let switchId = 0;
  let oldStopped = false;
  try {
    const inserted = await env.DB.prepare(
      `INSERT INTO bots
         (name, mode, status, exchange_account_id, symbols, leader_id, strategy_id, config, chat_id,
          auto_select, auto_select_count, auto_select_at, auto_select_result, auto_select_disjoint)
       VALUES (?, ?, 'stopped', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
      .bind(
        nextName,
        String(bot.mode || "ai"),
        bot.exchange_account_id ?? null,
        bot.symbols ?? null,
        bot.leader_id ?? null,
        clone.id,
        bot.config ?? null,
        bot.chat_id ?? null,
        Number(bot.auto_select || 0),
        Number(bot.auto_select_count ?? 20),
        bot.auto_select_at ?? null,
        bot.auto_select_result ?? null,
        Number(bot.auto_select_disjoint || 0),
      )
      .first<{ id: number }>();
    newBotId = Number(inserted?.id || 0);
    if (!newBotId) throw new Error("Не удалось создать улучшенного бота");

    const stopped = await env.DB.prepare(
      "UPDATE bots SET status = 'stopped', archived_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND strategy_id = ?",
    )
      .bind(bot.id, improvement.source_strategy_id)
      .run();
    if (Number(stopped.meta?.changes ?? 0) === 0) {
      throw new ImprovementError("Стратегия бота изменилась во время переключения — обновите страницу", 409);
    }
    oldStopped = true;

    if (targetStatus === "running") {
      await env.DB.prepare("UPDATE bots SET status = 'running', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .bind(newBotId)
        .run();
    }

    const switchRow = await env.DB.prepare(
      `INSERT INTO bot_strategy_switches
         (bot_id, from_bot_id, to_bot_id, from_strategy_id, to_strategy_id, improvement_id, source, note)
       VALUES (?, ?, ?, ?, ?, ?, 'auto_improvement', ?) RETURNING id`,
    )
      .bind(
        newBotId,
        bot.id,
        newBotId,
        improvement.source_strategy_id,
        clone.id,
        improvement.id,
        `Бот #${bot.id} остановлен со стратегией #${improvement.source_strategy_id}; запущен бот #${newBotId} с улучшенной стратегией #${clone.id}`,
      )
      .first<{ id: number }>();
    switchId = Number(switchRow?.id || 0);
    if (!switchId) throw new Error("Не удалось записать переключение");
  } catch (cause) {
    if (oldStopped && oldStatus === "running") {
      await env.DB.prepare(
        "UPDATE bots SET status = 'running', archived_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND strategy_id = ?",
      )
        .bind(bot.id, improvement.source_strategy_id)
        .run()
        .catch(() => undefined);
    }
    if (newBotId && !switchId) {
      await env.DB.prepare("DELETE FROM bots WHERE id = ?").bind(newBotId).run().catch(() => undefined);
    }
    await env.DB.prepare(
      "UPDATE strategy_improvements SET status = 'proposed', resolved_at = NULL, trial_started_at = NULL, trial_until = NULL WHERE id = ? AND status = 'switched'",
    )
      .bind(improvement.id)
      .run()
      .catch(() => undefined);
    throw cause;
  }

  // The improved bot takes over the pilot slot from the stopped bot.
  await addPilotBot(env, newBotId);
  await logEvent(
    env,
    "info",
    `Бот «${bot.name}» #${bot.id} остановлен (стратегия #${improvement.source_strategy_id}); запущен улучшенный бот «${nextName}» #${newBotId} со стратегией «${clone.name}»`,
    newBotId,
  );
  await logLearning(env, {
    bot_id: newBotId,
    strategy_id: clone.id,
    improvement_id: improvement.id,
    switch_id: switchId,
    kind: "switch_started",
    title: `Старт испытания: бот #${newBotId} «${nextName}» на клоне #${clone.id} «${clone.name}»`,
    summary: `Прежний бот #${bot.id} «${bot.name}» остановлен; старая стратегия #${improvement.source_strategy_id}`,
    details: {
      old_bot_id: Number(bot.id),
      new_bot_id: newBotId,
      switch_id: switchId,
      changes: improvement.changes,
      gate: improvement.gate,
      lesson_ids: improvement.lesson_ids,
      trial_min_trades: AUTO_EVAL_MIN_TRADES,
      trial_max_days: TRIAL_MAX_DAYS,
    },
  });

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

async function applyLegacySameBotRollback(
  env: Env,
  original: SwitchView,
  bot: { id: number; name: string; strategy_id: number | null },
  previous: { id: number; name: string; is_active: number },
): Promise<{ switch: SwitchView }> {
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
  const restoredName = stripImprovementSuffix(bot.name);
  if (restoredName !== bot.name) {
    await env.DB.prepare("UPDATE bots SET name = ? WHERE id = ?").bind(restoredName, bot.id).run();
  }
  const rollbackRow = await env.DB.prepare(
    `INSERT INTO bot_strategy_switches
       (bot_id, from_bot_id, to_bot_id, from_strategy_id, to_strategy_id, improvement_id, source, rollback_of, note)
     VALUES (?, ?, ?, ?, ?, ?, 'rollback', ?, 'Возврат прежней стратегии') RETURNING id`,
  )
    .bind(
      bot.id,
      bot.id,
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

/**
 * Roll back an improvement: the improved bot is stopped and the original bot
 * is resumed on its original strategy. Open positions of the improved bot
 * keep their frozen exit_config and stay protected as orphans.
 */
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
  const previous = await env.DB.prepare("SELECT id, name, is_active FROM strategies WHERE id = ?")
    .bind(original.from_strategy_id)
    .first<{ id: number; name: string; is_active: number }>();
  if (!previous) throw new ImprovementError("Прежняя стратегия не найдена", 404);
  if (Number(previous.is_active) !== 1) {
    throw new ImprovementError("Прежняя стратегия в черновике — активируйте её перед возвратом", 409);
  }

  const activeBotId = original.to_bot_id ?? original.bot_id;
  const oldBotId = original.from_bot_id ?? original.bot_id;

  // Legacy rows switched the strategy on the same bot (no separate bots).
  if (activeBotId === oldBotId) {
    const bot = await env.DB.prepare("SELECT id, name, strategy_id FROM bots WHERE id = ?")
      .bind(activeBotId)
      .first<{ id: number; name: string; strategy_id: number | null }>();
    if (!bot) throw new ImprovementError("Бот не найден", 404);
    if (Number(bot.strategy_id) !== original.to_strategy_id) {
      throw new ImprovementError("Бот уже использует другую стратегию — возврат недоступен", 409);
    }
    return applyLegacySameBotRollback(env, original, bot, previous);
  }

  const activeBot = await env.DB.prepare("SELECT * FROM bots WHERE id = ?")
    .bind(activeBotId)
    .first<any>();
  if (!activeBot) throw new ImprovementError("Улучшенный бот не найден", 404);
  if (Number(activeBot.strategy_id) !== original.to_strategy_id) {
    throw new ImprovementError("Бот уже использует другую стратегию — возврат недоступен", 409);
  }
  const oldBot = await env.DB.prepare("SELECT * FROM bots WHERE id = ?")
    .bind(oldBotId)
    .first<any>();
  if (!oldBot) throw new ImprovementError("Прежний бот не найден", 404);
  if (Number(oldBot.strategy_id) !== original.from_strategy_id) {
    throw new ImprovementError("Прежний бот уже использует другую стратегию", 409);
  }

  // Freeze the improved clone into the active bot's open positions.
  await snapshotOpenPositions(env, activeBotId, original.to_strategy_id);

  const claimed = await env.DB.prepare(
    "UPDATE bot_strategy_switches SET reverted_at = CURRENT_TIMESTAMP WHERE id = ? AND reverted_at IS NULL",
  )
    .bind(original.id)
    .run();
  if (Number(claimed.meta?.changes ?? 0) === 0) {
    throw new ImprovementError("Переключение уже отменено", 409);
  }

  const activeStatus = String(activeBot.status || "stopped");
  const oldStatus = String(oldBot.status || "stopped");
  const resumeStatus = activeStatus === "running" ? "running" : oldStatus;
  let activeStopped = false;
  let newSwitchId = 0;
  try {
    const stopped = await env.DB.prepare(
      "UPDATE bots SET status = 'stopped', archived_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND strategy_id = ?",
    )
      .bind(activeBotId, original.to_strategy_id)
      .run();
    if (Number(stopped.meta?.changes ?? 0) === 0) {
      throw new ImprovementError("Стратегия улучшенного бота изменилась во время возврата — обновите страницу", 409);
    }
    activeStopped = true;
    const resumed = await env.DB.prepare(
      "UPDATE bots SET status = ?, archived_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND strategy_id = ?",
    )
      .bind(resumeStatus, oldBotId, original.from_strategy_id)
      .run();
    if (Number(resumed.meta?.changes ?? 0) === 0) {
      throw new ImprovementError("Прежний бот изменился во время возврата — обновите страницу", 409);
    }
    const rollbackRow = await env.DB.prepare(
      `INSERT INTO bot_strategy_switches
         (bot_id, from_bot_id, to_bot_id, from_strategy_id, to_strategy_id, improvement_id, source, rollback_of, note)
       VALUES (?, ?, ?, ?, ?, ?, 'rollback', ?, 'Возврат прежней стратегии: улучшенный бот остановлен, прежний бот возобновлён') RETURNING id`,
    )
      .bind(
        oldBotId,
        activeBotId,
        oldBotId,
        original.to_strategy_id,
        previous.id,
        original.improvement_id,
        original.id,
      )
      .first<{ id: number }>();
    newSwitchId = Number(rollbackRow?.id || 0);
    if (!newSwitchId) throw new Error("Не удалось записать возврат стратегии");
  } catch (cause) {
    if (activeStopped) {
      await env.DB.prepare(
        "UPDATE bots SET status = ?, archived_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      )
        .bind(activeStatus, activeBotId)
        .run()
        .catch(() => undefined);
      await env.DB.prepare(
        "UPDATE bots SET status = ?, archived_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      )
        .bind(oldStatus, oldBotId)
        .run()
        .catch(() => undefined);
    }
    await env.DB.prepare("UPDATE bot_strategy_switches SET reverted_at = NULL WHERE id = ?")
      .bind(original.id)
      .run()
      .catch(() => undefined);
    throw cause;
  }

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
    `Улучшенный бот «${activeBot.name}» #${activeBotId} остановлен; бот «${oldBot.name}» #${oldBotId} возвращён на прежнюю стратегию «${previous.name}» (отмена переключения #${original.id})`,
    oldBotId,
  );
  await logLearning(env, {
    bot_id: oldBotId,
    strategy_id: previous.id,
    improvement_id: original.improvement_id,
    switch_id: original.id,
    kind: "rolled_back",
    title: `Выполнен откат переключения #${original.id}`,
    summary: `Улучшенный бот #${activeBotId} «${activeBot.name}» остановлен; бот #${oldBotId} «${oldBot.name}» возвращён на стратегию «${previous.name}» #${previous.id}`,
    details: { rollback_switch_id: newSwitchId, from_strategy_id: original.to_strategy_id, to_strategy_id: previous.id },
  });

  const fresh = await getSwitch(env, newSwitchId);
  if (!fresh) throw new ImprovementError("Не удалось прочитать результат возврата", 500);
  return { switch: fresh };
}
