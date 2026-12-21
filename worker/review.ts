import { groqChat, parseJsonObject } from "./ai";
import { fetchCandles } from "./exchanges";
import { atrEma, bollinger, ema, last, macd, rsi, volumeRatio } from "./indicators";
import type { Candle, Env } from "./types";

/**
 * Post-trade review: the AI looks at one closed round-trip (buy → sell) with
 * everything the engine knew at entry and everything that happened until the
 * exit, then explains in Russian what went right, what went wrong and what to
 * change in the strategy. The result is stored in `trade_reviews` so the trade
 * card can show it without calling the model again.
 */

export interface TradeReview {
  id: number;
  trade_id: number;
  symbol: string;
  verdict: string | null;
  score: number | null;
  summary: string | null;
  mistakes: string[];
  fixes: string[];
  raw: string | null;
  model: string | null;
  created_at: string;
}

interface TradeRow {
  id: number;
  symbol: string;
  amount: number;
  price: number;
  cost: number | null;
  fee: number | null;
  mode: string | null;
  reason: string | null;
  stop_loss: number | null;
  take_profit: number | null;
  pnl: number | null;
  net_pnl: number | null;
  entry_trade_id: number | null;
  entry_fee: number | null;
  created_at: string;
  closed_at: string | null;
  bot_id: number | null;
  exchange_account_id: number | null;
  exchange: string | null;
  bot_name?: string | null;
  strategy_id?: number | null;
  strategy_name?: string | null;
  strategy_kind?: string | null;
  strategy_params?: string | null;
}

interface SignalRow {
  id: number;
  entry: number | null;
  stop_loss: number | null;
  take_profit: number | null;
  confidence: number | null;
  reason: string | null;
  status: string | null;
  created_at: string;
}

function parseDbTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const text = String(value).trim();
  const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text : `${text.replace(" ", "T")}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function round(value: number | null | undefined, digits = 6): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Compact per-bar view so the model sees the path without a 300-row dump. */
function summarizeBars(candles: Candle[], maxBars = 48): Array<Record<string, number | string>> {
  if (candles.length <= maxBars) {
    return candles.map((c) => ({
      t: new Date(c.ts).toISOString().slice(5, 16).replace("T", " "),
      o: round(c.open, 4) ?? 0,
      h: round(c.high, 4) ?? 0,
      l: round(c.low, 4) ?? 0,
      c: round(c.close, 4) ?? 0,
      v: round(c.volume, 2) ?? 0,
    }));
  }
  // Bucket into maxBars groups and keep OHLC + total volume per bucket.
  const size = Math.ceil(candles.length / maxBars);
  const out: Array<Record<string, number | string>> = [];
  for (let i = 0; i < candles.length; i += size) {
    const chunk = candles.slice(i, i + size);
    const first = chunk[0];
    const lastBar = chunk[chunk.length - 1];
    out.push({
      t: new Date(first.ts).toISOString().slice(5, 16).replace("T", " "),
      o: round(first.open, 4) ?? 0,
      h: round(Math.max(...chunk.map((c) => c.high)), 4) ?? 0,
      l: round(Math.min(...chunk.map((c) => c.low)), 4) ?? 0,
      c: round(lastBar.close, 4) ?? 0,
      v: round(chunk.reduce((sum, c) => sum + (c.volume || 0), 0), 2) ?? 0,
    });
  }
  return out;
}

/** Indicator snapshot at the bar of entry (what the strategy saw). */
function indicatorsAt(candles: Candle[], index: number) {
  const slice = candles.slice(0, index + 1);
  if (slice.length < 30) return null;
  const closes = slice.map((c) => c.close);
  const emaFast = last(ema(closes, 12));
  const emaSlow = last(ema(closes, 26));
  const rsiValue = last(rsi(closes, 14));
  const macdValue = macd(closes);
  const bb = bollinger(closes, 20, 2);
  const atrValue = last(atrEma(slice, 14));
  const price = closes[closes.length - 1];
  const bbUpper = last(bb.upper);
  const bbLower = last(bb.lower);
  const bbMiddle = last(bb.middle);
  const bbPosition =
    bbUpper !== null && bbLower !== null && bbUpper > bbLower ? (price - bbLower) / (bbUpper - bbLower) : null;
  const recent = slice.slice(-20);
  const high20 = Math.max(...recent.map((c) => c.high));
  const low20 = Math.min(...recent.map((c) => c.low));
  return {
    bar_time: new Date(slice[slice.length - 1].ts).toISOString().slice(5, 16).replace("T", " "),
    bar_close: round(price, 6),
    note: "Это последний ЗАКРЫТЫЙ бар перед входом; фактическая цена входа указана в trade.entry_price",
    ema_fast_12: round(emaFast, 6),
    ema_slow_26: round(emaSlow, 6),
    ema_trend: emaFast !== null && emaSlow !== null ? (emaFast > emaSlow ? "up" : "down") : null,
    rsi_14: round(rsiValue, 2),
    macd: round(last(macdValue.line), 6),
    macd_signal: round(last(macdValue.signal), 6),
    macd_hist: round(last(macdValue.histogram), 6),
    bb_upper: round(bbUpper, 6),
    bb_middle: round(bbMiddle, 6),
    bb_lower: round(bbLower, 6),
    bb_position_0_1: round(bbPosition, 3),
    atr_14: round(atrValue, 6),
    atr_pct: atrValue && price ? round((atrValue / price) * 100, 3) : null,
    volume_ratio_20: round(volumeRatio(slice, 20), 3),
    high_20: round(high20, 6),
    low_20: round(low20, 6),
    price_vs_high20_pct: high20 ? round(((price - high20) / high20) * 100, 2) : null,
  };
}

/** Max favourable / adverse excursion of the trade in % from entry. */
function excursions(
  candles: Candle[],
  entry: number,
  entryTime: number | null,
  exitTime: number | null,
  barSec = 3600,
) {
  // Bars are stamped with their open time: include the bar that contains the
  // entry (t <= entry < t + bar) and the one that contains the exit.
  const inTrade = candles.filter((c) => {
    const t = c.ts / 1000;
    const afterEntry = !entryTime || t + barSec > entryTime;
    const beforeExit = !exitTime || t <= exitTime;
    return afterEntry && beforeExit;
  });
  if (!inTrade.length || !entry) return null;
  const maxHigh = Math.max(...inTrade.map((c) => c.high));
  const minLow = Math.min(...inTrade.map((c) => c.low));
  // What the price did AFTER the exit (next 24 h). Without this the model
  // called every stop-out a "too tight stop", even when the coin kept falling:
  // a wider stop would only have lost more.
  const postBars = exitTime
    ? candles.filter((c) => {
        const t = c.ts / 1000;
        return t >= exitTime && t <= exitTime + 24 * 3600;
      })
    : [];
  const postHigh = postBars.length ? Math.max(...postBars.map((c) => c.high)) : null;
  const postLow = postBars.length ? Math.min(...postBars.map((c) => c.low)) : null;
  return {
    mfe_pct: round(((maxHigh - entry) / entry) * 100, 2),
    mae_pct: round(((minLow - entry) / entry) * 100, 2),
    max_high: round(maxHigh, 6),
    min_low: round(minLow, 6),
    post_exit_bars: postBars.length,
    post_exit_max_pct: postHigh !== null ? round(((postHigh - entry) / entry) * 100, 2) : null,
    post_exit_min_pct: postLow !== null ? round(((postLow - entry) / entry) * 100, 2) : null,
    post_exit_returned_to_entry: postHigh !== null ? postHigh >= entry : null,
  };
}

function parseJsonList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.map((item) => String(item).trim()).filter(Boolean);
    } catch {
      return value
        .split(/\n|;/)
        .map((item) => item.replace(/^[-*\d.)\s]+/, "").trim())
        .filter(Boolean);
    }
  }
  return [];
}

function rowToReview(row: any): TradeReview {
  return {
    id: row.id,
    trade_id: row.trade_id,
    symbol: row.symbol,
    verdict: row.verdict ?? null,
    score: row.score === null || row.score === undefined ? null : Number(row.score),
    summary: row.summary ?? null,
    mistakes: parseJsonList(row.mistakes),
    fixes: parseJsonList(row.fixes),
    raw: row.raw ?? null,
    model: row.model ?? null,
    created_at: row.created_at,
  };
}

export async function getTradeReview(env: Env, tradeId: number): Promise<TradeReview | null> {
  const row = await env.DB.prepare("SELECT * FROM trade_reviews WHERE trade_id = ?")
    .bind(tradeId)
    .first<any>();
  return row ? rowToReview(row) : null;
}

export async function loadClosedTrade(
  env: Env,
  tradeId: number,
): Promise<{ sell: TradeRow; buy: TradeRow | null } | null> {
  const sell = await env.DB.prepare(
    `SELECT t.*, b.name AS bot_name, b.strategy_id, st.name AS strategy_name, st.kind AS strategy_kind, st.params AS strategy_params
     FROM trades t
     LEFT JOIN bots b ON b.id = t.bot_id
     LEFT JOIN strategies st ON st.id = b.strategy_id
     WHERE t.id = ? AND t.side = 'sell'`,
  )
    .bind(tradeId)
    .first<TradeRow>();
  if (!sell) return null;
  const buy = sell.entry_trade_id
    ? await env.DB.prepare("SELECT * FROM trades WHERE id = ?").bind(sell.entry_trade_id).first<TradeRow>()
    : null;
  return { sell, buy };
}

/** The engine's signal that led to this buy: same bot + symbol, closest to the buy time. */
async function findEntrySignal(env: Env, buy: TradeRow | null, sell: TradeRow): Promise<SignalRow | null> {
  if (!buy) return null;
  // The buy trade carries the bot that opened the position; the sell may have
  // been written by a different bot watching the same pair (shared position).
  const botId = buy.bot_id ?? sell.bot_id ?? null;
  const buyTime = parseDbTime(buy.created_at);
  // No bot on the trade (manual entry, or a bot that was deleted): only a
  // bot-less signal may belong to it — never borrow another bot's signal.
  const botClause = botId === null ? "bot_id IS NULL" : "bot_id = ?";
  const row = await env.DB.prepare(
    `SELECT id, entry, stop_loss, take_profit, confidence, reason, status, created_at
     FROM signals
     WHERE symbol = ? AND side = 'buy' AND ${botClause}
       AND created_at <= datetime(?, '+2 minutes')
     ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(...(botId === null ? [sell.symbol, buy.created_at] : [sell.symbol, botId, buy.created_at]))
    .first<SignalRow>();
  if (!row) return null;
  // Ignore signals from long before the buy (a different setup).
  const signalTime = parseDbTime(row.created_at);
  if (buyTime && signalTime && buyTime - signalTime > 6 * 3600) return null;
  return row;
}

