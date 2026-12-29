import { atrEma, bollinger, ema, last, macd, prev, relativeStrength, roc, rsi, trailingStop, volumeRatio, volatilityBreakout, volumeSpike, multiTimeframeTrend } from "./indicators";
import { type ExitDecision, MAX_TP_PCT, MIN_RR, protectiveLevels, roundPrice } from "./exits";
import { aggregateCandles, ENTRY_TIMEFRAME, timeframeMs, TREND_TIMEFRAME, type TrendReading } from "./timeframes";
import type { Candle, Env, StrategyConfig, TradeSignal } from "./types";
import { applyMarketFilter } from "./market_filter";
import { breakevenCostPct } from "./costs";

export interface Evaluation {
  signal: TradeSignal | null;
  score: number;
  features: Record<string, unknown>;
  reasons: string[];
}

/** One checked condition: did it pass, and how strongly (0…1) it is expressed. */
interface Condition {
  name: string;
  ok: boolean;
  /** 0 = barely met / not met, 1 = textbook setup. Only meaningful when ok. */
  strength: number;
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/**
 * Honest confidence for a setup.
 *
 * The old formula (0.5 + 0.4 × share of satisfied conditions) gave every fully
 * satisfied setup exactly 0.9 — a ×1.2 volume nudge and a ×5 climax looked the
 * same, and the number carried no information. Here the score is built from
 * measurable quantities:
 *   • how strongly each enabled condition is expressed (not just yes/no),
 *   • the reward:risk of the protective levels,
 *   • penalties for contradictions (RSI near overbought, price stretched far
 *     above the fast EMA = chasing).
 * Result is capped at 0.85 so "0.9 by default" can never come back.
 */
export function honestConfidence(
  conditions: Condition[],
  levels: { stop_pct: number; target_pct: number },
  features: { rsi?: number | null; stretchPct?: number | null },
): { confidence: number; parts: Record<string, number> } {
  const passed = conditions.filter((c) => c.ok);
  const failed = conditions.length - passed.length;

  // 1. Setup quality: mean strength of the satisfied conditions.
  const setup = passed.length ? passed.reduce((s, c) => s + c.strength, 0) / passed.length : 0;

  // 2. Reward:risk — 1.0 at R:R ≥ 3, 0.3 at 1:1 (never below, the floor is enforced by protectiveLevels).
  const rr = levels.stop_pct > 0 ? levels.target_pct / levels.stop_pct : 1.2;
  const reward = clamp01(0.3 + ((rr - 1) / 2) * 0.7);

  // 3. Contradictions.
  let penalty = 0;
  penalty += Math.min(0.3, failed * 0.1); // every unmet condition costs 10 points
  const rsi = features.rsi ?? null;
  if (rsi !== null && rsi >= 65) penalty += Math.min(0.2, (rsi - 65) / 50); // buying into overbought
  const stretch = features.stretchPct ?? null;
  if (stretch !== null && stretch > 3) penalty += Math.min(0.2, (stretch - 3) / 25); // far above fast EMA

  const raw = 0.3 + 0.4 * setup + 0.25 * reward - penalty;
  const confidence = Math.max(0.3, Math.min(0.85, raw));
  return {
    confidence: Math.round(confidence * 100) / 100,
    parts: {
      setup: Math.round(setup * 100) / 100,
      reward: Math.round(reward * 100) / 100,
      rr: Math.round(rr * 100) / 100,
      penalty: Math.round(penalty * 100) / 100,
    },
  };
}

/**
 * Evaluate the entry setup on the entry timeframe (1h).
 *
 * `higher` is the direction of the 4h bars. It is a gate, not a hint: when
 * the higher timeframe is falling the function returns no signal at all, no
 * matter how good the 1h indicators look — a spot bot does not buy into a
 * falling market. When it is rising or flat, the reading joins the condition
 * list so it shows up in the signal's reasons like every other check.
 */
export async function evaluateEntry(
  symbol: string,
  candles: Candle[],
  config: StrategyConfig,
  higher?: TrendReading | null,
  env?: Env,
): Promise<Evaluation> {
  const closes = candles.map((c) => c.close);
  const price = closes[closes.length - 1];
  const features: Record<string, unknown> = { price };
  const conditions: Condition[] = [];
  const ind = config.indicators;

  if (higher && higher.trend) {
    features.trend4h = higher.trend;
    features.trend4hSpreadPct = higher.spread_pct;
    if (higher.trend === "down") {
      const reason = `❌ 4h тренд вниз (${fmtPct(higher.spread_pct)} при границе ±${higher.band_pct}%) — покупки запрещены`;
      return { signal: null, score: 0, features, reasons: [reason, ...conditions.map((c) => `❌ ${c.name}`)] };
    }
    conditions.push({
      name:
        higher.trend === "up"
          ? `4h тренд вверх (${fmtPct(higher.spread_pct)})`
          : `4h боковик (${fmtPct(higher.spread_pct)}, граница ±${higher.band_pct}%)`,
      ok: true,
      // A rising higher timeframe is the strongest tailwind a long can have;
      // a range is neutral — entries there lean on the oscillators.
      strength: higher.trend === "up" ? clamp01(0.5 + Math.abs(higher.spread_pct ?? 0) / 4) : 0.4,
    });
  }

  if (ind.ema.enabled) {
    const fastSeries = ema(closes, ind.ema.fast);
    const slowSeries = ema(closes, ind.ema.slow);
    const fast = last(fastSeries);
    const slow = last(slowSeries);
    const prevFast = prev(fastSeries);
    const prevSlow = prev(slowSeries);
    const trendUp = fast !== null && slow !== null && fast > slow;
    const crossedUp = trendUp && prevFast !== null && prevSlow !== null && prevFast <= prevSlow;
    features.emaFast = fast !== null ? round(fast) : null;
    features.emaSlow = slow !== null ? round(slow) : null;
    features.emaCrossUp = crossedUp ? 1 : 0;
    // How far the fast EMA sits above the slow one, in %: 0 at a flat cross,
    // 1 at a 2 % spread. Also feeds the "chasing" penalty below.
    const spreadPct = trendUp && fast !== null && slow !== null && slow > 0 ? ((fast - slow) / slow) * 100 : 0;
    features.emaSpreadPct = round(spreadPct, 2);
    conditions.push({ name: "EMA: быстрая выше медленной", ok: trendUp, strength: clamp01(spreadPct / 2) });
    if (crossedUp) conditions.push({ name: "EMA: свежий кросс вверх", ok: true, strength: 0.7 });
  }

  if (ind.rsi.enabled) {
    const series = rsi(closes, ind.rsi.period);
    const value = last(series);
    features.rsi = value !== null ? round(value, 1) : null;
    const ok = value !== null && value >= ind.rsi.buyMin && value <= ind.rsi.buyMax;
    // Strongest in the middle of the buy window, fading to 0.4 at either edge.
    let strength = 0;
    if (ok && value !== null) {
      const mid = (ind.rsi.buyMin + ind.rsi.buyMax) / 2;
      const half = Math.max(1, (ind.rsi.buyMax - ind.rsi.buyMin) / 2);
      strength = 0.4 + 0.6 * (1 - Math.abs(value - mid) / half);
    }
    conditions.push({
      name: `RSI в диапазоне ${ind.rsi.buyMin}–${ind.rsi.buyMax}`,
      ok,
      strength: clamp01(strength),
    });
  }

  if (ind.macd.enabled) {
    const { line, signal, histogram } = macd(closes, ind.macd.fast, ind.macd.slow, ind.macd.signal);
    const h = last(histogram);
    const prevH = prev(histogram);
    const l = last(line);
    const s = last(signal);
    features.macdHistogram = h !== null ? round(h, 4) : null;
    const ok = h !== null && h > 0 && l !== null && s !== null && l > s;
    // Positive AND growing histogram = momentum building; shrinking = fading.
    let strength = 0.4;
    if (ok && h !== null && prevH !== null && prevH !== 0) {
      strength = h > prevH ? 0.85 : 0.45;
    }
    conditions.push({
      name: "MACD: гистограмма положительная",
      ok,
      strength,
    });
  }

  if (ind.bb.enabled) {
    const { middle, lower } = bollinger(closes, ind.bb.period, ind.bb.stdDev);
    const mid = last(middle);
    const low = last(lower);
    features.bbMiddle = mid !== null ? round(mid) : null;
    features.bbLower = low !== null ? round(low) : null;
    const ok = mid !== null && price <= mid;
    // At the lower band → 1.0, at the middle → 0.4.
    let strength = 0;
    if (ok && mid !== null && low !== null && mid > low) {
      strength = 0.4 + 0.6 * clamp01((mid - price) / (mid - low));
    }
    conditions.push({
      name: "Цена у нижней полосы Боллинджера",
      ok,
      strength,
    });
  }

  if (ind.volume.enabled) {
    const ratio = volumeRatio(candles);
    features.volumeRatio = round(ratio, 2);
    // ×minRatio → 0.3, ×3×minRatio → 1.0 (log scale so ×2 and ×4 differ visibly).
    const rel = ind.volume.minRatio > 0 ? ratio / ind.volume.minRatio : ratio;
    const strength = ratio >= ind.volume.minRatio ? clamp01(0.3 + 0.7 * (Math.log(Math.max(rel, 1)) / Math.log(3))) : 0;
    conditions.push({
      name: `Объём ≥ ×${ind.volume.minRatio} от среднего`,
      ok: ratio >= ind.volume.minRatio,
      strength,
    });
  }

  if (ind.atr.enabled) {
    const atrValues = atrEma(candles, ind.atr.period);
    const currentAtr = last(atrValues);
    features.atr = currentAtr !== null ? round(currentAtr, 2) : null;
  }

  // The three pattern detectors below used to live inside the ATR block, so a
  // strategy with ATR off (it only shapes stop/target) never ran them at all:
  // «Multi-Timeframe Trend» had zero conditions and could not fire by design.
  // Each detector now follows its own switch.
  //
  // A detector is an event, not a state: either the pattern is there or it is
  // not. When it is, the condition passes and `strength` says how strongly it
  // is expressed. When it is not, there is no condition at all — a weak
  // breakout is not a "failed" breakout, it is simply no breakout.

  // Volatility Breakout стратегия
  if (ind.atr.breakout) {
    const breakout = volatilityBreakout(candles, ind.atr.period, ind.atr.breakoutThreshold);
    if (breakout.signal !== "hold") {
      features.volatilitySignal = breakout.signal;
      features.volatilityStrength = round(breakout.strength, 2);
      features.atrRatio = round(breakout.atrRatio, 2);
      conditions.push({
        name: `Volatility Breakout ${breakout.signal.toUpperCase()} (сила: ${round(breakout.strength, 2)})`,
        ok: true,
        strength: clamp01(breakout.strength),
      });
    }
  }

  // Volume Spike стратегия
  if (ind.volume.spike) {
    const spike = volumeSpike(candles, 20, ind.volume.spikeThreshold);
    if (spike.signal !== "hold") {
      features.volumeSignal = spike.signal;
      features.volumeStrength = round(spike.strength, 2);
      features.volumeSpikeRatio = round(spike.ratio, 2);
      conditions.push({
        name: `Volume Spike ${spike.signal.toUpperCase()} (сила: ${round(spike.strength, 2)})`,
        ok: true,
        strength: clamp01(spike.strength),
      });
    }
  }

  // Multi-Timeframe Trend Following стратегия
  if (ind.trend.enabled) {
    const trend = multiTimeframeTrend(candles, ind.trend.periods, ind.trend.threshold);
    if (trend.signal !== "hold") {
      features.trendSignal = trend.signal;
      features.trendStrength = round(trend.strength, 2);
      features.trendCounts = {
        short: trend.trends[0] > ind.trend.threshold ? 1 : 0,
        medium: trend.trends[1] > ind.trend.threshold ? 1 : 0,
        long: trend.trends[2] > ind.trend.threshold ? 1 : 0,
      };
      conditions.push({
        name: `Multi-TF Trend ${trend.signal.toUpperCase()} (сила: ${round(trend.strength, 2)})`,
        ok: true,
        strength: clamp01(trend.strength),
      });
    }
  }

  // The 4h reading is a gate and a tailwind, never the setup itself: a
  // strategy must have at least one of its OWN conditions satisfied, or a
  // one-detector strategy would "fire" on the trend line alone.
  const ownSatisfied = conditions.filter((c) => c.ok && !c.name.startsWith("4h ")).length;
  const satisfied = conditions.filter((c) => c.ok).length;
  const score = conditions.length ? satisfied / conditions.length : 0;
  const passed =
    ownSatisfied > 0 && (config.entry.requireAll ? score >= 1 : score >= config.entry.minScore);

  const reasons = conditions.map((c) => `${c.ok ? "✅" : "❌"} ${c.name}`);

  if (!passed) {
    return { signal: null, score, features, reasons };
  }

  // Stop/target come from one place: ATR when available, otherwise the
  // strategy's percentages — always clamped to a sane band.
  const levels = await protectiveLevels(candles, config, price, {}, env);
  features.stop_pct = levels.stop_pct;
  features.target_pct = levels.target_pct;

  // Price stretched above the fast EMA = chasing an already extended move.
  const fastEma = ind.ema.enabled ? last(ema(closes, ind.ema.fast)) : null;
  const stretchPct = fastEma && fastEma > 0 ? ((price - fastEma) / fastEma) * 100 : null;
  features.stretchPct = stretchPct !== null ? round(stretchPct, 2) : null;

  const { confidence, parts } = honestConfidence(conditions, levels, {
    rsi: typeof features.rsi === "number" ? features.rsi : null,
    stretchPct,
  });
  features.confidenceSetup = parts.setup;
  features.confidenceReward = parts.reward;
  features.confidenceRR = parts.rr;
  features.confidencePenalty = parts.penalty;

  return {
    score,
    features,
    reasons,
    signal: {
      symbol,
      side: "buy",
      entry: price,
      stop_loss: levels.stop_loss,
      take_profit: levels.take_profit,
      confidence,
      reason: reasons
        .filter((r) => r.startsWith("✅") || r.startsWith("⚠️"))
        .map((r) => r.slice(2))
        .join("; "),
      score: round(score, 2),
      features,
    },
  };
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function fmtPct(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)} %`;
}

// ---------------------------------------------------------------------------
// AdaptiveTrend (arXiv 2602.11708) — momentum entry on the direction timeframe
// with an ATR trailing stop and a fixed backstop target (80 % is booked at
// +1×ATR, the rest is held on the trailing stop towards the target).
//
// The paper's bar is 6h; ours is the 4h bar the engine already aggregates from
// 1h. Everything the strategy decides happens on COMPLETED 4h bars (the last
// 4h bucket is still forming, so it is dropped): momentum, ATR and the
// trailing stop's ratchet. The exit is checked on every 1h close, which is
// the paper's rule read at a finer resolution.
// ---------------------------------------------------------------------------

export interface AdaptiveContext {
  /** BTC 4h direction, read the same way as the coin's own. */
  btcTrend?: TrendReading | null;
  /**
   * Completed DAILY closes of the coin and of BTC. Relative strength and the
   * market regime are daily-scale ideas (30 and 60 days): on 1h they would
   * need 720 and 1440 bars, far more than the 300 the engine keeps in memory,
   * while 60 daily bars are one cached request per hour.
   */
  dailyCloses?: number[] | null;
  btcDailyCloses?: number[] | null;
  /**
   * True in the live engine: venues stamp a bar with its OPEN time, so the
   * newest 1h bar is the one being built right now. The backtest hands over
   * closed bars only and leaves this false.
   */
  lastBarForming?: boolean;
  /**
   * Wall clock (ms). The live engine passes it so the entry is decided once,
   * right after the 4h close; the backtest omits it (its bar IS the close).
   */
  now?: number;
}

/**
 * How long after a 4h close the entry may still be taken. The engine runs
 * every minute and the candle cache lives 4 minutes, so the closed bar shows
 * up 1–5 minutes after the hour; nothing in the rule changes within the hour,
 * so a wider window would only re-ask the AI the same question.
 */
export const ENTRY_GRACE_MS = 15 * 60_000;

export interface AdaptiveEvaluation extends Evaluation {
  /** Everything the engine needs to manage the position after the fill. */
  plan: {
    atr4h: number;
    trailing_stop: number;
    hard_stop: number | null;
    regime: "bull" | "bear" | "sideways" | null;
    size_factor: number;
  } | null;
}

/**
 * Completed 4h bars of a 1h series. The last bucket is dropped while it is
 * still forming — unless the last CLOSED 1h bar closes it, in which case it
 * is a finished bar and stays (that is the bar the trailing stop ratchets on).
 */
export function completedH4(candles: Candle[], lastBarForming = false): Candle[] {
  const h4 = aggregateCandles(candles, TREND_TIMEFRAME);
  if (h4.length < 2) return h4;
  const closedBar = lastBarForming ? candles[candles.length - 2] : candles[candles.length - 1];
  return closedBar && closesH4Bucket(closedBar.ts) ? h4 : h4.slice(0, -1);
}

/**
 * Does this 1h bar complete a 4h bucket? `ts` is the bar's OPEN time (OKX and
 * Bybit stamp bars that way); the bar closes at ts + 1h. The paper decides on
 * its bar's close, so both the live engine (which sees the forming bar) and
 * the backtest (which sees closed bars) ask this about the last CLOSED bar.
 */
export function closesH4Bucket(barTs: number): boolean {
  const bucket = timeframeMs(TREND_TIMEFRAME);
  const hour = timeframeMs(ENTRY_TIMEFRAME);
  const close = barTs + hour;
  return close >= Math.floor(barTs / bucket) * bucket + bucket;
}

/**
 * Entry rule of the paper, adapted to a spot long-only account:
 *
 *   1. the coin's 4h direction is not down (the engine's own gate),
 *   2. BTC's 4h direction is not down either — alts follow BTC,
 *   3. momentum over `lookback` completed 4h bars is above `entryThreshold`,
 *   4. the coin is at least as strong as BTC over `rsDays` (relative strength),
 *   5. BTC's 60-day regime is read for sizing: in a bear regime the position
 *      is cut to `bearSizeFactor` (the paper's longs lose there).
 *
 * There is no take-profit. The exit is the trailing stop
 * `max(prev, close4h − atrMult × ATR4h)`, ratcheted on every completed 4h bar,
 * plus an optional hard stop for the first bars and an optional momentum exit.
 */
export function evaluateAdaptiveEntry(
  symbol: string,
  candles: Candle[],
  config: StrategyConfig,
  higher: TrendReading | null | undefined,
  ctx: AdaptiveContext = {},
): AdaptiveEvaluation {
  const p = config.indicators.adaptive;
  const features: Record<string, unknown> = {};
  const reasons: string[] = [];
  const none = (reason: string): AdaptiveEvaluation => ({ signal: null, score: 0, features, reasons: [reason], plan: null });

  const price = candles[candles.length - 1]?.close ?? 0;
  features.price = price;
  if (!(price > 0) || candles.length < 60) return none("Мало данных");

  // Fail closed when the daily history is missing. Each of these filters
  // silently passed a null daily array before, so a deferred daily refresh
  // (budget saved for the bots) or a new listing would have traded coins with
  // no relative strength, regime or 30-day trend check at all. Requiring the
  // full lookback keeps the live rule identical to the backtest.
  const mf = config.marketFilter;
  const mfEnabled = mf?.enabled !== false;
  const mfRet30 = mfEnabled ? Number(mf?.minCoinReturn30dPct ?? 0) : 0;
  const mfBtcRegime = mfEnabled ? String(mf?.btcRegimeMode ?? "off") !== "off" : false;
  const btcGate = p.btcGate !== false;
  const coinDailyNeed = Math.max(
    1,
    p.rsDays > 0 ? p.rsDays + 1 : 1,
    p.coinMomentumDays > 0 ? p.coinMomentumDays + 1 : 1,
    mfRet30 !== 0 ? 31 : 1,
  );
  const btcDailyNeed = Math.max(
    1,
    p.rsDays > 0 ? p.rsDays + 1 : 1,
    btcGate && p.regimeDays > 0 ? p.regimeDays + 1 : 1,
    mfBtcRegime ? 31 : 1,
  );
  if (coinDailyNeed > 1 && (!ctx.dailyCloses || ctx.dailyCloses.length < coinDailyNeed)) {
    return none(`Мало дневных данных по монете (${ctx.dailyCloses?.length ?? 0}/${coinDailyNeed}) — вход отложен`);
  }
  if (btcDailyNeed > 1 && (!ctx.btcDailyCloses || ctx.btcDailyCloses.length < btcDailyNeed)) {
    return none(`Мало дневных данных BTC (${ctx.btcDailyCloses?.length ?? 0}/${btcDailyNeed}) — вход отложен`);
  }

  // Indicator context for the AI filter's red-flag checks (EMA stretch, RSI).
  // Informational only: Adaptive's own entry rule does not read these.
  const closes1h = candles.map((c) => c.close);
  if (config.indicators.ema.enabled) {
    const fastEma = last(ema(closes1h, config.indicators.ema.fast));
    const slowEma = last(ema(closes1h, config.indicators.ema.slow));
    if (fastEma !== null) features.emaFast = round(fastEma);
    if (slowEma !== null) features.emaSlow = round(slowEma);
  }
  const rsiNow = last(rsi(closes1h, config.indicators.rsi.period));
  if (rsiNow !== null) features.rsi = round(rsiNow, 1);

  // Optional 1h EMA alignment filter (off by default). The adaptive rule only
  // reads 4h momentum; an entry while the 1h trend is still down (EMA fast
  // below slow) was buying a dead-cat bounce.
  const emaFastNow = typeof features.emaFast === "number" ? features.emaFast : null;
  const emaSlowNow = typeof features.emaSlow === "number" ? features.emaSlow : null;
  if (p.entryEma === "up" && emaFastNow !== null && emaSlowNow !== null && emaFastNow <= emaSlowNow) {
    return none(`❌ 1h EMA вниз (${emaFastNow} ≤ ${emaSlowNow}) — вход только по тренду`);
  }

  // The paper decides on its bar's close. Ours is the 4h bar: a setup is
  // evaluated only when the last CLOSED 1h bar completes a 4h bucket, so a
  // stop-out at 14:00 cannot be followed by a re-entry at 15:00 on the same
  // momentum reading — the next decision comes at 16:00, on a fresh 4h close.
  // The live engine's last bar is still forming (venues stamp the open time),
  // so the decision bar there is the one before it; the backtest's is closed.
  const lastBar = candles[candles.length - 1];
  const closedBar = ctx.lastBarForming ? candles[candles.length - 2] : lastBar;
  if (!closedBar || !closesH4Bucket(closedBar.ts)) return none("Не час закрытия 4h-бара — решение на закрытии");
  features.closes4hBucket = 1;
  // Decide once, right after the close. The engine runs every minute and the
  // candle cache lives 4 minutes, so the closed bar shows up 1–5 minutes after
  // the hour; nothing in the rule changes within the hour, so a wider window
  // would only re-ask the AI the same question (and burn the free-tier quota).
  if (ctx.now !== undefined && ctx.now - (closedBar.ts + timeframeMs(ENTRY_TIMEFRAME)) > ENTRY_GRACE_MS) {
    return none("Решение по этому закрытию 4h уже принято — ждём следующего");
  }

  // 1. Own 4h direction.
  if (higher && higher.trend) {
    features.trend4h = higher.trend;
    features.trend4hSpreadPct = higher.spread_pct;
    if (higher.trend === "down") {
      return none(`❌ 4h тренд вниз (${fmtPct(higher.spread_pct)}) — покупки запрещены`);
    }
    reasons.push(
      higher.trend === "up"
        ? `✅ 4h тренд вверх (${fmtPct(higher.spread_pct)})`
        : `✅ 4h боковик (${fmtPct(higher.spread_pct)}, граница ±${higher.band_pct}%)`,
    );
  }

  // 2. BTC 4h direction — the market's barometer. Skipped when the strategy
  //    row turns the BTC gate off (experiment: strong coins vs a falling BTC).
  if (!btcGate) reasons.push("⚠️ Эксперимент: фильтры BTC отключены — монета оценивается сама по себе");
  if (btcGate && ctx.btcTrend && ctx.btcTrend.trend) {
    features.btcTrend4h = ctx.btcTrend.trend;
    if (ctx.btcTrend.trend === "down") {
      return none(`❌ BTC 4h тренд вниз (${fmtPct(ctx.btcTrend.spread_pct)}) — альты не покупаем`);
    }
    reasons.push(`✅ BTC 4h: ${ctx.btcTrend.trend === "up" ? "вверх" : "боковик"} (${fmtPct(ctx.btcTrend.spread_pct)})`);
  }

  // 3. Momentum on completed 4h bars.
  const h4 = completedH4(candles);
  const closes4h = h4.map((c) => c.close);
  const momSeries = roc(closes4h, p.lookback);
  const momentum = last(momSeries);
  const prevMomentum = prev(momSeries);
  features.momentum4h = momentum !== null ? round(momentum, 2) : null;
  features.momentumPrev4h = prevMomentum !== null ? round(prevMomentum, 2) : null;
  if (momentum === null) return none(`Мало 4h баров для момента (нужно ${p.lookback + 1})`);
  // A fresh cross above the threshold is the textbook entry; a momentum that
  // has been positive for a long time is a trend already well underway.
  const crossedUp = prevMomentum !== null && prevMomentum <= p.entryThreshold && momentum > p.entryThreshold;
  features.momentumCrossUp = crossedUp ? 1 : 0;
  if (momentum <= p.entryThreshold) {
    return none(`❌ Момент 4h ${fmtPct(momentum)} ≤ порога ${fmtPct(p.entryThreshold)}`);
  }
  reasons.push(`✅ Момент 4h ${fmtPct(momentum)} за ${p.lookback} бар(а) > ${fmtPct(p.entryThreshold)}${crossedUp ? ", свежий переход" : ""}`);

  // 4. Relative strength against BTC, on completed daily closes.
  let rs: number | null = null;
  if (p.rsDays > 0 && ctx.dailyCloses && ctx.btcDailyCloses && ctx.dailyCloses.length > 0 && ctx.btcDailyCloses.length > 0) {
    rs = relativeStrength(ctx.dailyCloses, ctx.btcDailyCloses, p.rsDays);
    features.relStrength = rs !== null ? round(rs, 3) : null;
    if (rs !== null && rs < p.rsMin) {
      return none(`❌ Слабее BTC за ${p.rsDays} дн. (${round(rs, 2)}× < ${p.rsMin}×)`);
    }
    if (rs !== null) reasons.push(`✅ Сильнее BTC за ${p.rsDays} дн. (${round(rs, 2)}×)`);
  }

  // 5. BTC regime — sizing (or a full stop at 0), not a gate on the coin.
  //    With the BTC gate off there is no regime: full size, no regime penalty.
  let regime: "bull" | "bear" | "sideways" | null = null;
  let sizeFactor = 1;
  if (btcGate && p.regimeDays > 0 && ctx.btcDailyCloses && ctx.btcDailyCloses.length > p.regimeDays) {
    const closes = ctx.btcDailyCloses;
    const past = closes[closes.length - 1 - p.regimeDays];
    const now = closes[closes.length - 1];
    const ret = past > 0 ? ((now - past) / past) * 100 : 0;
    regime = ret > p.regimeBullPct ? "bull" : ret < -p.regimeBearPct ? "bear" : "sideways";
    features.btcRegime = regime;
    features.btcRegimeReturnPct = round(ret, 1);
    if (regime === "bear") sizeFactor = Math.max(0, Math.min(1, p.bearSizeFactor));
    reasons.push(
      regime === "bull"
        ? `✅ Режим BTC: бычий (${fmtPct(ret)} за ${p.regimeDays} дн.)`
        : regime === "bear"
          ? `${sizeFactor > 0 ? "⚠️" : "❌"} Режим BTC: медвежий (${fmtPct(ret)} за ${p.regimeDays} дн.) — ${sizeFactor > 0 ? `размер ×${sizeFactor}` : "лонги не открываем"}`
          : `✅ Режим BTC: боковик (${fmtPct(ret)} за ${p.regimeDays} дн.)`,
    );
  }
  if (sizeFactor <= 0) return none(`❌ Режим BTC медвежий — лонги не открываем (порог −${p.regimeBearPct} % за ${p.regimeDays} дн.)`);

  // 5b. The coin's own weekly momentum. The 4h momentum (≈ 3.7 days) fires on
  //     every bounce inside a weekly slide; the 3-day return at those entries
  //     is positive while the 7-day one is negative — the bounce is bought,
  //     the slide resumes. Alts fall faster than BTC, so no BTC filter sees
  //     this; the coin's own daily closes do.
  if (p.coinMomentumDays > 0 && ctx.dailyCloses && ctx.dailyCloses.length > p.coinMomentumDays) {
    const closes = ctx.dailyCloses;
    const past = closes[closes.length - 1 - p.coinMomentumDays];
    const now = closes[closes.length - 1];
    const ownRet = past > 0 ? ((now - past) / past) * 100 : 0;
    features.coinMomentumPct = round(ownRet, 1);
    if (ownRet <= 0) {
      return none(`❌ Монета сама в минусе за ${p.coinMomentumDays} дн. (${fmtPct(ownRet)}) — отскок внутри падения не покупаем`);
    }
    reasons.push(`✅ Монета за ${p.coinMomentumDays} дн.: ${fmtPct(ownRet)}`);
  }

  // ATR on completed 4h bars — the trailing stop's yardstick.
  const atr4h = last(atrEma(h4, p.atrPeriod));
  if (!atr4h || !(atr4h > 0)) return none("ATR 4h не посчитан");
  features.atr4h = round(atr4h, 6);

  // 6. Market-level filter (on by default): BTC regime, liquidity, ATR corridor.
  //    Independent of p.btcGate — even with the old BTC gate off, weak BTC now
  //    cuts the size instead of letting alts be bought into a slide.
  const market = applyMarketFilter({
    price,
    atr4h,
    candles,
    btcDailyCloses: ctx.btcDailyCloses,
    dailyCloses: ctx.dailyCloses,
    config: config.marketFilter,
    features,
  });
  if (market.blocked) return none(market.blocked);
  sizeFactor *= market.sizeFactor;
  reasons.push(...market.reasons);

  const trailing = trailingStop(null, price, atr4h, p.atrMult);
  const hardStop = p.initialStopMult > 0 ? price - p.initialStopMult * atr4h : null;
  // stop_loss is the hard stop when there is one, else the trailing stop's
  // starting level — the one number the chart and the Telegram card show.
  const stop = hardStop !== null ? hardStop : trailing;
  // Report the risk of the stop that is actually placed. The trailing level
  // (atrMult × ATR) can be several times wider than the hard stop, and feeding
  // that distance to the AI filter made it reject valid setups as bad_rr.
  const stopPct = ((price - stop) / price) * 100;

  // Fixed target for the adaptive trade. The partial exit at +1×ATR books 80 %
  // of the position; this target is the backstop for the rest (and for a bar
  // that jumps over +1×ATR before the partial exit ever runs). It must stay
  // above the partial trigger (2×ATR), otherwise the remaining 20 % is sold on
  // the very next bar at the same +1×ATR and the trailing runner never works.
  // Never wider than MAX_TP_PCT — the same band protectiveLevels enforces.
  // An explicit takeProfitPct in the config wins.
  const configuredTpPct = Number(config.exit.takeProfitPct) || 0;
  const riskAtr = p.initialStopMult > 0 ? p.initialStopMult : p.atrMult;
  // An explicit takeProfitPct wins without the ATR floor or the ATR ceiling:
  // the user's percentage is honoured exactly (same rule as protectiveLevels).
  const fixedTargetEnabled = (p as typeof p & { fixedTarget?: boolean }).fixedTarget !== false;
  const targetPrice = !fixedTargetEnabled
    ? null
    : configuredTpPct > 0
      ? roundPrice(price * (1 + configuredTpPct / 100))
      : roundPrice(
          Math.min(
            Math.max(price + Math.max(atr4h * 2, riskAtr * atr4h * MIN_RR), price + atr4h),
            price * (1 + MAX_TP_PCT / 100),
          ),
        );

  features.stop_pct = round(stopPct, 2);
  features.target_pct = targetPrice !== null ? round(((targetPrice - price) / price) * 100, 2) : null;

  // Honest confidence: how strong the momentum is, whether it just turned,
  // how the coin fares against BTC, and the regime.
  const setup = clamp01(0.35 + (Math.min(Math.abs(momentum), 20) / 20) * 0.35 + (crossedUp ? 0.2 : 0) + (rs !== null ? clamp01((rs - 1) * 2) * 0.1 : 0));
  const reward = clamp01(0.3 + ((p.atrMult - 1) / 2) * 0.7);
  const regimePenalty = regime === "bear" ? 0.15 : regime === "sideways" ? 0.05 : 0;
  const raw = 0.3 + 0.4 * setup + 0.25 * reward - regimePenalty;
  const confidence = Math.round(Math.max(0.3, Math.min(0.85, raw)) * 100) / 100;
  features.confidenceSetup = round(setup, 2);

  const trailingRounded = roundPrice(trailing);
  return {
    score: 1,
    features,
    reasons,
    plan: {
      atr4h,
      trailing_stop: trailingRounded,
      hard_stop: hardStop !== null ? roundPrice(hardStop) : null,
      regime,
      size_factor: sizeFactor,
    },
    signal: {
      symbol,
      side: "buy",
      entry: price,
      stop_loss: roundPrice(stop),
      take_profit: targetPrice,
      trailing_stop: trailingRounded,
      size_factor: sizeFactor,
      confidence,
      reason: reasons.filter((r) => r.startsWith("✅")).map((r) => r.slice(2)).join("; "),
      score: 1,
      features,
    },
  };
}

/**
 * Break-even stop move after the partial exit, % above entry. Kept as a named
 * export for existing callers; the number itself lives in costs.ts and the
 * actual entry fee is used when the position knows it.
 */
export const ADAPTIVE_BREAKEVEN_COST_PCT = breakevenCostPct();

export interface AdaptivePosition {
  avg_price: number;
  /** Hard stop for the first bars (only when initialStopMult > 0). */
  stop_loss: number | null;
  /** Fixed backstop target set at entry. */
  take_profit?: number | null;
  /** Current trailing level; null until the first ratchet (then = the entry level). */
  trailing_stop: number | null;
  /** 1 when the partial exit already fired. */
  partial_exit_done: number | null;
  /** Highest close seen since entry — used for trailing-from-peak after partial exit. */
  highest_price: number | null;
  /** Entry time; the entry bar's high may have happened before the buy. */
  opened_at?: string | number | null;
  /** Actual entry fee as % of notional (from the buy trade); null = use the default. */
  entry_fee_pct?: number | null;
}

export interface AdaptiveStep {
  exit: ExitDecision;
  /** The trailing level after this window (may be unchanged). */
  trailing_stop: number | null;
  /** True when the level moved — the caller persists it. */
  changed: boolean;
  /** When set, the engine must execute a partial exit and persist these new levels. */
  partial: { ratio: number; newStop: number; newTrailing: number } | null;
}

/**
 * Walk the 1h bars since the last check, in order, doing what the paper does
 * on each of its bars:
 *
 *   1. hard stop (optional): a low at or below it → out at the stop,
 *   2. trailing stop: a CLOSE below it → out at that close (the paper uses
 *      closes, not wicks, so one spike through the level does not shake the
 *      position out),
 *   3. on the 1h bar that completes a 4h bucket: S = max(S, close4h − α·ATR4h),
 *      with the ATR as it stood at that 4h bar (no look-ahead).
 *
 * Exit first, ratchet second: the stop in force during a bar is the one from
 * before it. Since close − α·ATR < close, a bar can never be stopped out by
 * the level it just set itself.
 *
 * `opts.lastBarForming` (live engine): the newest bar is still being built.
 * Its low already counts for the hard stop — a real stop order would have
 * filled — but its close is not final, so it neither triggers the trailing
 * stop nor closes a 4h bucket. The next cycle sees it as a closed bar.
 *
 * `opts.levelChangedAt` (live engine): when the stop was last moved (new entry,
 * partial exit or ratchet). The bar that was open at that moment also contains
 * price action from before the new level existed, so its low must not trigger
 * the fresh stop; only its close is used. Bars that had already closed before
 * the move are skipped entirely. Without this a partial exit at +1×ATR moved
 * the stop to breakeven and the SAME bar's earlier low closed the remainder
 * seconds later at zero.
 */
export function manageAdaptive(
  h4Completed: Candle[],
  window: Candle[],
  config: StrategyConfig,
  position: AdaptivePosition,
  opts: { lastBarForming?: boolean; levelChangedAt?: string | number | null; tickPrice?: number | null } = {},
): AdaptiveStep {
  const p = config.indicators.adaptive;
  const lastBar = window[window.length - 1];
  const price = lastBar?.close ?? 0;
  const start = position.trailing_stop !== null && Number(position.trailing_stop) > 0 ? Number(position.trailing_stop) : null;
  const idle: AdaptiveStep = { exit: { exit: false, reason: "", price, kind: "none" }, trailing_stop: start, changed: false, partial: null };
  if (!lastBar) return idle;

  const bucket = timeframeMs(TREND_TIMEFRAME);
  const hourMs = timeframeMs(ENTRY_TIMEFRAME);
  const atrSeries = h4Completed.length ? atrEma(h4Completed, p.atrPeriod) : [];
  const indexByBucket = new Map<number, number>();
  for (let k = 0; k < h4Completed.length; k += 1) indexByBucket.set(h4Completed[k].ts, k);

  const entry = position.avg_price;
  const atr4h = atrSeries.length ? atrSeries[atrSeries.length - 1] : null;
  const partialDone = Number(position.partial_exit_done ?? 0) === 1;
  const highest = position.highest_price ?? null;
  const entryMs = position.opened_at == null
    ? NaN
    : typeof position.opened_at === "number"
      ? position.opened_at
      : Date.parse(String(position.opened_at).replace(" ", "T") + "Z");

  const levelChangedMs = typeof opts.levelChangedAt === "number"
    ? opts.levelChangedAt
    : opts.levelChangedAt
      ? Date.parse(String(opts.levelChangedAt).replace(" ", "T") + "Z")
      : NaN;
  const hasLevelChange = Number.isFinite(levelChangedMs);

  // ------------------------------------------------------------------
  // 1. ЧАСТИЧНЫЙ ВЫХОД (Вариант Б).
  //    При росте на +1×ATR от входа продаём долю позиции (doubleExit.partialExitRatio,
  //    по умолчанию 0.8), переносим стоп на безубыток, остаток держим на
  //    трейлинге от пика. Доля берётся из конфига стратегии, а не зашита в коде.
  // ------------------------------------------------------------------
  const doubleExit = config.exit.doubleExit as typeof config.exit.doubleExit & { partialTakeAtrMult?: number };
  const partialEnabled = doubleExit?.enabled !== false;
  const partialTakeMult = Number(doubleExit?.partialTakeAtrMult) > 0 ? Number(doubleExit.partialTakeAtrMult) : 1;
  // After the partial exit the runner uses its own tighter ATR multiplier
  // (default 2.2×) and trails from the peak HIGH, so a strong pump is kept
  // while a pullback gives back far less than the pre-partial 3.5× trail.
  const partialTrailMult = Number(p.partialTrailMult) > 0 ? Number(p.partialTrailMult) : 2.2;
  const rawPartial = Number(config.exit.doubleExit?.partialExitRatio);
  const partialRatio = Number.isFinite(rawPartial) && rawPartial > 0 && rawPartial < 1 ? rawPartial : 0.8;
  const partialPct = Math.round(partialRatio * 100);
  // Actual entry fee when known; otherwise the standard cost model.
  const breakEvenPct = breakevenCostPct(position.entry_fee_pct ?? null);
  const partialTarget = atr4h && atr4h > 0 ? roundPrice(entry + partialTakeMult * atr4h) : 0;
  if (partialEnabled && !partialDone && partialTarget > 0 && price >= partialTarget) {
    const newTrailing = highest ? roundPrice(highest - partialTrailMult * atr4h) : roundPrice(entry - partialTrailMult * atr4h);
    // Break-even after commissions/slippage, not raw entry: otherwise the
    // runner closing at entry still loses the round-trip cost.
    const breakEvenStop = roundPrice(entry * (1 + breakEvenPct / 100));
    return {
      exit: {
        exit: true,
        reason: `Частичный выход ${partialPct}%: цена +${partialTakeMult}×ATR (${partialTarget})`,
        // Limit take-profit at the target level (maker fill, no taker slippage).
        price: partialTarget,
        kind: "target",
        partial_exit_ratio: partialRatio,
      },
      trailing_stop: newTrailing,
      changed: true,
      partial: { ratio: partialRatio, newStop: breakEvenStop, newTrailing },
    };
  }

  // ------------------------------------------------------------------
  // 2. Хард-стоп: после частичного выхода — на безубытке, иначе —
  //    ЗАФИКСИРОВАННЫЙ стоп входа (initialStopMult × ATR на момент входа,
  //    он же сохранён в positions.stop_loss). Пересчитывать его от текущего
  //    ATR каждый цикл нельзя: при сжатии волатильности стоп подтягивался к
  //    цене и выбивал позицию раньше (XLM: -5.18 % превратились в -4.76 %).
  // ------------------------------------------------------------------
  let hard: number;
  if (partialDone) {
    // Break-even after costs. Legacy positions stored raw entry here, so use
    // the fee-aware floor unless the stop was already moved higher.
    const breakEvenFloor = roundPrice(entry * (1 + breakEvenPct / 100));
    const storedStop = Number(position.stop_loss);
    hard = Number.isFinite(storedStop) && storedStop >= breakEvenFloor ? storedStop : breakEvenFloor;
  } else if (p.initialStopMult > 0) {
    const fixedStop = Number(position.stop_loss);
    if (Number.isFinite(fixedStop) && fixedStop > 0 && fixedStop < entry) {
      hard = fixedStop;
    } else if (atr4h) {
      hard = entry - p.initialStopMult * atr4h;
    } else {
      hard = 0;
    }
  } else {
    hard = 0;
  }

  let stop = start;
  let changed = false;
  const tickPrice = Number(opts.tickPrice);
  const hasTick = Number.isFinite(tickPrice) && tickPrice > 0;

  for (let n = 0; n < window.length; n += 1) {
    const bar = window[n];
    const forming = !!opts.lastBarForming && n === window.length - 1;
    // Bars that had already closed before the last level change cannot testify
    // about the new level at all. The bar that was open when the level moved is
    // ambiguous with an intrabar low: its earlier low may belong to the period
    // before the stop/breakeven existed, so only the price after the change is
    // used for it (the current tick on a forming bar, the close otherwise).
    if (hasLevelChange && bar.ts + hourMs <= levelChangedMs) continue;
    const barHasLevelChange = hasLevelChange && bar.ts <= levelChangedMs && bar.ts + hourMs > levelChangedMs;
    let lowForHard: number;
    let hardFill: number;
    if (barHasLevelChange) {
      const afterChangePrice = forming && hasTick ? tickPrice : bar.close;
      lowForHard = afterChangePrice;
      hardFill = afterChangePrice;
    } else {
      // Hard stop is a resting stop order: trigger on the intrabar LOW (or the
      // current tick on the forming bar), not on the hourly close. Waiting for
      // the close let a losing trade overshoot the stop by a full candle.
      lowForHard = forming && hasTick ? Math.min(bar.low, tickPrice) : bar.low;
      hardFill = Math.min(bar.open, hard);
    }
    if (hard > 0 && lowForHard <= hard) {
      return {
        exit: { exit: true, kind: "stop", reason: `Стоп-лосс ${roundPrice(hard)}`, price: roundPrice(hardFill) },
        trailing_stop: stop,
        changed,
        partial: null,
      };
    }
    if (forming) continue;
    if (stop !== null && bar.close < stop) {
      // Close-based exit: fill at that close, or at the open if it gapped below.
      const fill = Math.min(bar.open, bar.close);
      return {
        exit: { exit: true, kind: "stop", reason: `Трейлинг-стоп ${roundPrice(stop)}`, price: roundPrice(fill) },
        trailing_stop: stop,
        changed,
        partial: null,
      };
    }
    // The last hour of a 4h bucket closes it: ratchet with that bucket's close.
    const bucketStart = Math.floor(bar.ts / bucket) * bucket;
    if (bar.ts + hourMs >= bucketStart + bucket) {
      const k = indexByBucket.get(bucketStart);
      if (k !== undefined) {
        const atr = atrSeries[k];
        if (atr !== null && atr > 0) {
          let candidate: number;
          if (partialDone && highest) {
            // После частичного выхода — трейлинг от максимума (high) с более
            // узким множителем partialTrailMult (по умолчанию 2.2×ATR).
            candidate = roundPrice(highest - partialTrailMult * atr);
          } else {
            candidate = h4Completed[k].close - p.atrMult * atr;
          }
          if (stop === null || candidate > stop) {
            stop = candidate;
            changed = true;
          }
        }
      }
    }
  }

  // Fixed target: checked on the bar high, the same way decideExit does it.
  // The stop is checked above, per bar, so a bar that hit both levels counts
  // as a stop — the conservative reading when the order inside the bar is
  // unknown.
  const target = Number(position.take_profit);
  if (target > 0) {
    for (const bar of window) {
      if (hasLevelChange && bar.ts + hourMs <= levelChangedMs) continue;
      if (Number.isFinite(entryMs) && bar.ts <= entryMs) continue;
      if (bar.high >= target) {
        return {
          exit: {
            exit: true,
            kind: "target",
            reason: `Тейк-профит ${roundPrice(target)}`,
            price: roundPrice(Math.max(bar.open, target)),
          },
          trailing_stop: stop,
          changed,
          partial: null,
        };
      }
    }
  }

  if (p.momentumExit !== 0 && h4Completed.length > p.lookback) {
    const mom = last(roc(h4Completed.map((c) => c.close), p.lookback));
    if (mom !== null && mom < p.momentumExit) {
      return {
        exit: { exit: true, kind: "indicator", reason: `Момент 4h ${fmtPct(mom)} < ${fmtPct(p.momentumExit)}`, price },
        trailing_stop: stop,
        changed,
        partial: null,
      };
    }
  }
  return { exit: idle.exit, trailing_stop: stop, changed, partial: null };
}
