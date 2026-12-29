import { parseJsonObject, routerAiChatDetailed, selfImproveChat, selfImproveInfo, selfImproveModel } from "./ai";
import { glmCostRub } from "./glmBudget";
import { glmReviewExamples, glmReviewStats } from "./glmReview";
import { shadowTradeExamples, shadowTradeStats } from "./shadow";
import { executionStats } from "./executionStats";
import { logEvent } from "./db";
import { buildReviewContext, loadClosedTrade } from "./review";
import { isAdaptiveEngine } from "./profiles";
import {
  closedTradeSlices,
  compactSlices,
  MIN_LESSON_TRADE_REFS,
  MIN_SLICE_TRADES,
  MIN_STRATEGY_CHANGE_TRADES,
  type MarketSlices,
} from "./learning";
import { DEFAULT_CONFIG, mergeConfig, type Env, type StrategyConfig } from "./types";

/**
 * Strategy memory.
 *
 *  - Lessons: short rules the AI distilled from the bot's last losing trades.
 *    Active lessons are injected into the entry AI filter (`aiConfirmSignal`),
 *    so the bot stops repeating the same mistake. Nothing becomes active
 *    without the user's click.
 *  - Suggestions: concrete parameter changes ("stop 2 % → 3.5 %") that the user
 *    applies or rejects. Only whitelisted numeric parameters can be touched.
 *  - Versions: every save of a strategy is snapshotted, so any change can be
 *    rolled back in one click.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type LessonStatus = "proposed" | "active" | "disabled";
export type LessonSource = "ai_review" | "manual";

export interface LessonRow {
  id: number;
  strategy_id: number | null;
  bot_id: number | null;
  text: string;
  source: LessonSource;
  status: LessonStatus;
  evidence: { trade_ids: number[]; note?: string } | null;
  analysis_id: number | null;
  activated_at: string | null;
  impact_note: string | null;
  created_at: string;
  updated_at: string;
}

export interface SuggestionChange {
  path: string;
  label: string;
  /** Numbers/booleans as 0/1; enum/concept fields as strings from options. */
  from: number | string;
  to: number | string;
  reason: string;
  trade_ids: number[];
  /** Set by the optimizer for on/off parameters (from/to are 0/1). */
  boolean?: boolean;
}

export interface SuggestionRow {
  id: number;
  strategy_id: number | null;
  bot_id: number | null;
  analysis_id: number | null;
  changes: SuggestionChange[];
  status: "proposed" | "applied" | "rejected" | "superseded";
  created_at: string;
  resolved_at: string | null;
}

export type VersionSource = "create" | "manual" | "ai_suggestion" | "optimizer" | "rollback" | "reset" | "clone";

export interface VersionRow {
  id: number;
  strategy_id: number;
  name: string | null;
  source: VersionSource;
  note: string | null;
  created_at: string;
  changes: Array<{ path: string; label: string; from: unknown; to: unknown }>;
}

export interface BotAnalysis {
  id: number;
  bot_id: number;
  strategy_id: number | null;
  summary: string | null;
  verdict: string | null;
  stats: BotStats | null;
  trades_analyzed: number[];
  patterns: Array<{ pattern: string; trade_ids: number[]; severity: string }>;
  model: string | null;
  provider?: string | null;
  prompt_tokens?: number;
  completion_tokens?: number;
  cost_rub?: number;
  forced?: number;
  created_at: string;
}

export interface BotStats {
  closed: number;
  wins: number;
  losses: number;
  win_rate_pct: number | null;
  net_total: number;
  avg_win: number | null;
  avg_loss: number | null;
  avg_duration_min: number | null;
  exit_reasons: Record<string, number>;
  symbols: Record<string, { trades: number; net: number }>;
  profit_factor?: number | null;
  fees_total?: number | null;
}

// ---------------------------------------------------------------------------
// Tunable parameters: the ONLY things a suggestion may change.
// ---------------------------------------------------------------------------

export type TunableValue = number | string;

interface TunableSpec {
  label: string;
  min?: number;
  max?: number;
  integer?: boolean;
  /** On/off switch, carried as 0/1 in suggestions and stored as a boolean. */
  boolean?: boolean;
  /** String enum: value must be one of these options. */
  options?: readonly string[];
}

/**
 * Everything the engine reads is exposed to the GLM review (Level 1):
 * classic indicators, AdaptiveTrend, exit modules (doubleExit, breakoutExit),
 * marketFilter, execution.entryOrder, portfolio/risk limits and concept
 * switches (kind/style). Hard prohibitions live in validateAutoChanges:
 * no leverage/shorts/averaging/martingale, no stop widening without post-exit
 * facts, initialStopMult <= 0.75, no risk-limit loosening.
 */