export interface ReviewContext {
  trade: Record<string, unknown>;
  entry_signal: Record<string, unknown> | null;
  indicators_at_entry: Record<string, unknown> | null;
  price_path: Array<Record<string, number | string>>;
  excursions: Record<string, unknown> | null;
  strategy: Record<string, unknown> | null;
  timeframe: string;
  candles_count: number;
  candles_note: string;
}

export interface ReviewContextOptions {
  /** Fewer bars in price_path (bot-level analysis sends several trades at once). */
  maxPathBars?: number;
}

/** Candles with one patient retry: a review can land mid-cycle when OKX is at its per-IP limit. */
async function reviewCandles(env: Env, exchange: string, symbol: string, timeframe: string, limit: number): Promise<Candle[]> {
  try {
    return await fetchCandles(env, exchange, symbol, timeframe, limit);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (!/50011|Too Many Requests|429/.test(message)) throw cause;
    await new Promise((resolve) => setTimeout(resolve, 2500));
    return fetchCandles(env, exchange, symbol, timeframe, limit);
  }
}

export async function buildReviewContext(
  env: Env,
  sell: TradeRow,
  buy: TradeRow | null,
  options: ReviewContextOptions = {},
): Promise<ReviewContext> {
  const entryPrice = buy?.price ?? sell.price;
  const exitPrice = sell.price;
  const amount = sell.amount;
  const entryTime = parseDbTime(buy?.created_at);
  const exitTime = parseDbTime(sell.closed_at || sell.created_at);
  const durationSec = entryTime && exitTime ? exitTime - entryTime : null;
  const gross = (exitPrice - entryPrice) * amount;
  const fees = (sell.fee ?? 0) + (sell.entry_fee ?? buy?.fee ?? 0);
  const net = sell.net_pnl ?? gross - fees;
  const stopLoss = buy?.stop_loss ?? sell.stop_loss ?? null;
  const takeProfit = buy?.take_profit ?? sell.take_profit ?? null;

  const strategyParams = sell.strategy_params ? safeParse(sell.strategy_params) : null;
  const timeframe =
    strategyParams && typeof strategyParams.timeframe === "string" ? (strategyParams.timeframe as string) : "1h";

  // Candles: 24h before entry (on the strategy timeframe, capped) through the exit.
  const barSec: Record<string, number> = { "5m": 300, "15m": 900, "1h": 3600, "4h": 14400, "1d": 86400 };
  const bar = barSec[timeframe] ?? 3600;
  const preBars = Math.min(120, Math.max(24, Math.floor((24 * 3600) / bar)));
  const tradeBars = durationSec ? Math.ceil(durationSec / bar) + 2 : 24;
  const postBars = Math.min(48, Math.ceil((24 * 3600) / bar));
  const limit = Math.min(1000, preBars + tradeBars + postBars + 10);

  let candles: Candle[] = [];
  let fullSeries: Candle[] = [];
  let candlesNote = "";
  let entryIndex = -1;
  try {
    const all = await reviewCandles(env, sell.exchange || "bybit", sell.symbol, timeframe, limit);
    // Indicators are computed on the FULL series (the windowed slice is too
    // short for EMA/RSI/MACD warm-up); the window is only what the model sees.
    // OKX/Bybit stamp a bar with its OPEN time, so the bar containing the entry
    // is still forming: the last CLOSED bar is the one before it.
    if (all.length && entryTime) {
      for (let i = all.length - 1; i >= 0; i -= 1) {
        if (all[i].ts / 1000 + bar <= entryTime) {
          entryIndex = i;
          break;
        }
      }
      if (entryIndex < 0) entryIndex = 0;
    } else if (all.length) {
      entryIndex = all.length - 1;
    }
    fullSeries = all;
    candles = all;
    if (entryTime) {
      const since = entryTime - bar * preBars;
      const until = (exitTime ?? Math.floor(Date.now() / 1000)) + bar * 2;
      const windowed = all.filter((c) => c.ts / 1000 >= since && c.ts / 1000 <= until);
      if (windowed.length >= 10) candles = windowed;
    }
  } catch (error) {
    candlesNote = `Свечи недоступны: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300);
  }

  const indicators = entryIndex >= 0 ? indicatorsAt(fullSeries, entryIndex) : null;
  const excursionsData = fullSeries.length
    ? excursions(fullSeries, entryPrice, entryTime, exitTime, bar)
    : null;

  const entrySignal = await findEntrySignal(env, buy, sell);

  const slDistancePct = stopLoss && entryPrice ? round(((entryPrice - stopLoss) / entryPrice) * 100, 2) : null;
  const tpDistancePct = takeProfit && entryPrice ? round(((takeProfit - entryPrice) / entryPrice) * 100, 2) : null;
  const exitVsSlPct = stopLoss ? round(((exitPrice - stopLoss) / stopLoss) * 100, 2) : null;
  const exitVsTpPct = takeProfit ? round(((exitPrice - takeProfit) / takeProfit) * 100, 2) : null;

  return {
    trade: {
      symbol: sell.symbol,
      mode: sell.mode === "live" ? "реальный" : "демо",
      bot: sell.bot_name ?? (sell.bot_id ? `бот #${sell.bot_id}` : "ручная сделка"),
      exchange: sell.exchange ?? null,
      timeframe,
      entry_time: buy?.created_at ?? null,
      exit_time: sell.closed_at || sell.created_at,
      duration_minutes: durationSec !== null ? Math.round(durationSec / 60) : null,
      entry_price: round(entryPrice, 6),
      exit_price: round(exitPrice, 6),
      amount: round(amount, 8),
      buy_cost_usdt: round(buy?.cost ?? entryPrice * amount, 4),
      sell_proceeds_usdt: round(sell.cost ?? exitPrice * amount, 4),
      gross_pnl_usdt: round(gross, 4),
      fees_usdt: round(fees, 4),
      net_pnl_usdt: round(net, 4),
      net_pnl_pct: entryPrice ? round(((exitPrice - entryPrice) / entryPrice) * 100, 3) : null,
      stop_loss: round(stopLoss, 6),
      take_profit: round(takeProfit, 6),
      stop_distance_pct: slDistancePct,
      take_profit_distance_pct: tpDistancePct,
      risk_reward: slDistancePct && tpDistancePct && slDistancePct > 0 ? round(tpDistancePct / slDistancePct, 2) : null,
      exit_vs_stop_pct: exitVsSlPct,
      exit_vs_take_profit_pct: exitVsTpPct,
      entry_reason: buy?.reason ?? null,
      exit_reason: sell.reason ?? null,
    },
    entry_signal: entrySignal
      ? {
          created_at: entrySignal.created_at,
          status: entrySignal.status,
          confidence: entrySignal.confidence,
          entry: entrySignal.entry,
          stop_loss: entrySignal.stop_loss,
          take_profit: entrySignal.take_profit,
          reason: entrySignal.reason,
        }
      : null,
    indicators_at_entry: indicators,
    price_path: summarizeBars(candles, options.maxPathBars ?? 48),
    excursions: excursionsData,
    strategy: sell.strategy_name
      ? {
          name: sell.strategy_name,
          kind: sell.strategy_kind ?? null,
          entry: strategyParams?.entry ?? null,
          exit: strategyParams?.exit ?? null,
          risk: strategyParams?.risk ?? null,
          ai: strategyParams?.ai ?? null,
        }
      : null,
    timeframe,
    candles_count: candles.length,
    candles_note: candlesNote,
  };
}

