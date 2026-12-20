/**
 * Market pulse for the dashboard: where BTC stands and which liquid coins are
 * the strongest against it over a chosen window (7 / 15 / 30 days).
 *
 * Everything is read on closed daily closes from the shared candle cache
 * (`candle_cache`, TTL 30 min), the same numbers the auto-selection review
 * and the AdaptiveTrend gates use, so the dashboard and the bots agree on what
 * "strong" and "bear market" mean. A cold pool costs one request per coin; a
 * warm one costs two (pair list + tickers). The last result is kept in D1 and
 * served as a stale fallback when the data sources are paused or the
 * per-invocation request budget is already spent.
 */
import { getSetting, setSetting } from "./db";
import {
  allSourcesPaused,
  fetchCandles,
  subrequestBudgetLeft,
  type Ticker,
} from "./exchanges";
import { relativeStrength } from "./indicators";
import { aggregateCandles, DAILY_TIMEFRAME, ENTRY_TIMEFRAME, higherTrend, timeframeMs } from "./timeframes";
import { BENCHMARK, liquidCoins } from "./autoselect";
import { mergeConfig, type Candle, type Env } from "./types";
import { isAdaptiveEngine } from "./profiles";

export const PULSE_WINDOWS = [7, 15, 30] as const;
export type PulseWindow = (typeof PULSE_WINDOWS)[number];
export const PULSE_DEFAULT_WINDOW: PulseWindow = 15;
/** Most liquid pairs considered (same pool as the auto-selection review). */
const POOL_TOP = 30;
const DAILY_LIMIT = 90;
/** Requests a cold pulse may need: pairs + tickers + BTC daily + BTC 1h + pool. */
const PULSE_BUDGET = POOL_TOP + 4;
/** Fresh results are reused for a minute; the dashboard polls every 60 s. */
const MEMORY_TTL_MS = 60_000;
/** A stored result older than this is no longer shown, even as a fallback. */
const STORED_TTL_MS = 6 * 60 * 60_000;
const STORED_KEY = "market_pulse";
const FETCH_BATCH = 5;

export type MarketRegime = "bull" | "bear" | "sideways";

export interface PulseBtc {
  price: number;
  change24h: number;
  /** Return over the selected window on closed daily closes, %. */
  window_return_pct: number | null;
  regime: MarketRegime | null;
  regime_days: number;
  regime_return_pct: number | null;
  regime_bull_pct: number;
  regime_bear_pct: number;
  /** The engine's own 4h direction reading (SMA 12 / 26 with an ATR band). */
  trend4h: "up" | "down" | "flat" | null;
}

export interface PulseLeader {
  symbol: string;
  base: string;
  rank: number;
  price: number;
  change24h: number;
  volume24h: number;
  /** Relative strength against BTC over the window: 1.0 = moved like BTC. */
  rs: number | null;
  return_pct: number | null;
  /** rs >= 1: the coin outperformed BTC over the window. */
  stronger: boolean;
}

export interface MarketPulse {
  updated_at: string;
  /** Served from the stored copy because the live one could not be built. */
  stale: boolean;
  exchange: string;
  quote: string;
  source: string;
  window_days: number;
  btc: PulseBtc;
  leaders: PulseLeader[];
  pool: number;
  ranked: number;
  stronger_total: number;
  note: string | null;
}

interface StoredPulse {
  at: number;
  data: MarketPulse;
}

const memory = new Map<string, { at: number; data: MarketPulse }>();

export function normalizePulseWindow(value: unknown): PulseWindow {
  const n = Number(value);
  return (PULSE_WINDOWS as readonly number[]).includes(n) ? (n as PulseWindow) : PULSE_DEFAULT_WINDOW;
}

function pct(now: number, past: number): number | null {
  return past > 0 && now > 0 ? ((now - past) / past) * 100 : null;
}

function round(v: number | null, digits = 2): number | null {
  return v === null || !Number.isFinite(v) ? null : Math.round(v * 10 ** digits) / 10 ** digits;
}

