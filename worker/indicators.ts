import type { Candle } from "./types";

export function sma(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = [];
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    out.push(i >= period - 1 ? sum / period : null);
  }
  return out;
}

export function ema(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = [];
  const k = 2 / (period + 1);
  let prev: number | null = null;
  for (let i = 0; i < values.length; i += 1) {
    if (i < period - 1) {
      out.push(null);
      continue;
    }
    if (prev === null) {
      const slice = values.slice(0, period);
      prev = slice.reduce((a, b) => a + b, 0) / period;
    } else {
      prev = values[i] * k + prev * (1 - k);
    }
    out.push(prev);
  }
  return out;
}

export function rsi(values: number[], period = 14): (number | null)[] {
  const out: (number | null)[] = [];
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 0; i < values.length; i += 1) {
    if (i === 0) {
      out.push(null);
      continue;
    }
    const diff = values[i] - values[i - 1];
    const gain = Math.max(diff, 0);
    const loss = Math.max(-diff, 0);
    if (i < period) {
      avgGain += gain;
      avgLoss += loss;
      out.push(null);
      if (i === period - 1) {
        avgGain /= period;
        avgLoss /= period;
      }
      continue;
    }
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    if (avgLoss === 0) {
      out.push(100);
    } else {
      const rs = avgGain / avgLoss;
      out.push(100 - 100 / (1 + rs));
    }
  }
  return out;
}

export function atrEma(candles: Candle[], period = 14): (number | null)[] {
  const tr: number[] = [];
  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    if (i === 0) {
      tr.push(c.high - c.low);
      continue;
    }
    const prevClose = candles[i - 1].close;
    tr.push(
      Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose)),
    );
  }
  return ema(tr, period);
}

export function macd(
  values: number[],
  fast = 12,
  slow = 26,
  signalPeriod = 9,
): { line: (number | null)[]; signal: (number | null)[]; histogram: (number | null)[] } {
  const fastLine = ema(values, fast);
  const slowLine = ema(values, slow);
  const line = values.map((_, i) =>
    fastLine[i] !== null && slowLine[i] !== null ? (fastLine[i] as number) - (slowLine[i] as number) : null,
  );
  const clean = line.map((v) => v ?? 0);
  const signal = ema(clean, signalPeriod).map((v, i) => (line[i] === null ? null : v));
  const histogram = line.map((v, i) =>
    v !== null && signal[i] !== null ? v - (signal[i] as number) : null,
  );
  return { line, signal, histogram };
}

export function bollinger(
  values: number[],
  period = 20,
  stdDev = 2,
): { middle: (number | null)[]; upper: (number | null)[]; lower: (number | null)[] } {
  const middle = sma(values, period);
  const upper: (number | null)[] = [];
  const lower: (number | null)[] = [];
  for (let i = 0; i < values.length; i += 1) {
    if (middle[i] === null) {
      upper.push(null);
      lower.push(null);
      continue;
    }
    const slice = values.slice(i - period + 1, i + 1);
    const mean = middle[i] as number;
    const variance = slice.reduce((acc, v) => acc + (v - mean) ** 2, 0) / period;
    const sd = Math.sqrt(variance);
    upper.push(mean + stdDev * sd);
    lower.push(mean - stdDev * sd);
  }
  return { middle, upper, lower };
}

export function last<T>(series: (T | null)[]): T | null {
  for (let i = series.length - 1; i >= 0; i -= 1) {
    if (series[i] !== null) return series[i] as T;
  }
  return null;
}

export function prev<T>(series: (T | null)[], offset = 1): T | null {
  for (let i = series.length - 1 - offset; i >= 0; i -= 1) {
    if (series[i] !== null) return series[i] as T;
  }
  return null;
}

export function volumeRatio(candles: Candle[], lookback = 20): number {
  if (candles.length < lookback + 1) return 1;
  const recent = candles.slice(-lookback - 1, -1).map((c) => c.volume);
  const avg = recent.reduce((a, b) => a + b, 0) / recent.length;
  if (!avg) return 1;
  return candles[candles.length - 1].volume / avg;
}

