import { atrEma, last } from "./indicators";
import type { Candle } from "./types";

/**
 * Fixed timeframes for every strategy — not a setting.
 *
 *   4h  direction: is this market rising, falling or going sideways?
 *   1h  entry:     the strategy's indicators look for the setup here.
 *
 * A spot bot without shorts has one job in a falling market: stay out. The
 * higher timeframe answers exactly that question and nothing else; it never
 * times the entry. The lower timeframe does, inside the window the higher one
 * allows.
 */
export const ENTRY_TIMEFRAME = "1h";
export const TREND_TIMEFRAME = "4h";
/**
 * Daily bars: the scale of the market regime and of relative strength against
 * BTC (30 and 60 days). One cached request per symbol per half hour.
 */
export const DAILY_TIMEFRAME = "1d";

const TIMEFRAME_MS: Record<string, number> = {
  "1m": 60_000,
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "4h": 4 * 60 * 60_000,
  "1d": 24 * 60 * 60_000,
};

export function timeframeMs(timeframe: string): number {
  return TIMEFRAME_MS[timeframe] ?? TIMEFRAME_MS[ENTRY_TIMEFRAME];
}

/**
 * Build higher-timeframe bars out of lower ones (1h → 4h).
 *
 * Buckets are aligned to UTC midnight, exactly like the venues' own 4h
 * candles, so the result is the same data the exchange would return — without
 * spending a request on it. The last bucket may still be forming, same as a
 * live candle. Gaps in the source simply make a bucket out of fewer bars.
 */
export function aggregateCandles(candles: Candle[], target: string, source: string = ENTRY_TIMEFRAME): Candle[] {
  const bucket = timeframeMs(target);
  if (bucket <= timeframeMs(source)) return candles.slice();
  const out: Candle[] = [];
  let current: Candle | null = null;
  let currentBucket = -1;
  for (const c of candles) {
    const b = Math.floor(c.ts / bucket);
    if (b !== currentBucket) {
      if (current) out.push(current);
      currentBucket = b;
      current = { ts: b * bucket, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume };
    } else if (current) {
      current.high = Math.max(current.high, c.high);
      current.low = Math.min(current.low, c.low);
      current.close = c.close;
      current.volume += c.volume;
    }
  }
  if (current) out.push(current);
  return out;
}

export type Trend4h = "up" | "down" | "flat";

export interface TrendReading {
  /** null = not enough bars to tell. */
  trend: Trend4h | null;
  /** (SMA fast − SMA slow) / SMA slow, %. */
  spread_pct: number | null;
  /** The sideways band the spread had to clear, %. */
  band_pct: number | null;
  bars: number;
}

/** Two days against four and a bit: short enough to turn, long enough not to flicker. */
const FAST_BARS = 12;
const SLOW_BARS = 26;

/**
 * Direction of the higher timeframe: a fast and a slow simple average of
 * closes. "Flat" is the band where the two averages are closer than half the
 * bar's typical range (ATR) — a volatile coin needs a wider move before we
 * call it a trend, a quiet one does not. The band is clamped so it can never
 * vanish nor swallow a real trend.
 */
export function higherTrend(candles: Candle[]): TrendReading {
  if (candles.length < SLOW_BARS + 1) return { trend: null, spread_pct: null, band_pct: null, bars: candles.length };
  const closes = candles.map((c) => c.close);
  const fast = sma(closes, FAST_BARS);
  const slow = sma(closes, SLOW_BARS);
  const price = closes[closes.length - 1];
  if (!fast || !slow || !(price > 0)) return { trend: null, spread_pct: null, band_pct: null, bars: candles.length };

  const spread = ((fast - slow) / slow) * 100;
  const atr = last(atrEma(candles, 14));
  const atrPct = atr && atr > 0 ? (atr / price) * 100 : 0.6;
  const band = Math.min(1.5, Math.max(0.15, 0.5 * atrPct));

  const trend: Trend4h = spread > band ? "up" : spread < -band ? "down" : "flat";
  return {
    trend,
    spread_pct: Math.round(spread * 100) / 100,
    band_pct: Math.round(band * 100) / 100,
    bars: candles.length,
  };
}

function sma(values: number[], period: number): number | null {
  if (values.length < period) return null;
  let sum = 0;
  for (let i = values.length - period; i < values.length; i += 1) sum += values[i];
  return sum / period;
}