/**
 * Regime thresholds the running bots actually trade with: the first running
 * adaptive bot's `regimeDays / regimeBullPct / regimeBearPct`, else the
 * defaults. The dashboard badge then says the same thing the engine does.
 */
async function regimeParams(env: Env): Promise<{ days: number; bullPct: number; bearPct: number }> {
  try {
    const rows = await env.DB.prepare(
      "SELECT s.params AS params FROM bots b JOIN strategies s ON s.id = b.strategy_id WHERE b.status = 'running' LIMIT 10",
    ).all<{ params: string }>();
    for (const row of rows.results ?? []) {
      const cfg = mergeConfig(row.params);
      if (!isAdaptiveEngine(cfg)) continue;
      const p = cfg.indicators.adaptive;
      if (p.regimeDays > 0) {
        return {
          days: Math.round(p.regimeDays),
          bullPct: p.regimeBullPct,
          bearPct: p.regimeBearPct,
        };
      }
    }
  } catch {
    // fall through to the defaults
  }
  return { days: 30, bullPct: 10, bearPct: 10 };
}

async function loadStored(env: Env): Promise<StoredPulse | null> {
  try {
    const raw = await getSetting(env.DB, STORED_KEY, "");
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredPulse;
    if (!parsed?.data || Date.now() - parsed.at > STORED_TTL_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function inBatches<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  }
  return out;
}

/**
 * Build (or reuse) the market pulse. Never throws for data problems: a paused
 * source or an exhausted budget yields the stored copy marked `stale`, or an
 * error only when there is nothing to show at all.
 */
export async function marketPulse(
  env: Env,
  exchange: string,
  quote: string,
  windowDays: PulseWindow,
  limit = 4,
): Promise<MarketPulse> {
  const key = `${windowDays}|${limit}`;
  const cached = memory.get(key);
  if (cached && Date.now() - cached.at < MEMORY_TTL_MS) return cached.data;

  const stored = await loadStored(env);
  // Isolates do not share memory: a copy another isolate wrote a few seconds
  // ago is as good as a fresh one and costs one D1 read instead of the pool.
  if (stored && stored.data.window_days === windowDays && Date.now() - stored.at < MEMORY_TTL_MS) {
    const fresh = stored.data.leaders.length >= limit ? { ...stored.data, leaders: stored.data.leaders.slice(0, limit) } : stored.data;
    memory.set(key, { at: stored.at, data: fresh });
    return fresh;
  }

  const asStale = (note: string): MarketPulse | null => {
    if (!stored) return null;
    const same = stored.data.window_days === windowDays;
    return {
      ...stored.data,
      stale: true,
      note: same ? note : `${note}. Показаны данные за ${stored.data.window_days} дн.`,
    };
  };

  const paused = allSourcesPaused();
  if (paused) {
    const stale = asStale(`Источники данных на паузе (${paused})`);
    if (stale) return stale;
    throw new Error(`Источники данных на паузе (${paused})`);
  }
  if (subrequestBudgetLeft() < PULSE_BUDGET && stored) {
    return asStale("Мало запросов в этом цикле") as MarketPulse;
  }

  const { source, tickers } = await liquidCoins(exchange, quote);
  const bySymbol = new Map<string, Ticker>(tickers.map((t) => [t.symbol, t]));
  const pool: string[] = [];
  for (const t of tickers) {
    if (pool.length >= POOL_TOP) break;
    if (t.symbol !== BENCHMARK) pool.push(t.symbol);
  }

  const dayStart = Math.floor(Date.now() / timeframeMs(DAILY_TIMEFRAME)) * timeframeMs(DAILY_TIMEFRAME);
  const closedCloses = (candles: Candle[]): number[] => candles.filter((c) => c.ts < dayStart).map((c) => c.close);
  const returnOver = (closes: number[], days: number): number | null =>
    closes.length > days ? pct(closes[closes.length - 1], closes[closes.length - 1 - days]) : null;

  let btcCloses: number[] = [];
  let btcHourly: Candle[] = [];
  try {
    [btcCloses, btcHourly] = await Promise.all([
      fetchCandles(env, exchange, BENCHMARK, DAILY_TIMEFRAME, DAILY_LIMIT).then(closedCloses),
      fetchCandles(env, exchange, BENCHMARK, ENTRY_TIMEFRAME, 300),
    ]);
  } catch (error) {
    const stale = asStale(`Нет данных BTC (${error instanceof Error ? error.message : error})`);
    if (stale) return stale;
    throw error;
  }
  if (btcCloses.length <= windowDays) {
    const stale = asStale(`Мало дневных свечей BTC (${btcCloses.length})`);
    if (stale) return stale;
    throw new Error(`Мало дневных свечей BTC (${btcCloses.length} ≤ ${windowDays})`);
  }

  const regimeCfg = await regimeParams(env);
  const btcReturn = returnOver(btcCloses, windowDays);
  const regimeReturn = returnOver(btcCloses, regimeCfg.days);
  const regime: MarketRegime | null =
    regimeReturn === null ? null : regimeReturn > regimeCfg.bullPct ? "bull" : regimeReturn < -regimeCfg.bearPct ? "bear" : "sideways";
  const trend = higherTrend(aggregateCandles(btcHourly, "4h"));
  const btcTicker = bySymbol.get(BENCHMARK);

  const readings = await inBatches(pool, FETCH_BATCH, async (symbol) => {
    if (subrequestBudgetLeft() < 1) return { symbol, rs: null, ret: null };
    try {
      const closes = closedCloses(await fetchCandles(env, exchange, symbol, DAILY_TIMEFRAME, DAILY_LIMIT));
      const rs = closes.length > windowDays ? relativeStrength(closes, btcCloses, windowDays) : null;
      return { symbol, rs: rs !== null && Number.isFinite(rs) ? rs : null, ret: returnOver(closes, windowDays) };
    } catch {
      return { symbol, rs: null, ret: null };
    }
  });
  const ranked = readings
    .filter((r): r is { symbol: string; rs: number; ret: number | null } => r.rs !== null)
    .sort((a, b) => b.rs - a.rs);
  const strongerTotal = ranked.filter((r) => r.rs >= 1).length;

  const leaders: PulseLeader[] = ranked.slice(0, Math.max(1, limit)).map((r, i) => {
    const t = bySymbol.get(r.symbol);
    return {
      symbol: r.symbol,
      base: t?.base ?? r.symbol.split("/")[0],
      rank: i + 1,
      price: t?.price ?? 0,
      change24h: round(t?.change24h ?? 0, 2) ?? 0,
      volume24h: t?.volumeQuote24h ?? 0,
      rs: round(r.rs, 3),
      return_pct: round(r.ret, 1),
      stronger: r.rs >= 1,
    };
  });

  const data: MarketPulse = {
    updated_at: new Date().toISOString(),
    stale: false,
    exchange,
    quote,
    source,
    window_days: windowDays,
    btc: {
      price: btcTicker?.price ?? btcHourly[btcHourly.length - 1]?.close ?? 0,
      change24h: round(btcTicker?.change24h ?? 0, 2) ?? 0,
      window_return_pct: round(btcReturn, 1),
      regime,
      regime_days: regimeCfg.days,
      regime_return_pct: round(regimeReturn, 1),
      regime_bull_pct: regimeCfg.bullPct,
      regime_bear_pct: regimeCfg.bearPct,
      trend4h: trend.trend,
    },
    leaders,
    pool: pool.length,
    ranked: ranked.length,
    stronger_total: strongerTotal,
    note: leaders.length ? null : "Нет данных по монетам пула",
  };
  memory.set(key, { at: Date.now(), data });
  try {
    await setSetting(env.DB, STORED_KEY, JSON.stringify({ at: Date.now(), data } satisfies StoredPulse));
  } catch {
    // a cache write failure must not break the dashboard
  }
  return data;
}
