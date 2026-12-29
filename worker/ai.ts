import { isAdaptiveEngine } from "./profiles";
import { noteSubrequests } from "./exchanges";
import { checkGlmBudget, estimateGlmWorstCaseRub, glmBudgetState, recordGlmCall } from "./glmBudget";
import type { Candle, Env, StrategyConfig, TradeSignal } from "./types";
import type { NewsDigest } from "./news";

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
// llama-3.3-70b-versatile was removed from Groq: keeping it in the fallback
// chain spent a request and a retry on a guaranteed "model does not exist".
const FALLBACK_MODELS = ["openai/gpt-oss-20b"];

interface Message {
  role: "system" | "user" | "assistant";
  content: string;
}

function groqModels(env: Env): string[] {
  const primary = env.GROQ_MODEL || "openai/gpt-oss-120b";
  const configured = env.GROQ_FALLBACK_MODELS
    ? env.GROQ_FALLBACK_MODELS.split(",").map((m) => m.trim()).filter(Boolean)
    : FALLBACK_MODELS;
  return Array.from(new Set([primary, ...configured])).slice(0, 3);
}

function retryableModelError(status: number, message: string): boolean {
  return (
    status === 429 ||
    status === 404 ||
    status >= 500 ||
    /rate limit|quota|decommission|does not exist|model/i.test(message)
  );
}

export async function groqChat(
  env: Env,
  messages: Message[],
  options: { json?: boolean; temperature?: number; maxTokens?: number } = {},
): Promise<string> {
  if (!env.GROQ_API_KEY) throw new Error("GROQ_API_KEY не настроен");
  const models = groqModels(env);
  let lastError: Error | null = null;

  for (let index = 0; index < models.length; index += 1) {
    const model = models[index];
    noteSubrequests(1);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    let response: Response;
    let data: any = null;
    try {
      response = await fetch(GROQ_URL, {
        method: "POST",
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${env.GROQ_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages,
          temperature: options.temperature ?? 0.3,
          max_tokens: options.maxTokens ?? 900,
          ...(model.includes("gpt-oss") ? { reasoning_effort: "low" } : {}),
          ...(options.json ? { response_format: { type: "json_object" } } : {}),
        }),
      });
      data = await response.json().catch(() => null);
    } catch (cause) {
      lastError = new Error(
        cause instanceof Error && cause.name === "AbortError"
          ? "Groq не ответил за 20 секунд"
          : cause instanceof Error
            ? cause.message
            : String(cause),
      );
      if (index < models.length - 1) continue;
      throw lastError;
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const message = data?.error?.message || `Groq HTTP ${response.status}`;
      lastError = new Error(message);
      if (index < models.length - 1 && retryableModelError(response.status, message)) continue;
      throw lastError;
    }
    const content = data?.choices?.[0]?.message?.content;
    if (!content) {
      lastError = new Error("Groq вернул пустой ответ");
      if (index < models.length - 1) continue;
      throw lastError;
    }
    return content as string;
  }
  throw lastError ?? new Error("Groq недоступен");
}

export interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

interface ChatOptions {
  json?: boolean;
  temperature?: number;
  maxTokens?: number;
  /** Accounting label for glm_calls (improvement, signal_review, pending_check, …). */
  purpose?: string;
  botId?: number | null;
  /** When false, the daily GLM request cap is not enforced (default: enforced). */
  ignoreBudget?: boolean;
  /** Reasoning effort override for GLM (low | medium | high); defaults to ROUTERAI_REASONING. */
  reasoning?: string;
}

/** Provider/model used by the self-improvement loop (read-only diagnostics). */
export function selfImproveInfo(env: Env): {
  provider: "routerai" | "groq";
  model: string;
  base_url: string | null;
  reasoning: string | null;
  fallback_model: string;
} {
  const groqModel = env.GROQ_MODEL || "openai/gpt-oss-120b";
  if (env.ROUTERAI_API_KEY) {
    return {
      provider: "routerai",
      model: env.ROUTERAI_MODEL || "z-ai/glm-5.3",
      base_url: (env.ROUTERAI_BASE_URL || "https://routerai.ru/api/v1").replace(/\/+$/, ""),
      reasoning: env.ROUTERAI_REASONING || "low",
      fallback_model: groqModel,
    };
  }
  return { provider: "groq", model: groqModel, base_url: null, reasoning: null, fallback_model: groqModel };
}

export function selfImproveModel(env: Env): string {
  return selfImproveInfo(env).model;
}

export interface RouterAiReply {
  content: string;
  model: string;
  usage: ChatUsage;
  finish_reason: string | null;
  attempts: number;
}

