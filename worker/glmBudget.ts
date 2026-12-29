import { getSetting, logEvent, setSetting } from "./db";
import type { Env } from "./types";

/**
 * RouterAI / GLM-5.3 tariff (RUB per 1M tokens) and budget accounting.
 * The user's tariff: 1M context window, input 11 RUB / 1M, output 231 RUB / 1M.
 *
 * Approved Stage 1 limits:
 *  - 100 RUB / month;
 *  - 15 RUB / day;
 *  - 10 RUB / month reserve (never spent automatically);
 *  - 24 signal reviews / day;
 *  - 4 improvements (improvement + force_improvement) / day.
 *
 * Cost is checked BEFORE the network call using the worst case: estimated
 * prompt tokens plus the full requested max_tokens. Failed attempts are
 * recorded too, so the daily/monthly counters reflect money actually spent.
 */
export const GLM_PRICE_INPUT_RUB_PER_M = 11;
export const GLM_PRICE_OUTPUT_RUB_PER_M = 231;
export const GLM_DEFAULT_DAILY_BUDGET_RUB = 15;
export const GLM_DEFAULT_MONTHLY_BUDGET_RUB = 100;
export const GLM_DEFAULT_RESERVE_RUB = 10;
/** Daily cap for signal_review calls. */
export const GLM_DEFAULT_DAILY_LIMIT = 24;
/** Daily cap for improvement / force_improvement calls (shared). */
export const GLM_DEFAULT_IMPROVEMENT_DAILY_LIMIT = 4;
/** Hard ceiling for a single call's max_tokens retry after truncation. */
export const GLM_MAX_TOKENS_CEILING = 8192;

export interface GlmUsage {
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  cost_rub: number;
}

export interface GlmPurposeCounts {
  signal_reviews: number;
  improvements: number;
  other: number;
}

export interface GlmBudgetState {
  /** Total requests today (all purposes). */
  used: number;
  /** Total request cap today (signal reviews + improvements). */
  limit: number;
  /** Signal-review + improvement requests left today. */
  remaining: number;
  low: boolean;
  low_threshold: number;
  prompt_tokens: number;
  completion_tokens: number;
  /** Today's cost, RUB. */
  cost_rub: number;
  /** Today's budget, RUB. */
  day_budget_rub: number;
  day_remaining_rub: number;
  day_pct: number;
  month_cost_rub: number;
  monthly_budget_rub: number;
  /** Raw monthly budget left (budget - spent). */
  month_remaining_rub: number;
  /** Spendable part of the monthly budget (budget - spent - reserve). */
  month_spendable_rub: number;
  reserve_rub: number;
  month_pct: number;
  signal_reviews_used: number;
  signal_reviews_limit: number;
  signal_reviews_remaining: number;
  improvements_used: number;
  improvements_limit: number;
  improvements_remaining: number;
  /** How many days the remaining monthly budget lasts at the current pace. */
  forecast_days_left: number | null;
  /** True when no automatic GLM call is allowed right now. */
  blocked: boolean;
  blocked_reason: string | null;
}

export function glmCostRub(promptTokens: number, completionTokens: number): number {
  const cost =
    (Math.max(0, promptTokens) / 1_000_000) * GLM_PRICE_INPUT_RUB_PER_M +
    (Math.max(0, completionTokens) / 1_000_000) * GLM_PRICE_OUTPUT_RUB_PER_M;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

/** Conservative prompt-token estimate: Cyrillic/JSON text is dense, ~2 chars per token. */
export function estimateGlmPromptTokens(messages: Array<{ content: string }>): number {
  const chars = messages.reduce((sum, message) => sum + String(message.content || "").length + 24, 0);
  return Math.ceil(chars / 2) + 64;
}

/** Worst-case cost of one call: estimated input + the full max_tokens of output. */
export function estimateGlmWorstCaseRub(
  messages: Array<{ content: string }>,
  maxTokens: number,
): { prompt_tokens: number; completion_tokens: number; rub: number } {
  const promptTokens = estimateGlmPromptTokens(messages);
  const completionTokens = Math.max(1, Math.floor(Number(maxTokens) || 1));
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    rub: glmCostRub(promptTokens, completionTokens),
  };
}