export function atr(candles: Candle[], period = 14): (number | null)[] {
  const out: (number | null)[] = [];
  
  for (let i = 0; i < candles.length; i++) {
    if (i < period - 1) {
      out.push(null);
      continue;
    }
    
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const high = candles[j].high;
      const low = candles[j].low;
      const prevClose = j > 0 ? candles[j - 1].close : high;
      
      const tr = Math.max(
        high - low,
        Math.abs(high - prevClose),
        Math.abs(low - prevClose)
      );
      
      sum += tr;
    }
    
    out.push(sum / period);
  }
  
  return out;
}

export function volumeSpike(
  candles: Candle[],
  lookback = 20,
  spikeThreshold = 3.0
): { signal: "buy" | "sell" | "hold"; strength: number; volume: number; ratio: number } {
  if (candles.length < lookback + 2) {
    return { signal: "hold", strength: 0, volume: 0, ratio: 0 };
  }
  
  const currentVolume = candles[candles.length - 1].volume;
  
  // Рассчитываем средний объем за lookback период (без текущего и предыдущего)
  const avgVolume = candles.slice(-lookback - 2, -2).reduce((sum, c) => sum + c.volume, 0) / lookback;
  
  if (!avgVolume) return { signal: "hold", strength: 0, volume: currentVolume, ratio: 0 };
  
  // Проверяем, есть ли всплеск объема
  const volumeRatio = currentVolume / avgVolume;
  const priceChange = candles[candles.length - 1].close - candles[candles.length - 2].close;
  const priceChangePercent = (priceChange / candles[candles.length - 2].close) * 100;
  
  // Всплеск объема + движение цены
  if (volumeRatio > spikeThreshold && Math.abs(priceChangePercent) > 1.5) {
    const trend = priceChange > 0 ? "buy" : "sell";
    const strength = Math.min(volumeRatio * Math.abs(priceChangePercent) / 20, 1);
    return { signal: trend, strength, volume: currentVolume, ratio: volumeRatio };
  }
  
  return { signal: "hold", strength: 0, volume: currentVolume, ratio: volumeRatio };
}

export function trendStrength(values: number[], period = 20): number {
  if (values.length < period + 1) return 0;
  
  const recent = values.slice(-period);
  const prev = values.slice(-period - 1, -1);
  
  const recentAvg = recent.reduce((a, b) => a + b, 0) / period;
  const prevAvg = prev.reduce((a, b) => a + b, 0) / period;
  
  return (recentAvg - prevAvg) / prevAvg;
}

export function multiTimeframeTrend(
  candles: Candle[],
  periods: number[] = [5, 10, 20],
  threshold = 0.02
): { signal: "buy" | "sell" | "hold"; strength: number; trends: number[] } {
  if (candles.length < Math.max(...periods) + 10) {
    return { signal: "hold", strength: 0, trends: [] };
  }
  
  const closes = candles.map(c => c.close);
  const trends = periods.map(period => trendStrength(closes, period));
  const avgTrend = trends.reduce((a, b) => a + b, 0) / trends.length;
  
  // Подсчитываем количество восходящих и нисходящих трендов
  const upTrends = trends.filter(t => t > threshold).length;
  const downTrends = trends.filter(t => t < -threshold).length;
  
  if (upTrends >= periods.length * 0.6) {
    return { signal: "buy", strength: Math.min(avgTrend * 10, 1), trends };
  } else if (downTrends >= periods.length * 0.6) {
    return { signal: "sell", strength: Math.min(Math.abs(avgTrend) * 10, 1), trends };
  }
  
  return { signal: "hold", strength: 0, trends };
}

// ---------------------------------------------------------------------------
// AdaptiveTrend building blocks (arXiv 2602.11708): momentum, ATR trailing
// stop, relative strength and the BTC regime. Pure functions — the same code
// runs in the live engine and in the backtest replay.
// ---------------------------------------------------------------------------

/**
 * Rate of change over `lookback` bars, in %: (P_t − P_{t−L}) / P_{t−L} × 100.
 * This is the paper's momentum score (Eq. 2); the threshold is applied by the
 * caller so the same series serves both the entry test and the diagnostics.
 */