function parseUsage(data: any): ChatUsage {
  const prompt = Number(data?.usage?.prompt_tokens ?? data?.usage?.input_tokens ?? 0) || 0;
  const completion = Number(data?.usage?.completion_tokens ?? data?.usage?.output_tokens ?? 0) || 0;
  const total = Number(data?.usage?.total_tokens ?? prompt + completion) || prompt + completion;
  return { prompt_tokens: Math.max(0, prompt), completion_tokens: Math.max(0, completion), total_tokens: Math.max(0, total) };
}

/**
 * RouterAI (OpenAI-compatible) chat call used by the self-improvement loop.
 * GLM-5.3 always thinks; reasoning effort is chosen per task (options.reasoning,
 * default ROUTERAI_REASONING/low): strategy improvements use medium for deep
 * analysis of slices/shadow trades, batch signal reviews stay low (cheaper).
 * Budget is checked BEFORE every network call using the worst-case cost
 * (estimated prompt + full max_tokens) and the monthly reserve.
 * Retries: at most ONE explicit retry, and only for a concrete failure
 * (network/5xx/429, JSON-mode rejection, empty reply, or truncation with
 * finish_reason=length — then with a larger max_tokens). Every attempt is
 * recorded in glm_calls with finish_reason and max_tokens.
 */
export async function routerAiChatDetailed(
  env: Env,
  messages: Message[],
  options: ChatOptions = {},
): Promise<RouterAiReply> {
  if (!env.ROUTERAI_API_KEY) throw new Error("ROUTERAI_API_KEY не настроен");
  const base = (env.ROUTERAI_BASE_URL || "https://routerai.ru/api/v1").replace(/\/+$/, "");
  const model = env.ROUTERAI_MODEL || "z-ai/glm-5.3";
  const reasoning = options.reasoning ?? env.ROUTERAI_REASONING ?? "low";
  const sendReasoning =
    Boolean(reasoning) && (model.includes("glm") || Boolean(env.ROUTERAI_REASONING) || Boolean(options.reasoning));
  const purpose = options.purpose || "other";
  let withJson = Boolean(options.json);
  let maxTokens = Math.max(1, Math.floor(Number(options.maxTokens) || 900));
  let lastError: Error | null = null;
  let retried = false;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (!options.ignoreBudget) {
      const check = await checkGlmBudget(env, { purpose, messages, maxTokens });
      if (!check.ok) throw new Error(check.reason || "GLM-бюджет исчерпан");
    }
    const estimatedRub = estimateGlmWorstCaseRub(messages, maxTokens).rub;
    noteSubrequests(1);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 35_000);
    let response: Response;
    let data: any = null;
    try {
      response = await fetch(`${base}/chat/completions`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${env.ROUTERAI_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages,
          temperature: options.temperature ?? 0.3,
          max_tokens: maxTokens,
          ...(sendReasoning ? { reasoning_effort: reasoning } : {}),
          ...(withJson ? { response_format: { type: "json_object" } } : {}),
        }),
      });
      data = await response.json().catch(() => null);
    } catch (cause) {
      const message =
        cause instanceof Error && cause.name === "AbortError"
          ? "RouterAI не ответил за 35 секунд"
          : cause instanceof Error
            ? cause.message
            : String(cause);
      lastError = new Error(message);
      await recordGlmCall(env, {
        purpose,
        bot_id: options.botId ?? null,
        model,
        ok: false,
        error: message,
        max_tokens: maxTokens,
        estimated_rub: estimatedRub,
      });
      if (!retried && attempt < 2) {
        retried = true;
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const message = data?.error?.message || `RouterAI HTTP ${response.status}`;
      lastError = new Error(message);
      await recordGlmCall(env, {
        purpose,
        bot_id: options.botId ?? null,
        model,
        ok: false,
        error: message,
        max_tokens: maxTokens,
        estimated_rub: estimatedRub,
      });
      if (!retried && attempt < 2) {
        // JSON mode rejected by the provider: retry once as plain text.
        if (withJson && response.status === 400 && /response.?format|json/i.test(message)) {
          retried = true;
          withJson = false;
          continue;
        }
        // Explicit transient server/rate error: one retry only.
        if (response.status === 429 || response.status >= 500) {
          retried = true;
          continue;
        }
      }
      throw lastError;
    }

    const choice = data?.choices?.[0];
    const content = choice?.message?.content;
    const finishReason: string | null = choice?.finish_reason ? String(choice.finish_reason) : null;
    const usage = parseUsage(data);

    if (!content) {
      lastError = new Error("RouterAI вернул пустой ответ");
      await recordGlmCall(env, {
        purpose,
        bot_id: options.botId ?? null,
        model,
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        ok: false,
        error: lastError.message,
        finish_reason: finishReason,
        max_tokens: maxTokens,
        estimated_rub: estimatedRub,
      });
      if (!retried && attempt < 2) {
        retried = true;
        continue;
      }
      throw lastError;
    }

    if (finishReason === "length") {
      // The answer was cut off by max_tokens (money for these tokens is already
      // spent). Never retry blindly with the same limit: one retry with room.
      lastError = new Error("GLM обрезал ответ по лимиту max_tokens (finish_reason=length)");
      await recordGlmCall(env, {
        purpose,
        bot_id: options.botId ?? null,
        model,
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        ok: false,
        error: lastError.message,
        finish_reason: finishReason,
        max_tokens: maxTokens,
        estimated_rub: estimatedRub,
      });
      if (!retried && attempt < 2) {
        retried = true;
        maxTokens = Math.min(8192, Math.max(maxTokens * 2, 1024));
        continue;
      }
      throw lastError;
    }

    await recordGlmCall(env, {
      purpose,
      bot_id: options.botId ?? null,
      model,
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      ok: true,
      finish_reason: finishReason,
      max_tokens: maxTokens,
      estimated_rub: estimatedRub,
    });
    return { content: content as string, model, usage, finish_reason: finishReason, attempts: attempt };
  }
  throw lastError ?? new Error("RouterAI недоступен");
}