function safeParse(text: string): any | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const REVIEW_SYSTEM =
  "Ты — опытный трейдер-наставник по спотовой криптоторговле (без плеча, маржи, фьючерсов и шортов). " +
  "Тебе дают данные одной закрытой сделки бота: вход, выход, стоп-лосс, тейк-профит, причины входа и выхода, " +
  "индикаторы на момент входа, сигнал движка с вердиктом ИИ, параметры стратегии, максимальную благоприятную (MFE) " +
  "и неблагоприятную (MAE) экскурсию цены внутри сделки и путь цены по барам. " +
  "Разбери сделку честно и конкретно: опирайся только на переданные числа, не выдумывай данные. " +
  "Если в данных нет индикаторов и пути цены (поле candles_note не пустое или price_path пуст) — прямо скажи, что разбор неполный, " +
  "оценивай только вход/выход/стоп/тейк/причины и НЕ делай выводов о том, чего не видно. " +
  "Проверяй факты: стоп-лосс для покупки всегда НИЖЕ цены входа, тейк-профит — выше. " +
  "Движок проверяет стоп-лосс раз в минуту по текущей цене, поэтому exit_vs_stop_pct в пределах −1…0 % — это нормальное проскальзывание проверки, " +
  "а НЕ ручное закрытие и НЕ неисправный стоп-ордер; не называй это ошибкой. " +
  "Верни СТРОГО JSON без markdown:\n" +
  "{\n" +
  '  "verdict": "good" | "mixed" | "bad",\n' +
  '  "score": 1-10,\n' +
  '  "summary": "Итог в 2-4 предложениях на русском: что это была за сделка и чем закончилась",\n' +
  '  "what_went_right": ["конкретный пункт", ...],\n' +
  '  "mistakes": ["конкретная ошибка с числами", ...],\n' +
  '  "fixes": ["что изменить в стратегии/настройках, конкретно", ...],\n' +
  '  "entry_quality": "оценка входа на русском, 1-2 предложения",\n' +
  '  "exit_quality": "оценка выхода на русском, 1-2 предложения",\n' +
  '  "risk_quality": "оценка стопа/тейка и риск-менеджмента на русском, 1-2 предложения"\n' +
  "}\n" +
  "Оценка score: 9-10 — отличная сделка, 7-8 — хорошая с мелкими недочётами, 5-6 — спорная, 3-4 — плохая, 1-2 — грубая ошибка. " +
  "Учитывай: вход против тренда, вход на перекупленности, слишком узкий/широкий стоп, выход раньше тейка, " +
  "упущенная прибыль (MFE сильно выше результата), стоп-лосс сработал из-за шума, комиссии съели прибыль, " +
  "слишком короткое удержание, противоречие ИИ-вердикта при входе. " +
  "В mistakes и fixes — не более 5 пунктов каждый, каждый пункт — одно предложение.";