export function isImprovementPurpose(purpose: string): boolean {
  return purpose === "improvement" || purpose === "force_improvement";
}

async function numberSetting(env: Env, key: string, fallback: number): Promise<number> {
  const raw = await getSetting(env.DB, key, "").catch(() => "");
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export async function glmBudgetState(env: Env): Promise<GlmBudgetState> {
  const signalLimit = Math.max(1, Math.floor(await numberSetting(env, "glm_daily_limit", GLM_DEFAULT_DAILY_LIMIT)));
  const improvementLimit = Math.max(1, Math.floor(await numberSetting(env, "glm_improvement_daily_limit", GLM_DEFAULT_IMPROVEMENT_DAILY_LIMIT)));
  const dailyBudget = await numberSetting(env, "glm_daily_budget_rub", GLM_DEFAULT_DAILY_BUDGET_RUB);
  const monthlyBudget = await numberSetting(env, "glm_monthly_budget_rub", GLM_DEFAULT_MONTHLY_BUDGET_RUB);
  const reserve = await numberSetting(env, "glm_reserve_rub", GLM_DEFAULT_RESERVE_RUB);
  const today = await env.DB.prepare(
    `SELECT COUNT(*) AS requests,
            COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
            COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
            COALESCE(SUM(cost_rub), 0) AS cost_rub
       FROM glm_calls
      WHERE date(created_at) = date('now')`,
  ).first<GlmUsage>();
  const purposes = await env.DB.prepare(
    `SELECT COALESCE(SUM(CASE WHEN purpose = 'signal_review' THEN 1 ELSE 0 END), 0) AS signal_reviews,
            COALESCE(SUM(CASE WHEN purpose IN ('improvement','force_improvement') THEN 1 ELSE 0 END), 0) AS improvements
       FROM glm_calls
      WHERE date(created_at) = date('now')`,
  ).first<{ signal_reviews: number; improvements: number }>();
  const month = await env.DB.prepare(
    `SELECT COALESCE(SUM(cost_rub), 0) AS cost_rub
       FROM glm_calls
      WHERE strftime('%Y-%m', created_at) = strftime('%Y-%m', 'now')`,
  ).first<{ cost_rub: number }>();
  const dayInfo = await env.DB.prepare("SELECT CAST(strftime('%d', 'now') AS INTEGER) AS d").first<{ d: number }>();
  const dayOfMonth = Math.max(1, Number(dayInfo?.d || 1));

  const used = Number(today?.requests || 0);
  const signalUsed = Number(purposes?.signal_reviews || 0);
  const improvementUsed = Number(purposes?.improvements || 0);
  const signalRemaining = Math.max(0, signalLimit - signalUsed);
  const improvementRemaining = Math.max(0, improvementLimit - improvementUsed);
  const limit = signalLimit + improvementLimit;
  const remaining = signalRemaining + improvementRemaining;
  const lowThreshold = Math.min(6, Math.max(2, Math.ceil(limit * 0.15)));

  const dayCost = Number(today?.cost_rub || 0);
  const monthCost = Number(month?.cost_rub || 0);
  const dayRemaining = Math.max(0, dailyBudget - dayCost);
  const monthRemaining = Math.max(0, monthlyBudget - monthCost);
  const monthSpendable = Math.max(0, monthlyBudget - monthCost - reserve);

  const avgDaily = monthCost / Math.max(1, dayOfMonth);
  const forecastDays = avgDaily > 0 ? Math.floor(monthSpendable / avgDaily) : null;

  let blockedReason: string | null = null;
  if (monthCost + reserve >= monthlyBudget - 1e-9) {
    blockedReason = `GLM-проверки остановлены, пополните RouterAI: месячный бюджет ${monthlyBudget.toFixed(2)} ₽ исчерпан с учётом резерва ${reserve.toFixed(2)} ₽`;
  } else if (dayCost >= dailyBudget - 1e-9) {
    blockedReason = `GLM-проверки остановлены до следующих суток UTC (03:00 МСК): дневной бюджет ${dailyBudget.toFixed(2)} ₽ исчерпан`;
  }

  return {
    used,
    limit,
    remaining,
    low: signalRemaining <= Math.min(4, lowThreshold) || improvementRemaining <= 1,
    low_threshold: lowThreshold,
    prompt_tokens: Number(today?.prompt_tokens || 0),
    completion_tokens: Number(today?.completion_tokens || 0),
    cost_rub: dayCost,
    day_budget_rub: dailyBudget,
    day_remaining_rub: dayRemaining,
    day_pct: dailyBudget > 0 ? Math.min(1, dayCost / dailyBudget) : 0,
    month_cost_rub: monthCost,
    monthly_budget_rub: monthlyBudget,
    month_remaining_rub: monthRemaining,
    month_spendable_rub: monthSpendable,
    reserve_rub: reserve,
    month_pct: monthlyBudget > 0 ? Math.min(1, monthCost / monthlyBudget) : 0,
    signal_reviews_used: signalUsed,
    signal_reviews_limit: signalLimit,
    signal_reviews_remaining: signalRemaining,
    improvements_used: improvementUsed,
    improvements_limit: improvementLimit,
    improvements_remaining: improvementRemaining,
    forecast_days_left: forecastDays,
    blocked: Boolean(blockedReason),
    blocked_reason: blockedReason,
  };
}

export interface GlmBudgetCheck {
  ok: boolean;
  reason?: string;
  estimated_rub: number;
  state?: GlmBudgetState;
}

/**
 * Pre-call budget check. Must be called BEFORE the network request:
 *  - purpose daily caps (signal reviews / improvements);
 *  - worst-case call cost fits the daily budget;
 *  - worst-case call cost fits the monthly budget WITHOUT touching the reserve.
 */
export async function checkGlmBudget(
  env: Env,
  options: { purpose: string; messages: Array<{ content: string }>; maxTokens: number },
): Promise<GlmBudgetCheck> {
  const estimate = estimateGlmWorstCaseRub(options.messages, options.maxTokens);
  const state = await glmBudgetState(env);
  if (state.blocked) {
    return { ok: false, reason: state.blocked_reason || "GLM-бюджет исчерпан", estimated_rub: estimate.rub, state };
  }
  if (options.purpose === "signal_review" && state.signal_reviews_remaining <= 0) {
    return {
      ok: false,
      reason: `GLM: дневной лимит разборов сигналов исчерпан (${state.signal_reviews_used}/${state.signal_reviews_limit})`,
      estimated_rub: estimate.rub,
      state,
    };
  }
  if (isImprovementPurpose(options.purpose) && state.improvements_remaining <= 0) {
    return {
      ok: false,
      reason: `GLM: дневной лимит улучшений исчерпан (${state.improvements_used}/${state.improvements_limit}) — следующая попытка завтра (03:00 МСК)`,
      estimated_rub: estimate.rub,
      state,
    };
  }
  if (state.cost_rub + estimate.rub > state.day_budget_rub + 1e-9) {
    return {
      ok: false,
      reason:
        `GLM: дневной бюджет ${state.day_budget_rub.toFixed(2)} ₽ не позволяет вызов ` +
        `(потрачено ${state.cost_rub.toFixed(2)} ₽, худшая оценка ${estimate.rub.toFixed(2)} ₽)`,
      estimated_rub: estimate.rub,
      state,
    };
  }
  if (estimate.rub > state.month_spendable_rub + 1e-9) {
    return {
      ok: false,
      reason:
        `GLM: месячный бюджет с учётом резерва ${state.reserve_rub.toFixed(2)} ₽ не позволяет вызов ` +
        `(доступно ${state.month_spendable_rub.toFixed(2)} ₽, худшая оценка ${estimate.rub.toFixed(2)} ₽) — ` +
        `GLM-проверки остановлены, пополните RouterAI`,
      estimated_rub: estimate.rub,
      state,
    };
  }
  return { ok: true, estimated_rub: estimate.rub, state };
}

export function formatGlmForecast(state: GlmBudgetState): string {
  if (state.forecast_days_left == null) return "прогноз: расходов за месяц пока нет";
  return `по текущему темпу хватит ещё на ${state.forecast_days_left} дн.`;
}

export function formatGlmBudget(state: GlmBudgetState): string {
  const rub = (v: number) => `${v.toFixed(2)} ₽`;
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  return (
    `GLM-5.3 бюджет:\n` +
    `• День (сброс 03:00 МСК): ${rub(state.cost_rub)} / ${rub(state.day_budget_rub)} (${pct(state.day_pct)}), осталось ${rub(state.day_remaining_rub)}\n` +
    `• Месяц: ${rub(state.month_cost_rub)} / ${rub(state.monthly_budget_rub)} (${pct(state.month_pct)}), осталось ${rub(state.month_remaining_rub)} (резерв ${rub(state.reserve_rub)})\n` +
    `• Запросы сегодня: разборы сигналов ${state.signal_reviews_used}/${state.signal_reviews_limit} (осталось ${state.signal_reviews_remaining}), ` +
    `улучшения ${state.improvements_used}/${state.improvements_limit} (осталось ${state.improvements_remaining})\n` +
    `• Токены сегодня: ${state.prompt_tokens} вх / ${state.completion_tokens} исх\n` +
    `• Прогноз: ${formatGlmForecast(state)}` +
    (state.blocked ? `\n🛑 ${state.blocked_reason}` : "")
  );
}

async function sendTelegramText(env: Env, text: string): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN) return;
  const chatId = await getSetting(env.DB, "admin_chat_id", "").catch(() => "");
  if (!chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true }),
    });
  } catch {
    // notification is best-effort; the counter is still in the DB
  }
}