export function roc(values: number[], lookback: number): (number | null)[] {
  const out: (number | null)[] = [];
  const n = Math.max(1, Math.floor(lookback));
  for (let i = 0; i < values.length; i += 1) {
    const base = i - n >= 0 ? values[i - n] : null;
    out.push(base !== null && base > 0 ? ((values[i] - base) / base) * 100 : null);
  }
  return out;
}

/**
 * ATR trailing stop (Eq. 3): S_t = max(S_{t−1}, P_t − α·ATR_t). The stop only
 * ever rises; the position is closed when price closes below it. `prevStop`
 * is null on the bar the position was opened — the stop then starts at
 * entry − α·ATR.
 */
export function trailingStop(prevStop: number | null, price: number, atrValue: number, mult: number): number {
  const candidate = price - mult * atrValue;
  return prevStop === null || !Number.isFinite(prevStop) ? candidate : Math.max(prevStop, candidate);
}

/**
 * Relative strength of an asset against a benchmark over the same window,
 * as a ratio of growth factors: 1.0 = moved exactly like the benchmark,
 * 1.1 = outperformed by 10 points, 0.9 = lagged by 10. Null when either
 * series is too short.
 */
export function relativeStrength(asset: number[], benchmark: number[], lookback: number): number | null {
  const n = Math.max(1, Math.floor(lookback));
  if (asset.length <= n || benchmark.length <= n) return null;
  const a0 = asset[asset.length - 1 - n];
  const a1 = asset[asset.length - 1];
  const b0 = benchmark[benchmark.length - 1 - n];
  const b1 = benchmark[benchmark.length - 1];
  if (!(a0 > 0) || !(a1 > 0) || !(b0 > 0) || !(b1 > 0)) return null;
  return (a1 / a0) / (b1 / b0);
}

/**
 * Per-bar Sharpe of a return series (mean / stdev, not annualised). Used to
 * rank coins by the quality of their recent trend, the way the paper ranks
 * candidates by the rolling Sharpe of the strategy on each of them.
 */
export function sharpe(returns: number[]): number | null {
  if (returns.length < 5) return null;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / (returns.length - 1);
  const sd = Math.sqrt(variance);
  if (!(sd > 0)) return null;
  return mean / sd;
}

/** Simple per-bar returns of a close series over the last `lookback` bars. */
export function recentReturns(closes: number[], lookback: number): number[] {
  const out: number[] = [];
  const from = Math.max(1, closes.length - Math.max(1, Math.floor(lookback)));
  for (let i = from; i < closes.length; i += 1) {
    const p = closes[i - 1];
    if (p > 0) out.push((closes[i] - p) / p);
  }
  return out;
}

export function volatilityBreakout(
  candles: Candle[],
  atrPeriod = 14,
  breakoutThreshold = 2.0
): { signal: "buy" | "sell" | "hold"; strength: number; atr: number; atrRatio: number } {
  if (candles.length < atrPeriod + 5) {
    return { signal: "hold", strength: 0, atr: 0, atrRatio: 0 };
  }
  
  const atrValues = atr(candles, atrPeriod);
  const currentAtr = last(atrValues);
  const previousAtr = prev(atrValues);
  
  if (!currentAtr || !previousAtr) {
    return { signal: "hold", strength: 0, atr: currentAtr || 0, atrRatio: 0 };
  }
  
  const atrRatio = currentAtr / previousAtr;
  const priceChange = Math.abs(candles[candles.length - 1].close - candles[candles.length - 2].close);
  const priceChangePercent = (priceChange / candles[candles.length - 2].close) * 100;
  
  if (atrRatio > breakoutThreshold && priceChangePercent > 2) {
    const trend = candles[candles.length - 1].close > candles[candles.length - 2].close ? "buy" : "sell";
    const strength = Math.min(atrRatio * priceChangePercent / 10, 1);
    return { signal: trend, strength, atr: currentAtr, atrRatio };
  }
  
  return { signal: "hold", strength: 0, atr: currentAtr, atrRatio };
}