export const TUNABLE: Record<string, TunableSpec> = {
  // Concept switches (automatic improvements always apply them on a clone).
  kind: { label: "Движок (kind)", options: ["classic", "adaptive", "profile", "style"] },
  style: { label: "Стиль (style)", options: ["trend", "momentum", "flat", "avoid"] },

  // Classic indicators, modules and thresholds.
  "indicators.ema.enabled": { label: "EMA: модуль вкл", min: 0, max: 1, boolean: true },
  "indicators.ema.fast": { label: "Быстрая EMA", min: 3, max: 50, integer: true },
  "indicators.ema.slow": { label: "Медленная EMA", min: 10, max: 200, integer: true },
  "indicators.rsi.enabled": { label: "RSI: модуль вкл", min: 0, max: 1, boolean: true },
  "indicators.rsi.period": { label: "Период RSI", min: 5, max: 30, integer: true },
  "indicators.rsi.buyMin": { label: "RSI: нижняя граница входа", min: 20, max: 60 },
  "indicators.rsi.buyMax": { label: "RSI: верхняя граница входа", min: 50, max: 90 },
  "indicators.rsi.exitAbove": { label: "RSI: выход выше", min: 60, max: 95 },
  "indicators.macd.enabled": { label: "MACD: модуль вкл", min: 0, max: 1, boolean: true },
  "indicators.macd.fast": { label: "MACD быстрый", min: 3, max: 30, integer: true },
  "indicators.macd.slow": { label: "MACD медленный", min: 10, max: 60, integer: true },
  "indicators.macd.signal": { label: "MACD сигнальный", min: 3, max: 20, integer: true },
  "indicators.bb.enabled": { label: "Боллинджер: модуль вкл", min: 0, max: 1, boolean: true },
  "indicators.bb.period": { label: "Период Боллинджера", min: 10, max: 50, integer: true },
  "indicators.bb.stdDev": { label: "Боллинджер σ", min: 1, max: 3.5 },
  "indicators.volume.enabled": { label: "Объём: модуль вкл", min: 0, max: 1, boolean: true },
  "indicators.volume.minRatio": { label: "Объём × среднего", min: 1, max: 5 },
  "indicators.volume.spikeThreshold": { label: "Порог всплеска объёма", min: 1.5, max: 10 },
  "indicators.volume.spike": { label: "Volume Spike вкл", min: 0, max: 1, boolean: true },
  "indicators.trend.enabled": { label: "Multi-TF тренд: модуль вкл", min: 0, max: 1, boolean: true },
  "indicators.trend.threshold": { label: "Порог тренда", min: 0.005, max: 0.1 },
  "indicators.atr.enabled": { label: "ATR: модуль вкл", min: 0, max: 1, boolean: true },
  "indicators.atr.period": { label: "Период ATR", min: 5, max: 30, integer: true },
  "indicators.atr.slMult": { label: "Стоп = ATR ×", min: 0.5, max: 5 },
  "indicators.atr.tpMult": { label: "Тейк = ATR ×", min: 0.5, max: 8 },
  "indicators.atr.breakoutThreshold": { label: "Порог пробоя ATR", min: 0.5, max: 6 },
  "indicators.atr.breakout": { label: "Volatility Breakout вкл", min: 0, max: 1, boolean: true },

  // Entry/exit of the classic engine.
  "entry.requireAll": { label: "Требовать все условия", min: 0, max: 1, boolean: true },
  "entry.minScore": { label: "Мин. совпадение условий", min: 0, max: 1 },
  "entry.maxChasePct": { label: "Погоня: макс. уход от базы, % (0 = выкл)", min: 0, max: 20 },
  "exit.emaCrossDown": { label: "Выход по кроссу EMA вниз", min: 0, max: 1, boolean: true },
  "exit.takeProfitPct": { label: "Тейк-профит, %", min: 0, max: 30 },
  "exit.stopLossPct": { label: "Стоп-лосс, %", min: 0, max: 15 },

  // Double exit + adaptive target.
  "exit.doubleExit.enabled": { label: "Двойной выход вкл", min: 0, max: 1, boolean: true },
  "exit.doubleExit.partialExitRatio": { label: "Доля частичного выхода", min: 0.05, max: 0.95 },
  "exit.doubleExit.trailingStop": { label: "Трейлинг после части, ATR ×", min: 0.5, max: 6 },
  "exit.doubleExit.partialTakeAtrMult": { label: "Частичный тейк, ATR ×", min: 0.5, max: 4 },
  "exit.doubleExit.adaptiveTarget.enabled": { label: "Адаптивный тейк вкл", min: 0, max: 1, boolean: true },
  "exit.doubleExit.adaptiveTarget.baseRewardRisk": { label: "Адаптивный тейк: R:R", min: 0.5, max: 5 },
  "exit.doubleExit.adaptiveTarget.atrMultiplier": { label: "Адаптивный тейк: ATR ×", min: 0.5, max: 6 },
  "exit.doubleExit.adaptiveTarget.trendInfluence": { label: "Адаптивный тейк: влияние тренда", min: 0, max: 1 },
  "exit.doubleExit.adaptiveTarget.volatilityInfluence": { label: "Адаптивный тейк: влияние волатильности", min: 0, max: 1 },
  "exit.doubleExit.adaptiveTarget.maxTPvsCurrent": { label: "Адаптивный тейк: макс. над ценой", min: 0.05, max: 1 },

  // Breakout exit module (level_exit.ts).
  "exit.breakoutExit.enabled": { label: "Выход по пробою уровня вкл", min: 0, max: 1, boolean: true },
  "exit.breakoutExit.lookbackBars": { label: "Пробой: окно поддержки, 1h баров", min: 24, max: 1000, integer: true },
  "exit.breakoutExit.confirmBars": { label: "Пробой: подтверждающих баров", min: 1, max: 10, integer: true },
  "exit.breakoutExit.resetPct": { label: "Пробой: сброс выше уровня, %", min: 0.05, max: 5 },
  "exit.breakoutExit.emergencyPct": { label: "Пробой: аварийный стоп, %", min: 0, max: 30 },

  // AdaptiveTrend (arXiv 2602.11708).
  "indicators.adaptive.lookback": { label: "Момент: окно, 4h баров", min: 6, max: 60, integer: true },
  "indicators.adaptive.entryThreshold": { label: "Момент: порог входа, %", min: -5, max: 15 },
  "indicators.adaptive.atrMult": { label: "Трейлинг: ATR ×", min: 1.5, max: 5 },
  "indicators.adaptive.atrPeriod": { label: "ATR 4h: период", min: 5, max: 30, integer: true },
  "indicators.adaptive.initialStopMult": { label: "Жёсткий стоп: ATR × (0 = выкл)", min: 0, max: 6 },
  "indicators.adaptive.rsDays": { label: "Отн. сила: окно, дней (0 = выкл)", min: 0, max: 90, integer: true },
  "indicators.adaptive.rsMin": { label: "Отн. сила: мин. × к BTC", min: 0.7, max: 1.5 },
  "indicators.adaptive.regimeDays": { label: "Режим BTC: окно, дней (0 = выкл)", min: 0, max: 120, integer: true },
  "indicators.adaptive.regimeBullPct": { label: "Режим BTC: бык от, %", min: 5, max: 40 },
  "indicators.adaptive.regimeBearPct": { label: "Режим BTC: медведь от, %", min: 5, max: 40 },
  "indicators.adaptive.bearSizeFactor": { label: "Размер в медвежьем режиме ×", min: 0, max: 1 },
  "indicators.adaptive.coinMomentumDays": { label: "Момент монеты: окно, дней (0 = выкл)", min: 0, max: 30, integer: true },
  "indicators.adaptive.momentumExit": { label: "Выход по моменту ниже, % (0 = выкл)", min: -20, max: 5 },
  "indicators.adaptive.cooldownStopBars": { label: "Пауза после стопа, 4h баров", min: 0, max: 24, integer: true },
  "indicators.adaptive.entryEma": { label: "1h EMA-фильтр входа", options: ["off", "up"] },
  "indicators.adaptive.btcGate": { label: "BTC-гейт вкл", min: 0, max: 1, boolean: true },
  "indicators.adaptive.fixedTarget": { label: "Фиксированный тейк вкл", min: 0, max: 1, boolean: true },
  "indicators.adaptive.partialTrailMult": { label: "Трейлинг остатка после части, ATR ×", min: 1, max: 5 },

  // Risk, costs and portfolio limits.
  "risk.riskPerTradePct": { label: "Риск на сделку, %", min: 0.1, max: 5 },
  "risk.maxPositionQuotePct": { label: "Макс. размер позиции, %", min: 1, max: 100 },
  "risk.maxOpenTrades": { label: "Макс. открытых позиций на бота", min: 1, max: 20, integer: true },
  "risk.minConfidence": { label: "Мин. уверенность сигнала", min: 0.3, max: 0.9 },
  "risk.dailyLossLimitPct": { label: "Дневной лимит убытка, %", min: 1, max: 30 },
  "risk.minPositionQuote": { label: "Мин. размер позиции, quote", min: 5, max: 1000 },
  "risk.minPositionSharePct": { label: "Мин. доля от макс. позиции, %", min: 0, max: 100 },
  "risk.minEdgeFeeMult": { label: "Мин. цель = комиссии ×", min: 1, max: 20 },
  "risk.dynamicRisk": { label: "Динамический риск вкл", min: 0, max: 1, boolean: true },
  "risk.maxRiskMultiplier": { label: "Потолок множителя риска", min: 1, max: 2 },
  "risk.maxTotalRiskPct": { label: "Портфельный лимит риска, % (0 = выкл)", min: 0, max: 20 },
  "risk.maxTotalExposurePct": { label: "Портфельный лимит экспозиции, % (0 = выкл)", min: 0, max: 100 },
  "risk.maxPositionsPerCoin": { label: "Макс. позиций на монету (все боты)", min: 1, max: 3, integer: true },
  "risk.maxCorrelatedPositions": { label: "Макс. позиций в коррелированной группе (все боты)", min: 1, max: 6, integer: true },
  "ai.minConfidence": { label: "Мин. уверенность ИИ", min: 0.3, max: 0.9 },

  // Market-level entry filter.
  "marketFilter.enabled": { label: "Фильтр рынка вкл", min: 0, max: 1, boolean: true },
  "marketFilter.btcRegimeMode": { label: "Фильтр BTC-режима", options: ["off", "size", "block"] },
  "marketFilter.btcDailyDropPct": { label: "BTC слабый: падение 30д, %", min: 1, max: 50 },
  "marketFilter.btcDrawdownPct": { label: "BTC слабый: просадка от пика, %", min: 1, max: 50 },
  "marketFilter.btcWeakSizeFactor": { label: "BTC слабый: размер ×", min: 0.1, max: 1 },
  "marketFilter.minTurnoverQuote": { label: "Мин. оборот 24ч, USDT", min: 0, max: 100000000 },
  "marketFilter.minAtrPct": { label: "ATR 4h: минимум, %", min: 0, max: 20 },
  "marketFilter.maxAtrPct": { label: "ATR 4h: максимум, %", min: 0, max: 30 },
  "marketFilter.minCoinReturn30dPct": { label: "Мин. доходность монеты 30д, %", min: -50, max: 20 },

  // Execution.
  "execution.entryOrder": { label: "Тип входа (лимит/маркет)", options: ["limit", "market"] },
  "execution.takeProfitOrder": { label: "Тип тейк-выхода (лимит/маркет)", options: ["limit", "market"] },
};

/** Numeric/boolean tunables only — used by the numeric optimizer UI. */
export function tunableList(config: StrategyConfig): Array<{ path: string; label: string; value: number; min: number; max: number }> {
  return Object.entries(TUNABLE)
    .filter(([, spec]) => !spec.options)
    .map(([path, spec]) => ({
      path,
      label: spec.label,
      value: Number(getPath(config, path)),
      min: spec.min ?? 0,
      max: spec.max ?? 1,
    }));
}

export interface TunableEntry {
  path: string;
  label: string;
  value: number | string;
  min?: number;
  max?: number;
  boolean?: boolean;
  options?: readonly string[];
}

/** Full tunable list for the GLM review, including enum/concept switches. */
export function tunableListAll(config: StrategyConfig): TunableEntry[] {
  return Object.entries(TUNABLE).map(([path, spec]) => {
    const raw = getPath(config, path);
    if (spec.options) {
      return {
        path,
        label: spec.label,
        value: typeof raw === "string" ? raw : "",
        options: spec.options,
      };
    }
    return {
      path,
      label: spec.label,
      value: Number(raw),
      min: spec.min ?? 0,
      max: spec.max ?? 1,
      boolean: spec.boolean,
    };
  });
}

function getPath(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((acc, key) => {
    if (acc && typeof acc === "object") return (acc as Record<string, unknown>)[key];
    return undefined;
  }, obj);
}

function setPath<T>(obj: T, path: string, value: unknown): T {
  const keys = path.split(".");
  const clone: any = structuredClone(obj);
  let cursor = clone;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (typeof cursor[keys[i]] !== "object" || cursor[keys[i]] === null) cursor[keys[i]] = {};
    cursor = cursor[keys[i]];
  }
  cursor[keys[keys.length - 1]] = value;
  return clone;
}

/** Flatten a config to path → primitive (arrays and objects are skipped). */
export function flattenConfig(obj: unknown, prefix = "", out: Record<string, unknown> = {}): Record<string, unknown> {
  if (!obj || typeof obj !== "object") return out;
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object") {
      if (!Array.isArray(value)) flattenConfig(value, path, out);
      continue;
    }
    out[path] = value;
  }
  return out;
}

export function labelFor(path: string): string {
  return TUNABLE[path]?.label ?? path;
}

export function diffConfigs(before: unknown, after: unknown): VersionRow["changes"] {
  const a = flattenConfig(before);
  const b = flattenConfig(after);
  const changes: VersionRow["changes"] = [];
  for (const path of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[path] === b[path]) continue;
    changes.push({ path, label: labelFor(path), from: a[path], to: b[path] });
  }
  return changes.sort((x, y) => x.path.localeCompare(y.path));
}