export async function analyzeTrade(
  env: Env,
  tradeId: number,
  options: { force?: boolean } = {},
): Promise<{ review: TradeReview; context: ReviewContext; cached: boolean }> {
  const loaded = await loadClosedTrade(env, tradeId);
  if (!loaded) throw new Error("Закрытая сделка не найдена");
  const existing = await getTradeReview(env, tradeId);
  if (existing && !options.force) {
    const context = await buildReviewContext(env, loaded.sell, loaded.buy);
    return { review: existing, context, cached: true };
  }

  const context = await buildReviewContext(env, loaded.sell, loaded.buy);
  const content = await groqChat(
    env,
    [
      { role: "system", content: REVIEW_SYSTEM },
      { role: "user", content: JSON.stringify(context) },
    ],
    { json: true, temperature: 0.2, maxTokens: 1400 },
  );

  // json_object mode still allows fences or trailing prose, and a strict parse
  // then wipes the whole review to the default mixed/5. parseJsonObject strips
  // the wrapper first.
  const parsed = parseJsonObject<any>(content) ?? {};
  const verdict = ["good", "mixed", "bad"].includes(parsed.verdict) ? parsed.verdict : "mixed";
  const score = Math.max(1, Math.min(10, Math.round(Number(parsed.score) || 5)));
  const summary = String(parsed.summary || "").slice(0, 2000);
  const whatRight = parseJsonList(parsed.what_went_right).slice(0, 5);
  const mistakes = parseJsonList(parsed.mistakes).slice(0, 5);
  const fixes = parseJsonList(parsed.fixes).slice(0, 5);
  const qualities = {
    entry_quality: parsed.entry_quality ? String(parsed.entry_quality).slice(0, 600) : null,
    exit_quality: parsed.exit_quality ? String(parsed.exit_quality).slice(0, 600) : null,
    risk_quality: parsed.risk_quality ? String(parsed.risk_quality).slice(0, 600) : null,
    what_went_right: whatRight,
  };

  await env.DB.prepare(
    `INSERT INTO trade_reviews (trade_id, symbol, verdict, score, summary, mistakes, fixes, raw, model)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(trade_id) DO UPDATE SET
       symbol = excluded.symbol, verdict = excluded.verdict, score = excluded.score,
       summary = excluded.summary, mistakes = excluded.mistakes, fixes = excluded.fixes,
       raw = excluded.raw, model = excluded.model, created_at = CURRENT_TIMESTAMP`,
  )
    .bind(
      tradeId,
      loaded.sell.symbol,
      verdict,
      score,
      summary,
      JSON.stringify(mistakes),
      JSON.stringify(fixes),
      JSON.stringify({ ...qualities, model_output: content.slice(0, 8000) }),
      env.GROQ_MODEL || "openai/gpt-oss-120b",
    )
    .run();

  const review = await getTradeReview(env, tradeId);
  if (!review) throw new Error("Не удалось сохранить разбор");
  return { review, context, cached: false };
}