const ALERT_THRESHOLDS = [50, 80, 100] as const;

function crossedThreshold(pctOrBlocked: { pct: number; blocked: boolean }): number {
  if (pctOrBlocked.blocked) return 100;
  const pct = pctOrBlocked.pct * 100;
  let reached = 0;
  for (const threshold of ALERT_THRESHOLDS) {
    if (pct >= threshold) reached = threshold;
  }
  return reached;
}

/**
 * Telegram alerts at 50 / 80 / 100 % of the daily and monthly GLM budgets.
 * Each threshold fires once per day / month (stored in settings).
 */
async function maybeBudgetAlerts(env: Env): Promise<void> {
  try {
    const state = await glmBudgetState(env);
    const day = new Date().toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    const rub = (v: number) => `${v.toFixed(2)} ₽`;
    const pct = (v: number) => `${Math.round(v * 100)}%`;

    const dayKey = `glm_alert_daily_${day}`;
    const dayReached = crossedThreshold({
      pct: state.day_pct,
      blocked: state.cost_rub >= state.day_budget_rub - 1e-9,
    });
    const dayAlerted = Number(await getSetting(env.DB, dayKey, "0")) || 0;
    if (dayReached > dayAlerted) {
      await setSetting(env.DB, dayKey, String(dayReached));
      const emoji = dayReached >= 100 ? "🛑" : dayReached >= 80 ? "⚠️" : "ℹ️";
      const tail =
        dayReached >= 100
          ? `GLM-проверки остановлены до 03:00 МСК (сброс суток UTC). Groq продолжает одобрять живые входы.`
          : `Лимит дня — ${rub(state.day_budget_rub)}; после него фоновые проверки GLM остановятся.`;
      await sendTelegramText(
        env,
        `${emoji} <b>GLM: ${dayReached}% дневного бюджета</b>\n` +
          `Потрачено сегодня ${rub(state.cost_rub)} из ${rub(state.day_budget_rub)} (${pct(state.day_pct)}), осталось ${rub(state.day_remaining_rub)}.\n` +
          `Месяц: ${rub(state.month_cost_rub)} из ${rub(state.monthly_budget_rub)} (${pct(state.month_pct)}), осталось ${rub(state.month_remaining_rub)} (резерв ${rub(state.reserve_rub)}).\n` +
          `Запросы: разборы сигналов ${state.signal_reviews_remaining}, улучшения ${state.improvements_remaining}.\n` +
          `${tail}`,
      );
    }

    const monthKey = `glm_alert_month_${month}`;
    const monthlyBlocked = state.month_cost_rub + state.reserve_rub >= state.monthly_budget_rub - 1e-9;
    const monthReached = crossedThreshold({ pct: state.month_pct, blocked: monthlyBlocked });
    const monthAlerted = Number(await getSetting(env.DB, monthKey, "0")) || 0;
    if (monthReached > monthAlerted) {
      await setSetting(env.DB, monthKey, String(monthReached));
      const emoji = monthReached >= 100 ? "🛑" : monthReached >= 80 ? "⚠️" : "ℹ️";
      const tail =
        monthReached >= 100
          ? `GLM-проверки остановлены, пополните RouterAI.`
          : `Резерв ${rub(state.reserve_rub)} не расходуется автоматически.`;
      await sendTelegramText(
        env,
        `${emoji} <b>GLM: ${monthReached}% месячного бюджета</b>\n` +
          `Потрачено за месяц ${rub(state.month_cost_rub)} из ${rub(state.monthly_budget_rub)} (${pct(state.month_pct)}), осталось ${rub(state.month_remaining_rub)} (резерв ${rub(state.reserve_rub)}).\n` +
          `Доступно к расходу ${rub(state.month_spendable_rub)}, ${formatGlmForecast(state)}.\n` +
          `${tail}`,
      );
    }
  } catch (error) {
    await logEvent(env, "warning", `GLM счётчик: не удалось проверить порог (${error instanceof Error ? error.message : error})`.slice(0, 400), null).catch(() => undefined);
  }
}