function normalizeTunable(spec: TunableSpec, value: unknown): number | string | null {
  if (spec.options) {
    const text = String(value ?? "").trim();
    return spec.options.includes(text) ? text : null;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const min = spec.min ?? 0;
  const max = spec.max ?? 1;
  const clamped = Math.min(max, Math.max(min, n));
  if (spec.boolean) return clamped >= 0.5 ? 1 : 0;
  return spec.integer ? Math.round(clamped) : Math.round(clamped * 1000) / 1000;
}

/** The stored value for a tunable: booleans → true/false, enums → string, numbers → number. */
export function tunableValue(path: string, value: number | string): number | boolean | string {
  const spec = TUNABLE[path];
  if (spec?.options) return String(value);
  return spec?.boolean ? Number(value) >= 0.5 : Number(value);
}

/** Full review tunable list: every field/module/switch the engine reads. */
function reviewTunables(config: StrategyConfig) {
  return tunableListAll(config);
}

// ---------------------------------------------------------------------------
// Lessons
// ---------------------------------------------------------------------------

function parseJson<T>(text: unknown, fallback: T): T {
  if (typeof text !== "string" || !text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function rowToLesson(row: any): LessonRow {
  return {
    id: row.id,
    strategy_id: row.strategy_id ?? null,
    bot_id: row.bot_id ?? null,
    text: row.text,
    source: row.source === "manual" ? "manual" : "ai_review",
    status: ["proposed", "active", "disabled"].includes(row.status) ? row.status : "proposed",
    evidence: parseJson(row.evidence, null as LessonRow["evidence"]),
    analysis_id: row.analysis_id ?? null,
    activated_at: row.activated_at ?? null,
    impact_note: row.impact_note ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export interface LessonOwner {
  strategyId: number | null;
  botId: number | null;
}

function ownerClause(owner: LessonOwner): { sql: string; binds: unknown[] } {
  if (owner.strategyId !== null) return { sql: "strategy_id = ?", binds: [owner.strategyId] };
  if (owner.botId !== null) return { sql: "strategy_id IS NULL AND bot_id = ?", binds: [owner.botId] };
  throw new Error("Урок должен быть привязан к стратегии или боту");
}

export async function listLessons(env: Env, owner: LessonOwner): Promise<LessonRow[]> {
  const clause = ownerClause(owner);
  const { results } = await env.DB.prepare(
    `SELECT * FROM strategy_lessons WHERE ${clause.sql} ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'proposed' THEN 1 ELSE 2 END, id DESC`,
  )
    .bind(...clause.binds)
    .all<any>();
  return results.map(rowToLesson);
}

export interface ActiveLesson {
  id: number;
  text: string;
}

/**
 * Active lessons with their ids, so a rejected signal can point at the exact
 * lesson that blocked it (signals.lesson_id) and the impact is measurable.
 */
export async function activeLessons(env: Env, owner: LessonOwner, limit = 12): Promise<ActiveLesson[]> {
  const rows = await env.DB.prepare(
    `SELECT id, text FROM strategy_lessons
     WHERE status = 'active' AND ((? IS NOT NULL AND strategy_id = ?) OR (? IS NOT NULL AND strategy_id IS NULL AND bot_id = ?))
     ORDER BY id DESC LIMIT ?`,
  )
    .bind(owner.strategyId, owner.strategyId, owner.botId, owner.botId, limit)
    .all<{ id: number; text: string }>();
  return rows.results.map((r) => ({ id: Number(r.id), text: r.text }));
}

/** Active lesson texts for the entry AI filter (strategy first, then the bot's own). */
export async function activeLessonTexts(env: Env, owner: LessonOwner, limit = 12): Promise<string[]> {
  const rows = await activeLessons(env, owner, limit);
  return rows.map((r) => r.text);
}

export async function addLesson(
  env: Env,
  owner: LessonOwner,
  text: string,
  options: { source?: LessonSource; status?: LessonStatus; evidence?: LessonRow["evidence"]; analysisId?: number | null } = {},
): Promise<LessonRow> {
  const clean = text.trim().replace(/\s+/g, " ").slice(0, 240);
  if (clean.length < 8) throw new Error("Урок слишком короткий");
  const status = options.status ?? "active";
  const row = await env.DB.prepare(
    `INSERT INTO strategy_lessons (strategy_id, bot_id, text, source, status, evidence, analysis_id, activated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ${status === "active" ? "CURRENT_TIMESTAMP" : "NULL"}) RETURNING *`,
  )
    .bind(
      owner.strategyId,
      owner.strategyId !== null ? null : owner.botId,
      clean,
      options.source ?? "manual",
      status,
      options.evidence ? JSON.stringify(options.evidence) : null,
      options.analysisId ?? null,
    )
    .first<any>();
  return rowToLesson(row);
}

export async function updateLesson(
  env: Env,
  id: number,
  patch: { status?: LessonStatus; text?: string },
): Promise<LessonRow | null> {
  const current = await env.DB.prepare("SELECT * FROM strategy_lessons WHERE id = ?").bind(id).first<any>();
  if (!current) return null;
  const status = patch.status && ["proposed", "active", "disabled"].includes(patch.status) ? patch.status : current.status;
  const text = patch.text !== undefined ? patch.text.trim().replace(/\s+/g, " ").slice(0, 240) : current.text;
  const row = await env.DB.prepare(
    `UPDATE strategy_lessons
        SET status = ?, text = ?, updated_at = CURRENT_TIMESTAMP,
            activated_at = CASE WHEN ? = 'active' THEN COALESCE(activated_at, CURRENT_TIMESTAMP) ELSE activated_at END
      WHERE id = ? RETURNING *`,
  )
    .bind(status, text, status, id)
    .first<any>();
  return row ? rowToLesson(row) : null;
}

export async function deleteLesson(env: Env, id: number): Promise<boolean> {
  const result = await env.DB.prepare("DELETE FROM strategy_lessons WHERE id = ?").bind(id).run();
  return (result.meta?.changes ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------

function rowToSuggestion(row: any): SuggestionRow {
  return {
    id: row.id,
    strategy_id: row.strategy_id ?? null,
    bot_id: row.bot_id ?? null,
    analysis_id: row.analysis_id ?? null,
    changes: parseJson<SuggestionChange[]>(row.changes, []),
    status: row.status,
    created_at: row.created_at,
    resolved_at: row.resolved_at ?? null,
  };
}

export async function listSuggestions(env: Env, owner: LessonOwner, limit = 10): Promise<SuggestionRow[]> {
  const clause = ownerClause(owner);
  const { results } = await env.DB.prepare(
    `SELECT * FROM strategy_suggestions WHERE ${clause.sql} ORDER BY id DESC LIMIT ?`,
  )
    .bind(...clause.binds, limit)
    .all<any>();
  return results.map(rowToSuggestion);
}

/** Validate raw model output against the whitelist and the current config. */
export function validateChanges(config: StrategyConfig, raw: unknown): SuggestionChange[] {
  if (!Array.isArray(raw)) return [];
  const out: SuggestionChange[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const path = String((item as any).path || "").trim();
    const spec = TUNABLE[path];
    if (!spec || seen.has(path)) continue;
    const rawCurrent = getPath(config, path);
    let current: number | string;
    if (spec.options) {
      current = typeof rawCurrent === "string" ? rawCurrent : "";
    } else {
      const num = Number(rawCurrent);
      if (!Number.isFinite(num)) continue;
      current = num;
    }
    const to = normalizeTunable(spec, (item as any).to);
    if (to === null) continue;
    if (typeof current === "string" || typeof to === "string") {
      if (String(to) === String(current)) continue;
    } else if (Math.abs(Number(to) - Number(current)) < 1e-9) {
      continue;
    }
    seen.add(path);
    out.push({
      path,
      label: spec.label,
      from: current,
      to,
      reason: String((item as any).reason || "").trim().slice(0, 300),
      trade_ids: Array.isArray((item as any).trade_ids)
        ? (item as any).trade_ids.map(Number).filter((n: number) => Number.isInteger(n)).slice(0, 10)
        : [],
    });
  }
  return out.slice(0, 6);
}

/**
 * Apply manually edited tunable values from an incoming params object.
 * Non-whitelisted fields and out-of-range numbers are ignored/clamped, so a
 * hand edit from the UI can never touch symbols, execution mode or logic flags
 * outside TUNABLE.
 */
export function applyTunableValues(config: StrategyConfig, incoming: unknown): StrategyConfig {
  if (!incoming || typeof incoming !== "object") return config;
  let next = config;
  for (const [path, spec] of Object.entries(TUNABLE)) {
    const raw = getPath(incoming, path);
    if (raw === undefined) continue;
    const value = normalizeTunable(spec, raw);
    if (value === null) continue;
    next = setPath(next, path, tunableValue(path, value));
  }
  return next;
}

export function applyChanges(config: StrategyConfig, changes: SuggestionChange[]): StrategyConfig {
  let next = config;
  for (const change of changes) {
    const spec = TUNABLE[change.path];
    if (!spec) continue;
    const to = normalizeTunable(spec, change.to);
    if (to === null) continue;
    next = setPath(next, change.path, tunableValue(change.path, to));
  }
  return next;
}

export async function createSuggestion(
  env: Env,
  owner: LessonOwner,
  changes: SuggestionChange[],
  analysisId: number | null,
): Promise<SuggestionRow | null> {
  if (!changes.length) return null;
  const clause = ownerClause(owner);
  // Only one open proposal per strategy/bot: older ones are superseded.
  await env.DB.prepare(
    `UPDATE strategy_suggestions SET status = 'superseded', resolved_at = CURRENT_TIMESTAMP WHERE ${clause.sql} AND status = 'proposed'`,
  )
    .bind(...clause.binds)
    .run();
  const row = await env.DB.prepare(
    `INSERT INTO strategy_suggestions (strategy_id, bot_id, analysis_id, changes, status) VALUES (?, ?, ?, ?, 'proposed') RETURNING *`,
  )
    .bind(owner.strategyId, owner.strategyId !== null ? null : owner.botId, analysisId, JSON.stringify(changes))
    .first<any>();
  return row ? rowToSuggestion(row) : null;
}

export async function setSuggestionStatus(env: Env, id: number, status: "rejected" | "superseded"): Promise<SuggestionRow | null> {
  const row = await env.DB.prepare(
    "UPDATE strategy_suggestions SET status = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'proposed' RETURNING *",
  )
    .bind(status, id)
    .first<any>();
  return row ? rowToSuggestion(row) : null;
}

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

function rowToVersion(row: any, previousParams: unknown): VersionRow {
  const params = parseJson<StrategyConfig>(row.params, DEFAULT_CONFIG);
  return {
    id: row.id,
    strategy_id: row.strategy_id,
    name: row.name ?? null,
    source: row.source,
    note: row.note ?? null,
    created_at: row.created_at,
    changes: previousParams === undefined ? [] : diffConfigs(previousParams, params),
  };
}

/** Snapshot the current params of a strategy as a new version row. */
export async function recordVersion(
  env: Env,
  strategyId: number,
  params: StrategyConfig,
  source: VersionSource,
  note?: string | null,
  name?: string | null,
): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO strategy_versions (strategy_id, params, name, source, note) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(strategyId, JSON.stringify(params), name ?? null, source, note ? note.slice(0, 300) : null)
    .run();
}

/** Make sure the history has a starting point (strategies created before v4 have none). */
export async function ensureBaselineVersion(env: Env, strategyId: number, params: StrategyConfig, name?: string | null): Promise<void> {
  const existing = await env.DB.prepare("SELECT id FROM strategy_versions WHERE strategy_id = ? LIMIT 1")
    .bind(strategyId)
    .first<{ id: number }>();
  if (existing) return;
  await recordVersion(env, strategyId, params, "create", "Исходное состояние (сохранено автоматически)", name);
}

export async function listVersions(env: Env, strategyId: number): Promise<VersionRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT id, strategy_id, params, name, source, note, created_at FROM strategy_versions WHERE strategy_id = ? ORDER BY id DESC LIMIT 50",
  )
    .bind(strategyId)
    .all<any>();
  // Rows come newest-first; the "previous" state of row i is row i+1.
  return results.map((row, index) => {
    const older = results[index + 1];
    return rowToVersion(row, older ? parseJson<StrategyConfig>(older.params, DEFAULT_CONFIG) : undefined);
  });
}

export async function getVersionParams(env: Env, strategyId: number, versionId: number): Promise<StrategyConfig | null> {
  const row = await env.DB.prepare("SELECT params FROM strategy_versions WHERE id = ? AND strategy_id = ?")
    .bind(versionId, strategyId)
    .first<{ params: string }>();
  return row ? parseJson<StrategyConfig>(row.params, DEFAULT_CONFIG) : null;
}

export function describeChanges(changes: Array<{ label: string; from: unknown; to: unknown }>, max = 4): string {
  if (!changes.length) return "без изменений параметров";
  const parts = changes.slice(0, max).map((c) => `${c.label}: ${fmt(c.from)} → ${fmt(c.to)}`);
  const tail = changes.length > max ? ` (+${changes.length - max})` : "";
  return parts.join("; ") + tail;
}

function fmt(value: unknown): string {
  if (typeof value === "boolean") return value ? "да" : "нет";
  if (value === null || value === undefined) return "—";
  return String(value);
}

// ---------------------------------------------------------------------------
// Bot analysis: last N losing trades → patterns, lessons, suggestions
// ---------------------------------------------------------------------------

interface LosingTrade {
  id: number;
  symbol: string;
  net: number;
  closed_at: string;
}

export async function botStats(
  env: Env,
  botId: number,
  since?: string | null,
): Promise<{ stats: BotStats; losers: LosingTrade[] }> {
  const sinceClause = since ? "AND COALESCE(s.closed_at, s.created_at) > ?" : "";
  const binds = since ? [botId, since] : [botId];
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.symbol, s.reason, s.created_at, s.closed_at, s.amount, s.price,
            COALESCE(s.net_pnl, s.pnl, 0) AS net, COALESCE(s.fee, 0) AS fee,
            eb.created_at AS opened_at
     FROM trades s
     LEFT JOIN trades eb ON eb.id = s.entry_trade_id
     WHERE s.side = 'sell' AND COALESCE(eb.bot_id, s.bot_id) = ? ${sinceClause}
     ORDER BY s.id DESC LIMIT 300`,
  )
    .bind(...binds)
    .all<any>();
  const stats: BotStats = {
    closed: results.length,
    wins: 0,
    losses: 0,
    win_rate_pct: null,
    net_total: 0,
    avg_win: null,
    avg_loss: null,
    avg_duration_min: null,
    exit_reasons: {},
    symbols: {},
  };
  const losers: LosingTrade[] = [];
  let winSum = 0;
  let lossSum = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let feesTotal = 0;
  let durationSum = 0;
  let durationCount = 0;
  for (const row of results) {
    const net = Number(row.net) || 0;
    stats.net_total += net;
    feesTotal += Number(row.fee) || 0;
    if (net >= 0) {
      stats.wins += 1;
      winSum += net;
      grossWin += net;
    } else {
      stats.losses += 1;
      lossSum += net;
      grossLoss += Math.abs(net);
      losers.push({ id: row.id, symbol: row.symbol, net, closed_at: row.closed_at || row.created_at });
    }
    const reasonKey = String(row.reason || "—").replace(/\s*[-\d.,]+\s*$/, "").trim().slice(0, 40) || "—";
    stats.exit_reasons[reasonKey] = (stats.exit_reasons[reasonKey] || 0) + 1;
    const sym = (stats.symbols[row.symbol] ||= { trades: 0, net: 0 });
    sym.trades += 1;
    sym.net += net;
    const opened = row.opened_at ? Date.parse(String(row.opened_at).replace(" ", "T") + "Z") : NaN;
    const closed = Date.parse(String(row.closed_at || row.created_at).replace(" ", "T") + "Z");
    if (Number.isFinite(opened) && Number.isFinite(closed) && closed >= opened) {
      durationSum += (closed - opened) / 60000;
      durationCount += 1;
    }
  }
  stats.net_total = Math.round(stats.net_total * 10000) / 10000;
  stats.win_rate_pct = stats.closed ? Math.round((stats.wins / stats.closed) * 100) : null;
  stats.avg_win = stats.wins ? Math.round((winSum / stats.wins) * 10000) / 10000 : null;
  stats.avg_loss = stats.losses ? Math.round((lossSum / stats.losses) * 10000) / 10000 : null;
  stats.avg_duration_min = durationCount ? Math.round(durationSum / durationCount) : null;
  stats.profit_factor =
    stats.closed > 0
      ? grossLoss > 0
        ? Math.round((grossWin / grossLoss) * 100) / 100
        : grossWin > 0
          ? 99
          : 0
      : null;
  stats.fees_total = Math.round(feesTotal * 10000) / 10000;
  for (const sym of Object.values(stats.symbols)) sym.net = Math.round(sym.net * 10000) / 10000;
  return { stats, losers };
}

const BOT_REVIEW_SYSTEM =
  "Ты — наставник по спотовой алготрейдинговой стратегии (только спот: без плеча, маржи, фьючерсов и шортов). " +
  "Тебе дают описание логики движка (engine), статистику бота (stats: WinRate, Profit Factor, комиссии), " +
  "второй вердикт GLM по пропущенным сигналам (glm_signal_reviews: одобрил/отклонил и фактическое движение цены, включая упущенную прибыль), " +
  "виртуальные теневые сделки по отклонённым сигналам с их PnL (shadow_trades), " +
  "агрегированные срезы закрытых сделок (market_slices: время выхода МСК, время удержания, причина выхода, символ, режим BTC, тренд 4h) " +
  "и последние УБЫТОЧНЫЕ сделки с контекстом: вход, выход, стоп/тейк, индикаторы на входе, MFE/MAE, post_exit, причина выхода, сигнал и вердикт ИИ при входе. " +
  "Задача: найти ПОВТОРЯЮЩИЕСЯ ошибки и превратить их в (1) уроки — короткие правила, которые ИИ-фильтр будет проверять перед каждым входом, " +
  "и (2) предложения по изменению числовых параметров стратегии. " +
  "Опирайся только на переданные числа; не выдумывай. Если повторяющейся ошибки нет — так и скажи, верни пустые списки. " +
  `ПОРОГИ ВЫБОРКИ (жёстко, защита от подгонки под шум): повторяющаяся ошибка должна подтверждаться минимум ${MIN_LESSON_TRADE_REFS} разобранными сделками; ` +
  `вывод по срезу из market_slices допустим только если у среза n >= ${MIN_SLICE_TRADES} и ok=true — срезы с ok=false игнорируй полностью; ` +
  `менять числовые параметры всей стратегии можно только при stats.closed >= ${MIN_STRATEGY_CHANGE_TRADES} и подтверждении минимум ${MIN_LESSON_TRADE_REFS} сделками. ` +
  "ПРОВЕРКА ФАКТАМИ (обязательно): не называй стоп «слишком тесным» и не предлагай увеличивать стоп/initialStopMult/stopLossPct, " +
  "если в post_exit_returned_to_entry у большинства убыточных сделок false или post_exit_max_pct ниже 0: после выхода цена " +
  "не вернулась к входу и более широкий стоп только увеличил бы убыток. Если post_exit_bars=0 (данных после выхода нет) — " +
  `не делай выводов о тесноте стопа вообще; расширение стопа допустимо только при минимум ${MIN_SLICE_TRADES} сделках с post_exit-фактами и большинстве возвратов к входу. ` +
  "Проверяй MFE: если mfe_pct мал, проблема во входе (плохой сетап), а не в стопе." +
  "Уроки формулируй как проверяемое условие на языке данных, которые фильтр видит в сетапе (цена, EMA, RSI, MACD, полосы Боллинджера, " +
  "ATR, объём, расстояние до стопа/тейка, score, момент/RS/режим BTC). Пример хорошего урока: «Не входить, если цена в пределах 1 % от 20-барного максимума». " +
  "Пример плохого: «Быть осторожнее». Максимум 5 уроков, каждый — одно предложение до 200 символов, с trade_ids из разобранных сделок (не менее " +
  `${MIN_LESSON_TRADE_REFS} сделок). ` +
  "Предложения — только из списка tunable_parameters: числовые/переключатели заданы как [path, текущее значение, min, max] (переключатели 0/1), перечисления — [path, текущее значение, 'enum', 'v1|v2|...'] и to должно быть строкой из options. Значение в пределах min/max, с числовым обоснованием и номерами сделок. " +
  "Можно менять концепцию и модули (kind, style, doubleExit, breakoutExit, marketFilter, execution.entryOrder, включение/выключение индикаторов и адаптивных фильтров) — автоулучшение всегда применяет изменения на КЛОНЕ, оригинал не трогается. " +
  "Если kind=classic, движок читает классические индикаторы (EMA/RSI/MACD/BB/объём/тренд/ATR) и exit.*; если kind=adaptive/profile/style — блок indicators.adaptive, marketFilter и модули выходов; не предлагай поля, которые выбранный kind не читает, без смены kind. " +
  "Жёсткие запреты (предложения, нарушающие их, будут отклонены): только спот, без плеча/шортов/усреднения/мартингейла; initialStopMult ≤ 0.75 и нельзя отключать жёсткий стоп (0); не расширять стоп (initialStopMult, atr.slMult, stopLossPct, breakoutExit.emergencyPct) без post-exit фактов; не увеличивать риск и не ослаблять защиту (riskPerTradePct, maxPositionQuotePct, maxOpenTrades, dailyLossLimitPct, bearSizeFactor, maxRiskMultiplier, maxTotalRiskPct/maxTotalExposurePct, maxPositionsPerCoin/maxCorrelatedPositions, dynamicRisk, minEdgeFeeMult — только строже или без изменений). " +
  `В trade_ids предложения укажи не менее ${MIN_LESSON_TRADE_REFS} разобранных сделок. Максимум 4 предложения. ` +
  "Верни СТРОГО JSON:\n" +
  "{\n" +
  '  "verdict": "keep" | "tune" | "rework",\n' +
  '  "summary": "итог на русском, 2-4 предложения",\n' +
  '  "patterns": [{"pattern": "повторяющаяся ошибка с числами", "trade_ids": [..], "severity": "high"|"medium"|"low"}],\n' +
  '  "lessons": [{"text": "правило", "trade_ids": [..]}],\n' +
  '  "suggestions": [{"path": "exit.stopLossPct", "to": 3.5, "reason": "почему, с числами", "trade_ids": [..]}]\n' +
  "}";

export interface AnalysisFact {
  trade_id: number;
  symbol: string;
  mfe_pct: number | null;
  mae_pct: number | null;
  post_exit_returned_to_entry: boolean | null;
  post_exit_max_pct: number | null;
  post_exit_bars: number;
}

export interface BotAnalysisResult {
  analysis: BotAnalysis;
  lessons: LessonRow[];
  suggestion: SuggestionRow | null;
  stats: BotStats;
  losers: LosingTrade[];
  trades_used: Array<{ id: number; symbol: string; net: number; closed_at: string; candles: number }>;
  facts: AnalysisFact[];
  slices?: MarketSlices;
  cached: boolean;
  min_closed_trades: number;
  min_losing_trades: number;
  provider: "routerai" | "groq";
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  cost_rub: number;
  forced: boolean;
}

/**
 * Compact deterministic description of the current strategy logic. The worker
 * cannot read TS source files at runtime, so the AI gets this structured
 * summary instead of raw code — enough to reason about which parameters and
 * exit mechanics actually drive the trades.
 */
export function strategyEngineSummary(config: StrategyConfig): string {
  const risk = config.risk;
  const mf = config.marketFilter;
  const de = config.exit.doubleExit;
  const bk = config.exit.breakoutExit;
  const riskLine =
    `риск: на сделку ${risk.riskPerTradePct}%, макс. позиция ${risk.maxPositionQuotePct}%, макс. позиций ${risk.maxOpenTrades}, ` +
    `дневной лимит убытка ${risk.dailyLossLimitPct}%, мин. уверенность ${risk.minConfidence}, мин. цель ${risk.minEdgeFeeMult}×комиссий, ` +
    `динамический риск ${risk.dynamicRisk ? "вкл" : "выкл"} (потолок ×${risk.maxRiskMultiplier}), ` +
    `портфельные лимиты риск ${risk.maxTotalRiskPct}% / экспозиция ${risk.maxTotalExposurePct}% (0 = выкл), ` +
    `корреляционные лимиты: монета ${risk.maxPositionsPerCoin ?? 1}, группа ${risk.maxCorrelatedPositions ?? 2}, ` +
    `мин. размер ${risk.minPositionQuote} (${risk.minPositionSharePct}% от макс.);`;
  const exitLine =
    `выход: EMA-кросс вниз ${config.exit.emaCrossDown ? "вкл" : "выкл"}, stopLossPct=${config.exit.stopLossPct}, takeProfitPct=${config.exit.takeProfitPct}; ` +
    `doubleExit ${de?.enabled ? "вкл" : "выкл"} (доля ${de?.partialExitRatio}, трейлинг ${de?.trailingStop}×ATR, частичный тейк ${de?.partialTakeAtrMult}×ATR, ` +
    `адаптивный тейк ${de?.adaptiveTarget?.enabled ? "вкл" : "выкл"}: R:R ${de?.adaptiveTarget?.baseRewardRisk}, ATR ${de?.adaptiveTarget?.atrMultiplier}, ` +
    `тренд ${de?.adaptiveTarget?.trendInfluence}, волат. ${de?.adaptiveTarget?.volatilityInfluence}, макс. над ценой ${de?.adaptiveTarget?.maxTPvsCurrent}); ` +
    `breakoutExit ${bk?.enabled ? "вкл" : "выкл"} (окно ${bk?.lookbackBars} 1h, подтверждение ${bk?.confirmBars} бар, сброс ${bk?.resetPct}%, аварийный стоп ${bk?.emergencyPct}%);`;
  const filterLine =
    `marketFilter ${mf?.enabled ? "вкл" : "выкл"} (BTC-режим ${mf?.btcRegimeMode}: падение ${mf?.btcDailyDropPct}%/просадка ${mf?.btcDrawdownPct}%/размер ×${mf?.btcWeakSizeFactor}, ` +
    `оборот ≥${mf?.minTurnoverQuote} USDT, ATR 4h ${mf?.minAtrPct}–${mf?.maxAtrPct}%, доходность монеты 30д ≥${mf?.minCoinReturn30dPct}%); ` +
    `вход: requireAll ${config.entry.requireAll ? "да" : "нет"}, minScore ${config.entry.minScore}, maxChasePct ${config.entry.maxChasePct ?? 5}; ` +
    `исполнение: вход ${config.execution.entryOrder}, тейк ${config.execution.takeProfitOrder}, трейлинг остатка после части ${config.indicators.adaptive.partialTrailMult ?? 2.2}×ATR, ИИ-фильтр minConfidence ${config.ai.minConfidence};`;
  if (!isAdaptiveEngine(config)) {
    const i = config.indicators;
    return (
      `Классический движок (kind=${config.kind}, ${config.timeframe}): ` +
      `EMA ${i.ema.fast}/${i.ema.slow} ${i.ema.enabled ? "вкл" : "выкл"}, ` +
      `RSI ${i.rsi.period} диапазон ${i.rsi.buyMin}–${i.rsi.buyMax} выход >${i.rsi.exitAbove} ${i.rsi.enabled ? "вкл" : "выкл"}, ` +
      `MACD ${i.macd.fast}/${i.macd.slow}/${i.macd.signal} ${i.macd.enabled ? "вкл" : "выкл"}, ` +
      `BB ${i.bb.period}/${i.bb.stdDev} ${i.bb.enabled ? "вкл" : "выкл"}, ` +
      `объём ×${i.volume.minRatio} ${i.volume.enabled ? "вкл" : "выкл"}, spike ${i.volume.spike ? "вкл" : "выкл"} ×${i.volume.spikeThreshold}, ` +
      `тренд ${i.trend.enabled ? "вкл" : "выкл"} порог ${i.trend.threshold}, ATR период ${i.atr.period} стоп ${i.atr.slMult}×ATR тейк ${i.atr.tpMult}×ATR ` +
      `${i.atr.enabled ? "вкл" : "выкл"}, breakout ${i.atr.breakout ? "вкл" : "выкл"} ×${i.atr.breakoutThreshold}; ` +
      exitLine +
      " " +
      riskLine +
      " " +
      filterLine
    );
  }
  const p = config.indicators.adaptive;
  const fixed = p.fixedTarget;
  return (
    `AdaptiveTrend (kind=${config.kind}${config.style ? `, style=${config.style}` : ""}, ${config.timeframe}): вход по моментуму 4h за ${p.lookback} баров при пороге ${p.entryThreshold}% ` +
    `(BTC-гейт ${p.btcGate ? "вкл" : "выкл"}, 1h EMA-фильтр ${p.entryEma === "up" ? "вкл" : "выкл"}); ` +
    `фильтры: RS${p.rsDays}д ≥ ${p.rsMin}×BTC, моментум монеты ${p.coinMomentumDays}д > 0, режим BTC ${p.regimeDays}д ` +
    `(бык >${p.regimeBullPct}%, медведь <−${p.regimeBearPct}%, bearSizeFactor=${p.bearSizeFactor}); ` +
    `стоп: жёсткий ${p.initialStopMult}×ATR, трейлинг ${p.atrMult}×ATR (ATR ${p.atrPeriod}), momentumExit ${p.momentumExit}%, ` +
    `cooldown после стопа ${p.cooldownStopBars ?? 0} баров 4h, фиксированный тейк ${fixed === false ? "выкл" : "вкл"}; ` +
    exitLine +
    " " +
    riskLine +
    " " +
    filterLine
  );
}

async function loadAnalysis(env: Env, id: number): Promise<BotAnalysis | null> {
  const row = await env.DB.prepare("SELECT * FROM bot_analyses WHERE id = ?").bind(id).first<any>();
  return row ? rowToAnalysis(row) : null;
}

function rowToAnalysis(row: any): BotAnalysis {
  return {
    id: row.id,
    bot_id: row.bot_id,
    strategy_id: row.strategy_id ?? null,
    summary: row.summary ?? null,
    verdict: row.verdict ?? null,
    stats: parseJson(row.stats, null as BotStats | null),
    trades_analyzed: parseJson<number[]>(row.trades_analyzed, []),
    patterns: parseJson(row.patterns, [] as BotAnalysis["patterns"]),
    model: row.model ?? null,
    provider: row.provider ?? null,
    prompt_tokens: Number(row.prompt_tokens || 0),
    completion_tokens: Number(row.completion_tokens || 0),
    cost_rub: Number(row.cost_rub || 0),
    forced: Number(row.forced || 0),
    created_at: row.created_at,
  };
}

export async function latestBotAnalysis(env: Env, botId: number): Promise<BotAnalysis | null> {
  const row = await env.DB.prepare("SELECT * FROM bot_analyses WHERE bot_id = ? ORDER BY id DESC LIMIT 1")
    .bind(botId)
    .first<any>();
  return row ? rowToAnalysis(row) : null;
}

/**
 * A bot review needs at least this many losing closed trades. With fewer, the
 * model has nothing to find a REPEATING pattern in and would invent lessons
 * from a single unlucky exit — worse than no lesson at all.
 */
export const MIN_LOSING_TRADES = 3;

/**
 * A bot review needs at least this many closed trades (of which at least
 * MIN_LOSING_TRADES are losing). With fewer, there is not enough data for
 * the model to judge the bot.
 */
export const MIN_CLOSED_TRADES = 10;

/** Default and maximum number of losing trades sent to the AI for review. */
export const DEFAULT_REVIEW_TRADES = 15;
export const MAX_REVIEW_TRADES = 15;
/**
 * Minimum trade contexts kept in the primary (RouterAI) payload when the
 * character budget is tight, so MIN_LESSON_TRADE_REFS can actually be met.
 */
export const MIN_REVIEW_TRADES = 10;

/**
 * Hard character budget for the review payload. Groq's fallback model
 * (openai/gpt-oss-20b) has an 8000 TPM limit that counts prompt + max_tokens;
 * with the Russian system prompt and ~1400 max_tokens, a payload above ~9000
 * chars overflows it ("Request too large ... Limit 8000"). RouterAI's GLM-5.3
 * gets a bit more (enough for 10–15 compact losing-trade contexts while
 * staying inside both providers' token limits and RouterAI's 20 s timeout).
 */
export const MAX_REVIEW_PAYLOAD_CHARS = 9000;
export const MAX_REVIEW_PAYLOAD_CHARS_ROUTERAI = 12000;

/**
 * Shrink a bot review payload to fit the model budget. Ordered by how little
 * signal is lost: compact per-trade text first, then memory blocks, then drop
 * bulky extras while KEEPING all trade contexts (>= minTrades), and only as a
 * last resort drop oldest trades or strip the payload to core facts.
 */
export function fitBotReviewPayload(
  payload: any,
  maxChars = MAX_REVIEW_PAYLOAD_CHARS,
  minTrades = MIN_REVIEW_TRADES,
): void {
  const size = () => JSON.stringify(payload).length;
  if (size() <= maxChars) return;
  const trades: any[] = Array.isArray(payload.losing_trades) ? payload.losing_trades : [];
  const keepAtLeast = Math.max(1, Math.min(trades.length, minTrades));

  for (const trade of trades) {
    if (Array.isArray(trade.price_path) && trade.price_path.length > 4) {
      trade.price_path = trade.price_path.slice(-4);
    }
    if (trade.entry_signal && typeof trade.entry_signal === "object") {
      const sig = trade.entry_signal;
      trade.entry_signal = {
        status: sig.status,
        confidence: sig.confidence,
        reason: sig.reason ? String(sig.reason).slice(0, 160) : undefined,
      };
    }
    if (typeof trade.entry_reason === "string" && trade.entry_reason.length > 200) {
      trade.entry_reason = trade.entry_reason.slice(0, 200);
    }
  }
  if (size() <= maxChars) return;

  if (Array.isArray(payload.existing_lessons)) {
    payload.existing_lessons = payload.existing_lessons
      .slice(0, 10)
      .map((l: any) => ({ text: String(l.text || "").slice(0, 180), status: l.status }));
  }
  if (Array.isArray(payload.notes)) {
    payload.notes = payload.notes.map((n: any) => String(n).slice(0, 180));
  }
  if (size() <= maxChars) return;
  if (payload.glm_signal_reviews?.examples) delete payload.glm_signal_reviews.examples;
  if (size() <= maxChars) return;
  if (payload.glm_signal_reviews) delete payload.glm_signal_reviews;
  if (size() <= maxChars) return;
  if (payload.shadow_trades?.examples) delete payload.shadow_trades.examples;
  if (size() <= maxChars) return;
  if (payload.shadow_trades) delete payload.shadow_trades;
  if (payload.execution) delete payload.execution;
  if (size() <= maxChars) return;

  // Bulky per-trade extras go first, but every trade context stays.
  for (const trade of trades) {
    delete trade.price_path;
    delete trade.entry_signal;
    delete trade.entry_reason;
  }
  if (size() <= maxChars) return;

  // Keep actionable market slices longest: low-sample rows are noise.
  if (payload.market_slices && typeof payload.market_slices === "object") {
    for (const key of ["exit_hour_msk", "holding", "exit_reason", "symbol", "btc_regime", "trend4h"]) {
      const list = payload.market_slices[key];
      if (Array.isArray(list)) payload.market_slices[key] = list.filter((item: any) => item?.ok !== false);
    }
  }
  if (size() <= maxChars) return;
  delete payload.existing_lessons;
  if (size() <= maxChars) return;
  delete payload.notes;
  if (size() <= maxChars) return;

  // Compact every trade to the facts needed for pattern-finding, keeping all
  // contexts (>= minTrades).
  payload.losing_trades = trades.map((t: any) => {
    const ex = t.excursions || {};
    const ind = t.indicators_at_entry || {};
    return {
      trade_id: t.trade_id,
      symbol: t.symbol,
      entry_time: t.entry_time,
      exit_time: t.exit_time,
      duration_minutes: t.duration_minutes,
      entry_price: t.entry_price,
      exit_price: t.exit_price,
      stop_loss: t.stop_loss,
      take_profit: t.take_profit,
      net_pnl_usdt: t.net_pnl_usdt,
      net_pnl_pct: t.net_pnl_pct,
      exit_reason: t.exit_reason,
      excursions: {
        mfe_pct: ex.mfe_pct,
        mae_pct: ex.mae_pct,
        post_exit_bars: ex.post_exit_bars,
        post_exit_max_pct: ex.post_exit_max_pct,
        post_exit_returned_to_entry: ex.post_exit_returned_to_entry,
      },
      indicators_at_entry: t.indicators_at_entry
        ? {
            ema_trend: ind.ema_trend,
            rsi_14: ind.rsi_14,
            macd_hist: ind.macd_hist,
            bb_position_0_1: ind.bb_position_0_1,
            atr_pct: ind.atr_pct,
            volume_ratio_20: ind.volume_ratio_20,
            price_vs_high20_pct: ind.price_vs_high20_pct,
          }
        : undefined,
    };
  });
  if (size() <= maxChars) return;

  // Strategy logic and aggregate slices are valuable: drop them only after
  // all trade contexts are compact.
  delete payload.engine;
  if (size() <= maxChars) return;
  delete payload.market_slices;
  if (size() <= maxChars) return;
  for (const trade of payload.losing_trades || []) delete trade.indicators_at_entry;
  if (size() <= maxChars) return;

  while (size() > maxChars && Array.isArray(payload.losing_trades) && payload.losing_trades.length > keepAtLeast) {
    payload.losing_trades.pop();
  }
  if (size() <= maxChars) return;

  // Absolute emergency (Groq TPM fallback): core facts only.
  payload.losing_trades = (payload.losing_trades || []).map((t: any) => ({
    trade_id: t.trade_id,
    symbol: t.symbol,
    entry_time: t.entry_time,
    exit_time: t.exit_time,
    net_pnl_pct: t.net_pnl_pct,
    exit_reason: t.exit_reason,
    excursions: t.excursions,
  }));
  while (size() > maxChars && Array.isArray(payload.losing_trades) && payload.losing_trades.length > 2) {
    payload.losing_trades.pop();
  }
}

export async function analyzeBot(
  env: Env,
  bot: { id: number; name: string; strategy_id: number | null; config: string | null },
  options: {
    limit?: number;
    since?: string | null;
    resultOwner?: LessonOwner;
    /** Force audit: ignore sample-size thresholds and review all closed trades. */
    force?: boolean;
    /** Final improvement decision must come from GLM; do not fall back to Groq. */
    requireGlm?: boolean;
  } = {},
): Promise<BotAnalysisResult> {
  const force = Boolean(options.force);
  const requireGlm = Boolean(options.requireGlm || force);
  const maxLimit = force ? 30 : MAX_REVIEW_TRADES;
  const minLimit = force ? 1 : MIN_REVIEW_TRADES;
  const limit = Math.min(maxLimit, Math.max(minLimit, options.limit ?? DEFAULT_REVIEW_TRADES));
  // Where the analysis knows the strategy's existing lessons from.
  const sourceOwner: LessonOwner = { strategyId: bot.strategy_id, botId: bot.id };
  // Where new lessons and the parameter suggestion are stored. Automatic
  // improvement passes a bot-level owner so the untouched original strategy
  // keeps its own suggestions; the caller re-links results to the clone.
  const owner: LessonOwner = options.resultOwner ?? sourceOwner;

  const { stats, losers } = await botStats(env, bot.id, options.since ?? null);
  if (!force) {
    if (stats.closed < MIN_CLOSED_TRADES) {
      throw new Error(
        `Для разбора нужно минимум ${MIN_CLOSED_TRADES} закрытых сделок, у бота ${stats.closed}. ` +
          `Осталось ${MIN_CLOSED_TRADES - stats.closed} — иначе ИИ будет делать выводы из случайности.`,
      );
    }
    if (!losers.length) {
      throw new Error(`У бота пока нет убыточных закрытых сделок — разбирать нечего (нужно минимум ${MIN_LOSING_TRADES})`);
    }
    if (losers.length < MIN_LOSING_TRADES) {
      const missing = MIN_LOSING_TRADES - losers.length;
      throw new Error(
        `Для разбора нужно минимум ${MIN_LOSING_TRADES} убыточные сделки, у бота ${losers.length}. ` +
          `Подождите ещё ${missing} — иначе ИИ будет делать выводы из случайности.`,
      );
    }
  } else if (!stats.closed) {
    throw new Error("У бота нет закрытых сделок — принудительному разбору не на чем учиться");
  }
  // Force mode reviews losing trades when they exist, otherwise all closed
  // trades are already described by stats; use the losing list as context.
  const picked = losers.slice(0, limit);

  // Context per trade (reuses the single-trade review builder).
  const trades: Array<Record<string, unknown>> = [];
  const tradesUsed: BotAnalysisResult["trades_used"] = [];
  const facts: AnalysisFact[] = [];
  for (const loser of picked) {
    const loaded = await loadClosedTrade(env, loser.id);
    if (!loaded) continue;
    const context = await buildReviewContext(env, loaded.sell, loaded.buy, { maxPathBars: 12 });
    trades.push({
      trade_id: loser.id,
      ...context.trade,
      entry_signal: context.entry_signal,
      indicators_at_entry: context.indicators_at_entry,
      excursions: context.excursions,
      price_path: context.price_path,
      candles_note: context.candles_note || undefined,
    });
    tradesUsed.push({ id: loser.id, symbol: loser.symbol, net: loser.net, closed_at: loser.closed_at, candles: context.candles_count });
    const ex = (context.excursions || {}) as Record<string, unknown>;
    facts.push({
      trade_id: loser.id,
      symbol: loser.symbol,
      mfe_pct: ex.mfe_pct == null ? null : Number(ex.mfe_pct),
      mae_pct: ex.mae_pct == null ? null : Number(ex.mae_pct),
      post_exit_returned_to_entry:
        ex.post_exit_returned_to_entry == null ? null : Boolean(ex.post_exit_returned_to_entry),
      post_exit_max_pct: ex.post_exit_max_pct == null ? null : Number(ex.post_exit_max_pct),
      post_exit_bars: Number(ex.post_exit_bars || 0),
    });
  }
  if (!trades.length) throw new Error("Не удалось загрузить данные сделок");

  // Current config of the strategy (or the bot's own config).
  let config = DEFAULT_CONFIG;
  let strategyName: string | null = null;
  if (bot.strategy_id) {
    const row = await env.DB.prepare("SELECT name, params FROM strategies WHERE id = ?")
      .bind(bot.strategy_id)
      .first<{ name: string; params: string }>();
    if (row) {
      config = mergeConfig(row.params);
      strategyName = row.name;
    }
  } else {
    config = mergeConfig(bot.config);
  }

  const existingLessons = await listLessons(env, sourceOwner);
  const slices = await closedTradeSlices(env, bot.id);
  const glmReview = await glmReviewStats(env).catch(() => null);
  const glmExamples = glmReview && glmReview.total ? await glmReviewExamples(env, 10) : [];
  const shadowStats = await shadowTradeStats(env).catch(() => null);
  const shadowExamples = shadowStats && shadowStats.total ? await shadowTradeExamples(env, 10) : [];
  const execStats = await executionStats(env).catch(() => null);
  const payload: any = {
    bot: { id: bot.id, name: bot.name, strategy: strategyName ?? "собственный конфиг", timeframe: config.timeframe },
    engine: strategyEngineSummary(config),
    stats,
    market_slices: compactSlices(slices),
    glm_signal_reviews: glmReview
      ? {
          stats: glmReview,
          examples: glmExamples,
        }
      : undefined,
    shadow_trades: shadowStats
      ? {
          stats: shadowStats,
          examples: shadowExamples,
        }
      : undefined,
    execution: execStats
      ? {
          live_entry_fill_rate: execStats.live_entry_fill_rate,
          live_entry_attempts: execStats.live_entry_attempts,
          live_tp_limit_fill_rate: execStats.live_tp_limit_fill_rate,
          live_tp_limit_attempts: execStats.live_tp_limit_attempts,
          live_tp_fallbacks: execStats.live_tp_fallbacks,
          dry_entry_attempts: execStats.dry_entry_attempts,
          groups: execStats.groups,
        }
      : undefined,
    losing_trades: trades,
    tunable_parameters: reviewTunables(config).map((t) =>
      t.options ? [t.path, t.value, "enum", t.options.join("|")] : [t.path, t.value, t.min, t.max],
    ),
    existing_lessons: existingLessons
      .filter((l) => l.status !== "disabled")
      .slice(0, 12)
      .map((l) => ({ text: l.text, status: l.status })),
    notes: [
      "tunable_parameters — числовые/переключатели: [path, текущее значение, min, max]; перечисления: [path, текущее значение, 'enum', 'вариант1|вариант2|...'] (в suggestion to — строка).",
      force
        ? "РЕЖИМ ПРИНУДИТЕЛЬНОГО АУДИТА: пороги выборки отключены по решению пользователя. Используй ВСЕ переданные сделки и срезы, даже с малым n; всё равно опирайся на числа, не выдумывай. Уроки и изменения должны ссылаться на trade_ids из разобранных сделок."
        : `Защита от подгонки: уроки/выводы — минимум ${MIN_LESSON_TRADE_REFS} сделок; срезы market_slices — только ok=true (n>=${MIN_SLICE_TRADES}); числовые параметры стратегии — только при stats.closed>=${MIN_STRATEGY_CHANGE_TRADES}.`,
      "engine — детерминированное описание логики движка; ИИ не меняет код, только параметры из tunable_parameters и уроки.",
      isAdaptiveEngine(config)
        ? "Стратегия AdaptiveTrend: перечислены только параметры, реально влияющие на её движок. Старые уроки про RSI buyMin/MACD/Боллинджер/ATR классического движка к ней не применяются."
        : "exit.stopLossPct / exit.takeProfitPct = 0 означает, что фиксированный процент не задан и стоп/тейк считаются по ATR (indicators.atr.slMult / tpMult).",
      "Движок проверяет стоп-лосс раз в минуту, поэтому выход на 0–1 % хуже стопа — нормальное проскальзывание, а не ошибка.",
      "post_exit_* в excursions — движение цены за 24 ч после выхода: если post_exit_returned_to_entry=false, расширение стопа увеличило бы убыток.",
      "glm_signal_reviews.stats — итоги второго мнения GLM по пропущенным (неисполненным) сигналам за всё время: held_* = GLM отклонил, approved_* = GLM одобрил, но Groq/исполнение не вошли; missed_profit_avg/max = упущенная прибыль (максимальный рост цены за 24ч после сигнала, %), avoided_loss_avg = глубина падения, которую отказ избежал, hypothetical_avg_pct = средний результат входа со стопом/тейком (первое касание), tp_first/sl_first/neither/both = исходы. examples — последние разобранные сигналы. Если held_missed_profit_avg заметно положителен, отказы отклоняют перспективные входы (предложи смягчить фильтры входа в пределах tunable_parameters); если approved_missed_profit_avg отрицателен или sl_first преобладает — вердикт GLM «buy» ошибочен, усиливать вход не нужно.",
      "shadow_trades.stats — виртуальные сделки по ОТКЛОНЁННЫМ сигналам (вход/стоп/тейк сигнала, 1h-свечи, комиссия 0.2%): closed/wins/losses/winrate/avg_pnl_pct/total_pnl_usdt (на 100 USDT входа)/profit_factor, исходы tp/sl/timeout, open_avg_pnl_pct — текущий нереализованный PnL открытых теневых позиций. Если теневые сделки в плюсе и WR высокий — фильтры отклоняют прибыльные входы (можно смягчить в пределах tunable_parameters); если в минусе — отказы защищают капитал. examples — последние закрытые.",
      "Уроки должны дополнять, а не дублировать existing_lessons.",
    ],
  };
  const routerAi = selfImproveInfo(env).provider === "routerai";
  const payloadLimit = routerAi ? MAX_REVIEW_PAYLOAD_CHARS_ROUTERAI : MAX_REVIEW_PAYLOAD_CHARS;
  fitBotReviewPayload(payload, payloadLimit, force ? 1 : MIN_REVIEW_TRADES);

  const forceSystem =
    force
      ? "\n\nРЕЖИМ ПРИНУДИТЕЛЬНОГО АУДИТА: пороги выборки (5/7/10 сделок) отключены. " +
        "Дай максимально полезные уроки и предложения по всем переданным сделкам; trade_ids указывай из переданных сделок, но не отклоняй идею только из-за малого их числа. " +
        "Запреты сохраняются: только спот, без плеча/шортов/усреднения/мартингейла; не расширять стоп без post-exit фактов; initialStopMult ≤ 0.75; риск не увеличивать."
      : "";
  const messages = [
    { role: "system" as const, content: BOT_REVIEW_SYSTEM + forceSystem },
    { role: "user" as const, content: JSON.stringify(payload) },
  ];
  let content: string;
  let model = selfImproveModel(env);
  let provider: "routerai" | "groq" = routerAi ? "routerai" : "groq";
  let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const reviewMaxTokens = requireGlm ? 4096 : 1400;
  // Strategy improvement needs maximum depth on slices and shadow trades;
  // the 4/day improvement cap keeps the medium-reasoning cost inside budget.
  const chatOptions = { json: true, temperature: 0.2, maxTokens: reviewMaxTokens, purpose: force ? "force_improvement" : "improvement", botId: bot.id, reasoning: "medium" };
  const chat = async (opts: { json?: boolean; temperature?: number; maxTokens?: number; purpose?: string; botId?: number | null; reasoning?: string }) => {
    if (requireGlm) {
      if (!env.ROUTERAI_API_KEY) throw new Error("GLM недоступен: ROUTERAI_API_KEY не настроен — проверка отложена");
      const reply = await routerAiChatDetailed(env, messages, opts);
      return { content: reply.content, model: reply.model, provider: "routerai" as const, usage: reply.usage };
    }
    return selfImproveChat(env, messages, opts);
  };
  try {
    const reply = await chat(chatOptions);
    content = reply.content;
    model = reply.model;
    provider = reply.provider;
    usage = reply.usage;
  } catch (first) {
    const msg = first instanceof Error ? first.message : String(first);
    if (!/request too large|tokens per minute|\bTPM\b|limit \d+/i.test(msg)) throw first;
    // The model rejected the request for exceeding its TPM limit: shrink the
    // payload once and retry instead of losing the improvement window.
    fitBotReviewPayload(payload, 5500, force ? 1 : MIN_LESSON_TRADE_REFS);
    messages[1].content = JSON.stringify(payload);
    const reply = await chat(chatOptions);
    content = reply.content;
    model = reply.model;
    provider = reply.provider;
    usage = reply.usage;
  }
  let parsed = parseJsonObject<any>(content);
  if (!parsed) {
    // Reasoning models sometimes wrap the JSON or answer in prose: one
    // plain-text retry lets parseJsonObject pull the object out.
    const reply = await chat({
      json: false,
      temperature: 0.1,
      maxTokens: reviewMaxTokens,
      purpose: force ? "force_improvement" : "improvement",
      botId: bot.id,
      reasoning: "medium",
    });
    content = reply.content;
    model = reply.model;
    provider = reply.provider;
    usage = reply.usage;
    parsed = parseJsonObject<any>(content);
  }
  if (!parsed) throw new Error(`ИИ вернул ответ без JSON (${content.length} симв.: ${content.replace(/\s+/g, " ").slice(0, 160)})`);
  const verdict = ["keep", "tune", "rework"].includes(parsed.verdict) ? parsed.verdict : "tune";
  const summary = String(parsed.summary || "").slice(0, 2000);
  const patterns = (Array.isArray(parsed.patterns) ? parsed.patterns : [])
    .map((p: any) => ({
      pattern: String(p?.pattern || "").trim().slice(0, 400),
      trade_ids: Array.isArray(p?.trade_ids) ? p.trade_ids.map(Number).filter((n: number) => Number.isInteger(n)).slice(0, 10) : [],
      severity: ["high", "medium", "low"].includes(p?.severity) ? p.severity : "medium",
    }))
    .filter((p: { pattern: string }) => p.pattern)
    .slice(0, 6);

  const analysisRow = await env.DB.prepare(
    `INSERT INTO bot_analyses
       (bot_id, strategy_id, summary, verdict, stats, trades_analyzed, patterns, raw, model, provider, prompt_tokens, completion_tokens, cost_rub, forced)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(
      bot.id,
      bot.strategy_id,
      summary,
      verdict,
      JSON.stringify(stats),
      JSON.stringify(tradesUsed.map((t) => t.id)),
      JSON.stringify(patterns),
      content.slice(0, 12000),
      model,
      provider,
      usage.prompt_tokens,
      usage.completion_tokens,
      provider === "routerai" ? glmCostRub(usage.prompt_tokens, usage.completion_tokens) : 0,
      force ? 1 : 0,
    )
    .first<{ id: number }>();
  const analysisId = analysisRow?.id ?? null;

  // Lessons: proposed, never active until the user says so. Older proposals
  // from previous analyses are retired so the list stays short.
  const lessonTexts = (Array.isArray(parsed.lessons) ? parsed.lessons : [])
    .map((l: any) => String(typeof l === "string" ? l : l?.text || "").trim())
    .filter((t: string) => t.length >= 8)
    .slice(0, 5);
  const known = new Set(existingLessons.map((l) => l.text.toLowerCase()));
  const created: LessonRow[] = [];
  for (const text of lessonTexts) {
    if (known.has(text.toLowerCase())) continue;
    const source = (Array.isArray(parsed.lessons) ? parsed.lessons : []).find((l: any) => (typeof l === "string" ? l : l?.text) === text);
    const tradeIds = Array.isArray(source?.trade_ids)
      ? source.trade_ids.map(Number).filter((n: number) => Number.isInteger(n)).slice(0, 10)
      : [];
    created.push(
      await addLesson(env, owner, text, {
        source: "ai_review",
        status: "proposed",
        evidence: { trade_ids: tradeIds },
        analysisId,
      }),
    );
  }

  const changes = validateChanges(config, parsed.suggestions);
  const suggestion = await createSuggestion(env, owner, changes, analysisId);

  await logEvent(
    env,
    "info",
    `Разбор бота: ${tradesUsed.length} убыточных сделок → ${created.length} уроков, ${changes.length} предложений`,
    bot.id,
  );

  const analysis = analysisId ? await loadAnalysis(env, analysisId) : null;
  return {
    analysis: analysis!,
    lessons: created,
    suggestion,
    stats,
    losers,
    trades_used: tradesUsed,
    facts,
    slices,
    cached: false,
    min_closed_trades: force ? 0 : MIN_CLOSED_TRADES,
    min_losing_trades: force ? 0 : MIN_LOSING_TRADES,
    provider,
    model,
    prompt_tokens: usage.prompt_tokens,
    completion_tokens: usage.completion_tokens,
    cost_rub: provider === "routerai" ? glmCostRub(usage.prompt_tokens, usage.completion_tokens) : 0,
    forced: force,
  };
}