export async function routerAiChat(
  env: Env,
  messages: Message[],
  options: ChatOptions = {},
): Promise<string> {
  const reply = await routerAiChatDetailed(env, messages, options);
  return reply.content;
}

/**
 * Self-improvement chat: RouterAI/GLM-5.3 first, Groq as a safety fallback.
 * Returns the model that actually answered so bot_analyses.model is honest.
 */
export async function selfImproveChat(
  env: Env,
  messages: Message[],
  options: ChatOptions = {},
): Promise<{ content: string; model: string; provider: "routerai" | "groq"; usage: ChatUsage }> {
  if (env.ROUTERAI_API_KEY) {
    const model = env.ROUTERAI_MODEL || "z-ai/glm-5.3";
    try {
      const reply = await routerAiChatDetailed(env, messages, options);
      return { content: reply.content, model: reply.model, provider: "routerai", usage: reply.usage };
    } catch (error) {
      console.warn("RouterAI failed for self-improvement, falling back to Groq:", error instanceof Error ? error.message : String(error));
    }
  }
  const content = await groqChat(env, messages, options);
  return {
    content,
    model: env.GROQ_MODEL || "openai/gpt-oss-120b",
    provider: "groq",
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

/**
 * Pull the first JSON object out of a model reply. Models wrap JSON in prose,
 * fences or trailing commentary even in json_object mode; a strict parse then
 * fails and the whole verdict is lost. Returns null when nothing parses.
 */
export function parseJsonObject<T = any>(text: string): T | null {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    // fall through: find the outermost {...} and try that
  }
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(trimmed.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

export interface AiVerdict {
  action: "buy" | "sell" | "hold";
  confidence: number;
  reason: string;
  available: boolean;
  /** Id of the lesson that blocked the entry, when a lesson was the reason. */
  lesson_index?: number | null;
  /** Named red flags the model found (empty when the setup is clean). */
  flags?: string[];
  /** Setup quality 0…1 as the model sees it, independent of the red flags. */
  quality?: number;
}

const VERDICT_CACHE_TTL_MS = 10 * 60_000;
const verdictCache = new Map<string, { at: number; verdict: AiVerdict }>();

function hashString(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${value.length}:${(hash >>> 0).toString(16)}`;
}

/** The model's own track record, so it can calibrate instead of guessing. */
export interface AiTrackRecord {
  /** Closed trades the AI approved. */
  approved_closed: number;
  approved_wins: number;
  /** Rejected setups we later re-priced: how many went up more than 2 % within 24 h. */
  rejected_checked: number;
  rejected_missed: number;
}

export interface MarketContext {
  /** Last N closes of COMPLETED bars, oldest first — the shape of the move, not just its endpoint. */
  closes: number[];
  /** Last N volumes of completed bars relative to their 20-bar mean. */
  volume_rel: number[];
  /** Where the price sits in the 24-bar high/low range, 0 = at the low, 1 = at the high. */
  range_position: number | null;
  /** Price change over the last 1 / 4 / 24 completed bars, %. */
  change_pct: { bar1: number | null; bar4: number | null; bar24: number | null };
  /** RSI 3 bars ago → now: cooling or heating. */
  rsi_trend: number | null;
  /** Distance from the fast EMA, % (positive = above). */
  ema_distance_pct: number | null;
  /** Consecutive bars the fast EMA has been above the slow one (0 = not above). */
  ema_up_bars: number;
  /** 24-bar high/low. */
  high24: number | null;
  low24: number | null;
}

export interface SignalContext {
  market: MarketContext;
  track: AiTrackRecord | null;
  /** Higher-timeframe direction when the engine has it: "up" | "down" | "flat". */
  higher_trend?: "up" | "down" | "flat" | null;
  /** Open positions of this bot right now (symbol + unrealised %). */
  open_positions?: Array<{ symbol: string; pnl_pct: number | null }>;
  /** Cached news digest (headline-level analysis, not a price forecast). */
  news?: NewsDigest | null;
}

const RED_FLAGS = [
  "chasing — цена >3 % ВЫШЕ быстрой EMA или у 24-барного максимума (range_position ≥ 0.95). Цена ниже EMA — не chasing",
  "falling_knife — падение ускоряется (RSI падает, 3+ красных свечи, цена ниже обеих EMA)",
  "no_trend — быстрая EMA ниже медленной без разворота (RSI < 45, MACD < 0)",
  "exhaustion — RSI > 72 или верхняя полоса Боллинджера после резкого роста",
  "volume_dry — объём ниже среднего при росте цены",
  "bad_rr — стоп дальше тейка (награда/риск < 1) или стоп внутри шума (< 0.5 ATR)",
  "news_risk — в новостном фоне есть явное негативное событие по монете/рынку",
  "lesson — сетап нарушает урок из списка",
] as const;

const KNOWN_FLAGS = new Set(["chasing", "falling_knife", "no_trend", "exhaustion", "volume_dry", "bad_rr", "news_risk", "lesson"]);

/**
 * Verify model-provided red flags against the numbers the model was given.
 * The model occasionally invents a direction (e.g. calls a coin 25 % BELOW
 * its EMA "chasing") or misreads a strategy's R:R. A flag that the numbers do
 * not support is dropped before it can veto a valid setup.
 */
export function cleanAiFlags(
  rawFlags: string[],
  signal: TradeSignal,
  config: StrategyConfig,
  market: MarketContext | null,
  news: NewsDigest | null = null,
): { flags: string[]; removed: string[] } {
  const flags: string[] = [];
  const removed: string[] = [];
  for (const raw of rawFlags) {
    const name = String(raw).trim().toLowerCase().match(/^[a-z_]+/)?.[0] ?? "";
    if (!KNOWN_FLAGS.has(name) || flags.includes(name)) continue;
    let keep = true;
    if (name === "volume_dry" && isAdaptiveEngine(config)) {
      // AdaptiveTrend has no volume condition — don't veto on an unused indicator.
      keep = false;
    } else if (name === "news_risk") {
      // The flag is only valid when the cached digest really carries a
      // negative/high-impact headline; otherwise the model invented it.
      const relevant = Boolean(
        news && (news.risk >= 0.5 || news.events.some((e) => e.impact === "high" || e.direction === "bearish")),
      );
      if (!relevant) keep = false;
    } else if (name === "chasing" && market) {
      const emaDist = market.ema_distance_pct;
      const nearHigh = market.range_position !== null && market.range_position >= 0.95;
      const aboveEma = emaDist !== null && emaDist > 3;
      // Only drop when we have the EMA distance and it clearly contradicts the flag.
      if (emaDist !== null && !aboveEma && !nearHigh) keep = false;
    } else if (name === "bad_rr") {
      const entry = Number(signal.entry);
      const stop = Number(signal.stop_loss);
      const target = Number(signal.take_profit);
      if (Number.isFinite(entry) && entry > 0 && Number.isFinite(stop) && Number.isFinite(target)) {
        const stopDist = Math.abs(entry - stop);
        const targetDist = Math.abs(target - entry);
        const atr = Number(signal.features?.atr ?? signal.features?.atr4h);
        const insideNoise = Number.isFinite(atr) && atr > 0 && stopDist < 0.5 * atr;
        // Keep bad_rr only when reward < risk or the stop really sits inside noise.
        if (!insideNoise && stopDist > 0 && targetDist / stopDist >= 1) keep = false;
      }
    }
    if (keep) flags.push(name);
    else removed.push(name);
  }
  return { flags, removed };
}

export async function aiConfirmSignal(
  env: Env,
  signal: TradeSignal,
  config: StrategyConfig,
  lessons: string[] = [],
  context?: SignalContext,
): Promise<AiVerdict> {
  const features = {
    symbol: signal.symbol,
    timeframe: config.timeframe,
    side: signal.side,
    entry: signal.entry,
    stop_loss: signal.stop_loss,
    take_profit: signal.take_profit,
    stop_pct: signal.features.stop_pct,
    target_pct: signal.features.target_pct,
    technical_score: signal.score,
    technical_confidence: signal.confidence,
    indicators: signal.features,
  };

  // Lessons are rules the user approved after reviewing the bot's losing
  // trades. They are part of the filter's rulebook, not a hint: a setup that
  // violates one must be held, and the verdict must name the lesson.
  const lessonBlock = lessons.length
    ? "\n\nУРОКИ (обязательные правила из разбора прошлых убыточных сделок этого бота):\n" +
      lessons.map((text, i) => `${i + 1}. ${text}`).join("\n") +
      "\nЕсли сетап нарушает хотя бы один урок — action=\"hold\", flag=\"lesson\", а в reason укажи «Урок №N: …»."
    : "";

  const trackBlock = context?.track && context.track.approved_closed + context.track.rejected_checked > 0
    ? "\n\nТВОЯ СТАТИСТИКА по этому боту (учись на ней):\n" +
      `Одобрено сделок: ${context.track.approved_closed}, из них в плюс: ${context.track.approved_wins}` +
      (context.track.approved_closed
        ? ` (${Math.round((context.track.approved_wins / context.track.approved_closed) * 100)} %)`
        : "") +
      `. Отклонено сетапов с известным исходом: ${context.track.rejected_checked}, из них ушли вверх > 2 %: ${context.track.rejected_missed}` +
      (context.track.rejected_checked
        ? ` (${Math.round((context.track.rejected_missed / context.track.rejected_checked) * 100)} %)`
        : "") +
      ".\nЕсли отклонённые часто уходят вверх — ты слишком строг, не ищи красные флаги там, где их нет. " +
      "Если одобренные часто в минус — ты слишком мягок, проверяй флаги внимательнее."
    : "";

  const marketBlock = context?.market
    ? "\n\nРЫНОЧНЫЙ КОНТЕКСТ (последние ЗАКРЫТЫЕ бары, старые → новые; текущая цена — в поле price сетапа, объём — только по закрытым барам):\n" + JSON.stringify(context.market)
    : "";

  const higherBlock = context?.higher_trend
    ? `\n\nСТАРШИЙ ТРЕНД (4h): ${context.higher_trend === "up" ? "вверх — покупки по тренду" : context.higher_trend === "down" ? "вниз — покупка против тренда, это само по себе красный флаг no_trend" : "боковик — работаем от уровней, тейки короче"}.`
    : "";

  const positionsBlock = context?.open_positions?.length
    ? `\n\nУЖЕ ОТКРЫТО у этого бота: ${context.open_positions.map((p) => `${p.symbol} ${p.pnl_pct != null ? (p.pnl_pct >= 0 ? "+" : "") + p.pnl_pct.toFixed(1) + " %" : ""}`).join(", ")}. Дублировать символ или докупать в минусовую позицию — флаг.`
    : "";

  const newsBlock = context?.news
    ? "\n\nНОВОСТНОЙ ФОН (кэш заголовков, не прогноз; время UTC):\n" +
      `Тон рынка: ${context.news.sentiment}, риск ${context.news.risk.toFixed(2)}/1.00.${context.news.summary ? ` ${context.news.summary}` : ""}` +
      (context.news.events.length
        ? "\nСобытия:\n" +
          context.news.events
            .slice(0, 3)
            .map(
              (e) =>
                `- [${e.impact}/${e.direction}] ${e.title.slice(0, 140)} (${e.source}, ` +
                `${new Date(e.published_at).toISOString().slice(0, 16).replace("T", " ")} UTC; ${e.assets.join(",") || "MARKET"})` +
                (e.effect ? ` — ${e.effect}` : ""),
            )
            .join("\n")
        : "") +
      "\nИспользуй фон только как дополнительный риск: флаг news_risk допустим лишь при явном негативном событии из списка, " +
      "относящемся к этой монете или ко всему рынку. Подробности не выдумывай."
    : "";

  const messages: Message[] = [
    {
      role: "system",
      content:
        "Ты риск-аналитик спотового крипто-бота (только спот, без плеча и шортов). Стратегия уже нашла сетап — " +
        "найди КОНКРЕТНУЮ причину, по которой в него нельзя входить. Нет такой причины — одобряй; сомнение без флага не причина для отказа.\n\n" +
        "КРАСНЫЕ ФЛАГИ (единственные причины для hold):\n" +
        RED_FLAGS.map((f, i) => `${i + 1}. ${f}`).join("\n") +
        (isAdaptiveEngine(config) ? "\nДля AdaptiveTrend volume_dry не применять." : "") +
        "\n\nШКАЛА action:\n" +
        "• buy — флагов нет или один слабый (не lesson/bad_rr); confidence = качество сетапа 0.5…0.85.\n" +
        "• hold — есть явный флаг; confidence = его серьёзность 0.5…0.85; в reason назови флаг и число.\n" +
        "• sell — только при явном развороте вниз на старшем ТФ. Редко.\n\n" +
        "Опирайся на числа из контекста, не выдумывай. reason — 1–2 предложения на русском с числами. " +
        "Верни СТРОГО один JSON без текста вокруг:\n" +
        '{"action":"buy"|"hold"|"sell","confidence":0.0-0.85,"quality":0.0-1.0,"flags":["имя_флага"],"reason":"…"}' +
        lessonBlock + trackBlock + higherBlock + positionsBlock + newsBlock,
    },
    { role: "user", content: JSON.stringify({ setup: features, market: context?.market ?? null }) },
  ];
  const cacheKey = hashString(JSON.stringify(messages));
  const cached = verdictCache.get(cacheKey);
  if (cached && Date.now() - cached.at < VERDICT_CACHE_TTL_MS) {
    return { ...cached.verdict };
  }
  try {
    let content: string;
    // Reasoning models (gpt-oss) spend part of max_tokens on hidden
    // reasoning; 320 was too tight and truncated the JSON on some setups.
    // The first call stays small, retries get enough room for reasoning+JSON.
    try {
      content = await groqChat(env, messages, { json: true, temperature: 0.2, maxTokens: 450 });
    } catch (first) {
      // Groq rejects a reply it cannot parse as JSON ("Failed to generate
      // JSON") before we ever see it. One retry in plain text mode, where we
      // extract the object ourselves, recovers most of those.
      const msg = first instanceof Error ? first.message : String(first);
      if (!/json/i.test(msg)) throw first;
      content = await groqChat(env, messages, { json: false, temperature: 0.1, maxTokens: 900 });
    }
    let parsed = parseJsonObject<any>(content);
    if (!parsed) {
      // A model can answer in prose even in json mode ("ИИ вернул ответ без
      // JSON" wasted the setup until the next tick). One plain-text retry lets
      // parseJsonObject pull the object out; costs one request, not the window.
      content = await groqChat(env, messages, { json: false, temperature: 0.1, maxTokens: 900 });
      parsed = parseJsonObject<any>(content);
    }
    if (!parsed) throw new Error("ИИ вернул ответ без JSON");
    let action: string = ["buy", "sell", "hold"].includes(parsed.action) ? parsed.action : "hold";
    let reason = String(parsed.reason || "").slice(0, 400);
    let confidence = Math.max(0, Math.min(Number(parsed.confidence) || 0, 0.85));
    const rawFlags = Array.isArray(parsed.flags) ? parsed.flags.map(String).slice(0, 6) : [];
    const { flags, removed } = cleanAiFlags(rawFlags, signal, config, context?.market ?? null, context?.news ?? null);
    const quality = Number.isFinite(Number(parsed.quality)) ? Math.max(0, Math.min(1, Number(parsed.quality))) : undefined;
    // The model wanted hold solely because of flags the numbers contradict:
    // approve the setup instead of recording a phantom veto.
    if (action === "hold" && removed.length > 0 && flags.length === 0) {
      action = "buy";
      confidence = Math.max(0.5, Math.min(0.85, quality ?? 0.6));
      reason = `Флаги (${removed.join(", ")}) не подтверждены числами — сетап одобрен. ${reason}`.slice(0, 400);
    }
    const lessonMatch = reason.match(/урок\s*№?\s*(\d+)/i);
    const lessonIndex = lessonMatch ? Number(lessonMatch[1]) : null;
    const verdict: AiVerdict = {
      action: action as AiVerdict["action"],
      confidence,
      reason,
      available: true,
      lesson_index: lessonIndex && lessonIndex >= 1 && lessonIndex <= lessons.length ? lessonIndex : null,
      flags,
      quality,
    };
    if (verdictCache.size >= 100) {
      const cutoff = Date.now() - VERDICT_CACHE_TTL_MS;
      for (const [key, entry] of verdictCache) {
        if (entry.at < cutoff) verdictCache.delete(key);
      }
    }
    verdictCache.set(cacheKey, { at: Date.now(), verdict });
    return { ...verdict };
  } catch (error) {
    return {
      action: "hold",
      confidence: 0,
      reason: `ИИ недоступен: ${error instanceof Error ? error.message : "ошибка"}`,
      available: false,
    };
  }
}

/**
 * Market context for the AI: the shape of the last bars, not just the last
 * values. Pure function over candles so the engine and the test endpoint
 * build it the same way.
 *
 * `lastBarForming` (default true — every live fetch from a venue ends with the
 * bar that is still being built, stamped with its open time): that bar is
 * dropped, so the model only ever sees completed bars. Otherwise a 3-minute-old
 * bar shows up as "volume 0.13× of average" and the model vetoes the setup for
 * `volume_dry` — which is exactly how the first two experiment signals were
 * rejected on 2026-12-06 00:03 UTC. The current price is already in the
 * signal's features; the context describes what has actually closed.
 */
export function buildMarketContext(candles: Candle[], features: Record<string, unknown>, lastBarForming = true): MarketContext {
  const N = 12;
  const bars = lastBarForming && candles.length > N + 2 ? candles.slice(0, -1) : candles;
  const tail = bars.slice(-N);
  const closes = tail.map((c) => round(c.close));
  const lookback = bars.slice(-N - 20, -N);
  const avgVol = lookback.length ? lookback.reduce((s, c) => s + c.volume, 0) / lookback.length : 0;
  const volume_rel = tail.map((c) => (avgVol > 0 ? Math.round((c.volume / avgVol) * 100) / 100 : 1));

  const win = bars.slice(-24);
  const high24 = win.length ? Math.max(...win.map((c) => c.high)) : null;
  const low24 = win.length ? Math.min(...win.map((c) => c.low)) : null;
  const price = bars[bars.length - 1]?.close ?? null;
  const range_position =
    price !== null && high24 !== null && low24 !== null && high24 > low24
      ? Math.round(((price - low24) / (high24 - low24)) * 100) / 100
      : null;

  const pct = (back: number): number | null => {
    const i = bars.length - 1 - back;
    if (i < 0 || !bars[i] || price === null) return null;
    return Math.round(((price - bars[i].close) / bars[i].close) * 10000) / 100;
  };

  const rsiNow = typeof features.rsi === "number" ? features.rsi : null;
  let rsi_trend: number | null = null;
  if (rsiNow !== null && bars.length > 20) {
    // Cheap proxy: RSI of the series 3 bars ago, computed from the same closes.
    const past = bars.slice(0, -3).map((c) => c.close);
    const pastRsi = lastRsi(past, 14);
    if (pastRsi !== null) rsi_trend = Math.round((rsiNow - pastRsi) * 10) / 10;
  }

  const fast = typeof features.emaFast === "number" ? features.emaFast : null;
  const ema_distance_pct = fast && price !== null ? Math.round(((price - fast) / fast) * 10000) / 100 : null;

  // How many consecutive bars the fast EMA has been above the slow one.
  let ema_up_bars = 0;
  const slow = typeof features.emaSlow === "number" ? features.emaSlow : null;
  if (fast !== null && slow !== null && fast > slow) {
    const closesAll = bars.map((c) => c.close);
    const f = emaSeries(closesAll, 12);
    const s = emaSeries(closesAll, 26);
    for (let i = f.length - 1; i >= 0 && f[i] !== null && s[i] !== null && (f[i] as number) > (s[i] as number); i -= 1) ema_up_bars += 1;
  }

  return {
    closes,
    volume_rel,
    range_position,
    change_pct: { bar1: pct(1), bar4: pct(4), bar24: pct(24) },
    rsi_trend,
    ema_distance_pct,
    ema_up_bars,
    high24: high24 !== null ? round(high24) : null,
    low24: low24 !== null ? round(low24) : null,
  };
}

function round(v: number, digits = 6): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function emaSeries(values: number[], period: number): (number | null)[] {
  const k = 2 / (period + 1);
  const out: (number | null)[] = [];
  let e: number | null = null;
  for (let i = 0; i < values.length; i += 1) {
    if (i < period - 1) {
      out.push(null);
      continue;
    }
    if (e === null) {
      e = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
    } else {
      e = values[i] * k + e * (1 - k);
    }
    out.push(e);
  }
  return out;
}

function lastRsi(values: number[], period: number): number | null {
  if (values.length < period + 1) return null;
  let gains = 0;
  let losses = 0;
  for (let i = values.length - period; i < values.length; i += 1) {
    const d = values[i] - values[i - 1];
    if (d >= 0) gains += d;
    else losses -= d;
  }
  if (gains + losses === 0) return 50;
  const rs = losses === 0 ? 100 : gains / losses;
  return 100 - 100 / (1 + rs);
}

export async function aiChat(env: Env, question: string, context?: string): Promise<string> {
  const system =
    "Ты — ИИ-аналитик спотового крипто-трейдинга внутри торгового терминала. " +
    "Отвечай по-русски, кратко и по делу. Только спот: никакого плеча, маржи, фьючерсов и шортов. " +
    "Не давай гарантий доходности и напоминай о рисках, когда уместно. " +
    "Если данных не хватает — так и скажи и предложи, какие данные нужны. " +
    "Можно использовать markdown: списки, короткие таблицы. " +
    "Если пользователь спрашивает про конкретную монету — сначала найди её актуальные данные (цена, RSI, объём, EMA) и только потом давай анализ.";

  const messages: Message[] = [{ role: "system", content: system }];
  if (context) {
    messages.push({
      role: "system",
      content: `Контекст терминала (актуальные данные):\n${context}`,
    });
  }
  messages.push({ role: "user", content: question });

  return groqChat(env, messages, { temperature: 0.4, maxTokens: 1200 });
}

export async function aiMarketAnalysis(
  env: Env,
  symbol: string,
  timeframe: string,
  features: Record<string, unknown>,
): Promise<AiVerdict> {
  try {
    const content = await groqChat(
      env,
      [
        {
          role: "system",
          content:
            "Ты консервативный аналитик спотовой торговли. Верни СТРОГО JSON: " +
            "{\"action\":\"buy\"|\"sell\"|\"hold\",\"confidence\":0.0-1.0,\"reason\":\"на русском\"}. " +
            "Только спот. При слабых сигналах — hold.",
        },
        {
          role: "user",
          content: JSON.stringify({ symbol, timeframe, ...features }),
        },
      ],
      { json: true, temperature: 0.2, maxTokens: 300 },
    );
    const parsed = JSON.parse(content) as any;
    return {
      action: ["buy", "sell", "hold"].includes(parsed.action) ? parsed.action : "hold",
      confidence: Math.max(0, Math.min(Number(parsed.confidence) || 0, 0.85)),
      reason: String(parsed.reason || "").slice(0, 400),
      available: true,
    };
  } catch (error) {
    return {
      action: "hold",
      confidence: 0,
      reason: `ИИ недоступен: ${error instanceof Error ? error.message : "ошибка"}`,
      available: false,
    };
  }
}

export async function aiTechnicalAnalysis(
  env: Env,
  symbol: string,
  timeframe: string,
  candles: any[],
  indicators: Record<string, any>,
  config: StrategyConfig
): Promise<AiVerdict> {
  try {
    // Подготовляем данные для анализа
    const features = {
      symbol,
      timeframe,
      // Базовые рыночные данные
      currentPrice: candles[candles.length - 1]?.close || 0,
      priceChange24h: indicators.change24h || 0,
      volume24h: indicators.volume24h || 0,
      // Технические индикаторы
      emaFast: indicators.emaFast || null,
      emaSlow: indicators.emaSlow || null,
      rsi: indicators.rsi || null,
      macd: indicators.macd || null,
      bbUpper: indicators.bbUpper || null,
      bbLower: indicators.bbLower || null,
      bbMiddle: indicators.bbMiddle || null,
      atr: indicators.atr || null,
      volumeRatio: indicators.volumeRatio || null,
      // Стратегические метрики
      volatilitySignal: indicators.volatilitySignal || null,
      volumeSignal: indicators.volumeSignal || null,
      trendSignal: indicators.trendSignal || null,
      // Конфигурация стратегии
      strategyConfig: {
        entry: config.entry,
        exit: config.exit,
        risk: config.risk
      }
    };

    const content = await groqChat(
      env,
      [
        {
          role: "system",
          content:
            "Ты опытный технический аналитик криптовалютного трейдинга. " +
            "Проанализируй предоставленные технические данные и верни СТРОГО JSON: " +
            "{\"action\":\"buy\"|\"sell\"|\"hold\",\"confidence\":0.0-1.0,\"reason\":\"краткий анализ на русском\"}. " +
            "Учитывай все индикаторы, ищи подтверждения между ними. " +
            "При противоречивых сигналах выбирай hold. " +
            "Уровень уверенности должен отражать силу совпадения сигналов. " +
            "Максимум 0.9 для очень сильных сигналов.",
        },
        {
          role: "user",
          content: JSON.stringify(features),
        },
      ],
      { json: true, temperature: 0.1, maxTokens: 400 },
    );
    
    const parsed = JSON.parse(content) as any;
    return {
      action: ["buy", "sell", "hold"].includes(parsed.action) ? parsed.action : "hold",
      confidence: Math.max(0, Math.min(Number(parsed.confidence) || 0, 0.9)),
      reason: String(parsed.reason || "").slice(0, 500),
      available: true,
    };
  } catch (error) {
    return {
      action: "hold",
      confidence: 0,
      reason: `ИИ анализ недоступен: ${error instanceof Error ? error.message : "ошибка"}`,
      available: false,
    };
  }
}
