import { getSetting, logEvent, setSetting } from "./db";
import type { Env } from "./types";

/**
 * RouterAI / GLM-5.3 tariff (RUB per 1M tokens) and request accounting.
 * The user's tariff: 1M context window, input 11 RUB / 1M, output 231 RUB / 1M.
 */
export const GLM_PRICE_INPUT_RUB_PER_M = 11;
export const GLM_PRICE_OUTPUT_RUB_PER_M = 231;
export const GLM_DEFAULT_DAILY_LIMIT = 60;
export const GLM_DEFAULT_MONTHLY_BUDGET_RUB = 500;

export interface GlmUsage {
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  cost_rub: number;
}

export interface GlmBudgetState {
  used: number;
  limit: number;
  remaining: number;
  low: boolean;
  low_threshold: number;
  prompt_tokens: number;
  completion_tokens: number;
  cost_rub: number;
  month_cost_rub: number;
  monthly_budget_rub: number;
  month_remaining_rub: number;
}

export function glmCostRub(promptTokens: number, completionTokens: number): number {
  const cost =
    (Math.max(0, promptTokens) / 1_000_000) * GLM_PRICE_INPUT_RUB_PER_M +
    (Math.max(0, completionTokens) / 1_000_000) * GLM_PRICE_OUTPUT_RUB_PER_M;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

async function numberSetting(env: Env, key: string, fallback: number): Promise<number> {
  const raw = await getSetting(env.DB, key, "").catch(() => "");
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export async function glmBudgetState(env: Env): Promise<GlmBudgetState> {
  const limit = Math.max(1, Math.floor(await numberSetting(env, "glm_daily_limit", GLM_DEFAULT_DAILY_LIMIT)));
  const monthlyBudget = await numberSetting(env, "glm_monthly_budget_rub", GLM_DEFAULT_MONTHLY_BUDGET_RUB);
  const today = await env.DB.prepare(
    `SELECT COUNT(*) AS requests,
            COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
            COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
            COALESCE(SUM(cost_rub), 0) AS cost_rub
       FROM glm_calls
      WHERE date(created_at) = date('now')`,
  ).first<GlmUsage>();
  const month = await env.DB.prepare(
    `SELECT COALESCE(SUM(cost_rub), 0) AS cost_rub
       FROM glm_calls
      WHERE strftime('%Y-%m', created_at) = strftime('%Y-%m', 'now')`,
  ).first<{ cost_rub: number }>();
  const used = Number(today?.requests || 0);
  const remaining = Math.max(0, limit - used);
  // Low-water mark: 20% of the daily cap, at least 2 and at most 10 calls.
  const lowThreshold = Math.min(10, Math.max(2, Math.ceil(limit * 0.2)));
  const monthCost = Number(month?.cost_rub || 0);
  return {
    used,
    limit,
    remaining,
    low: remaining <= lowThreshold,
    low_threshold: lowThreshold,
    prompt_tokens: Number(today?.prompt_tokens || 0),
    completion_tokens: Number(today?.completion_tokens || 0),
    cost_rub: Number(today?.cost_rub || 0),
    month_cost_rub: monthCost,
    monthly_budget_rub: monthlyBudget,
    month_remaining_rub: Math.max(0, monthlyBudget - monthCost),
  };
}

export function formatGlmBudget(state: GlmBudgetState): string {
  return (
    `GLM-5.3 сегодня: запросов ${state.used}/${state.limit}, осталось ${state.remaining}; ` +
    `токены ${state.prompt_tokens} вх / ${state.completion_tokens} исх; ` +
    `≈ ${state.cost_rub.toFixed(2)} ₽ за сегодня, ${state.month_cost_rub.toFixed(2)} ₽ за месяц ` +
    `(лимит месяца ${state.monthly_budget_rub} ₽, осталось ${state.month_remaining_rub.toFixed(2)} ₽)`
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

async function maybeAlertLow(env: Env): Promise<void> {
  try {
    const state = await glmBudgetState(env);
    const day = new Date().toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    const dailyAlerted = await getSetting(env.DB, "glm_low_alert_day", "");
    if (state.low && dailyAlerted !== day) {
      await setSetting(env.DB, "glm_low_alert_day", day);
      await sendTelegramText(
        env,
        `⚠️ <b>GLM: запросы заканчиваются</b>\n` +
          `Осталось <b>${state.remaining}</b> из ${state.limit} запросов на сегодня (порог ${state.low_threshold}).\n` +
          `Потрачено сегодня ≈ ${state.cost_rub.toFixed(2)} ₽, за месяц ≈ ${state.month_cost_rub.toFixed(2)} ₽.\n` +
          `Когда дневной лимит закончится, автоулучшения и фоновые проверки GLM остановятся, Groq продолжит живое одобрение сигналов. ` +
          `При необходимости пополните баланс RouterAI; лимит можно изменить в настройках (glm_daily_limit).`,
      );
    }
    const budget = state.monthly_budget_rub;
    const budgetLow = state.month_remaining_rub <= Math.max(50, budget * 0.2);
    const budgetAlerted = await getSetting(env.DB, "glm_budget_alert_month", "");
    if (budgetLow && budgetAlerted !== month) {
      await setSetting(env.DB, "glm_budget_alert_month", month);
      await sendTelegramText(
        env,
        `⚠️ <b>GLM: месячный бюджет почти израсходован</b>\n` +
          `Потрачено ≈ ${state.month_cost_rub.toFixed(2)} ₽ из ${budget.toFixed(2)} ₽, осталось ${state.month_remaining_rub.toFixed(2)} ₽.\n` +
          `Пора пополнить баланс RouterAI.`,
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
}

/** Persist one RouterAI/GLM HTTP attempt and fire the low-budget Telegram alert once per day. */
export async function recordGlmCall(env: Env, input: GlmCallInput): Promise<number> {
  const provider = input.provider || "routerai";
  const promptTokens = Math.max(0, Math.round(Number(input.prompt_tokens || 0)));
  const completionTokens = Math.max(0, Math.round(Number(input.completion_tokens || 0)));
  const cost = provider === "routerai" ? glmCostRub(promptTokens, completionTokens) : 0;
  try {
    await env.DB.prepare(
      `INSERT INTO glm_calls (purpose, bot_id, provider, model, prompt_tokens, completion_tokens, cost_rub, ok, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      )
      .run();
  } catch (error) {
    await logEvent(env, "warning", `GLM счётчик: запись не удалась (${error instanceof Error ? error.message : error})`.slice(0, 400), input.bot_id ?? null).catch(() => undefined);
  }
  await maybeAlertLow(env);
  return cost;
}