export interface GlmCallInput {
  purpose: string;
  bot_id?: number | null;
  model?: string | null;
  provider?: string;
  prompt_tokens?: number;
  completion_tokens?: number;
  ok?: boolean;
  error?: string | null;
  finish_reason?: string | null;
  max_tokens?: number | null;
  estimated_rub?: number | null;
}

/** Persist one RouterAI/GLM HTTP attempt and fire budget Telegram alerts. */
export async function recordGlmCall(env: Env, input: GlmCallInput): Promise<number> {
  const provider = input.provider || "routerai";
  const promptTokens = Math.max(0, Math.round(Number(input.prompt_tokens || 0)));
  const completionTokens = Math.max(0, Math.round(Number(input.completion_tokens || 0)));
  const cost = provider === "routerai" ? glmCostRub(promptTokens, completionTokens) : 0;
  try {
    await env.DB.prepare(
      `INSERT INTO glm_calls (purpose, bot_id, provider, model, prompt_tokens, completion_tokens, cost_rub, ok, error, finish_reason, max_tokens, estimated_rub)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        input.purpose.slice(0, 60),
        input.bot_id ?? null,
        provider,
        input.model ?? null,
        promptTokens,
        completionTokens,
        cost,
        input.ok === false ? 0 : 1,
        input.error ? input.error.slice(0, 500) : null,
        input.finish_reason ? input.finish_reason.slice(0, 40) : null,
        input.max_tokens ?? null,
        input.estimated_rub ?? null,
      )
      .run();
  } catch (error) {
    await logEvent(env, "warning", `GLM счётчик: запись не удалась (${error instanceof Error ? error.message : error})`.slice(0, 400), input.bot_id ?? null).catch(() => undefined);
  }
  await maybeBudgetAlerts(env);
  return cost;
}

/** Retained for callers that only need the legacy low-budget check. */
export async function maybeAlertLow(env: Env): Promise<void> {
  await maybeBudgetAlerts(env);
}
