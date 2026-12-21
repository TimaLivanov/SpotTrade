import type { Candle, MarketFilterConfig } from "./types";

export interface MarketFilterInput {
  price: number;
  /** ATR of completed 4h bars, in quote currency. */
  atr4h: number | null;
  /** 1h candles (oldest first); the last 24 are used for turnover. */
  candles: Candle[];
  /** Completed BTC daily closes, oldest first. */
  btcDailyCloses?: number[] | null;
  /** Completed coin daily closes, oldest first. */
  dailyCloses?: number[] | null;
  config: MarketFilterConfig;
  /** Filled with the measured values for the signal card / AI context. */
  features: Record<string, unknown>;
}

export interface MarketFilterResult {
  /** Non-null = refuse the entry, the text is the reason shown to the user. */
  blocked: string | null;
  /** Size multiplier: 1 = full, < 1 = the market is weak. */
  sizeFactor: number;
  reasons: string[];
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/**
 * Market-level entry filter, independent of the coin's own momentum:
 *
 *  - BTC regime: a falling BTC (30-day return or drawdown from the 30-day
 *    high) either halves the size or blocks new longs. Alts fall with BTC;
 *    buying them into a BTC slide was the bulk of the December losses.
 *  - Liquidity: a coin whose 24h turnover is below the floor cannot be exited
 *    at a fair price when the stop fires.
 *  - Volatility corridor: ATR(4h) as % of price must be inside [min, max].
 *    Too sleepy = no edge after fees, too hot = the stop is a coin flip.
 *
 * The function is pure: the engine and the backtest call it with the same
 * inputs, so a filter that wins in a backtest behaves the same in demo.
 */
export function applyMarketFilter(input: MarketFilterInput): MarketFilterResult {
  const cfg = input.config;
  const reasons: string[] = [];
  if (!cfg || cfg.enabled === false) return { blocked: null, sizeFactor: 1, reasons };

  const { price, atr4h, candles, btcDailyCloses, features } = input;
  let sizeFactor = 1;

  // 1. BTC regime — only lowers risk, never adds it.
  if (cfg.btcRegimeMode !== "off" && btcDailyCloses && btcDailyCloses.length >= 31) {
    const closes = btcDailyCloses;
    const now = closes[closes.length - 1];
    const past = closes[closes.length - 1 - 30];
    const ret30 = past > 0 ? ((now - past) / past) * 100 : 0;
    const peak = Math.max(...closes.slice(-31));
    const drawdown = peak > 0 ? ((peak - now) / peak) * 100 : 0;
    const weak = ret30 < -Math.abs(cfg.btcDailyDropPct || 0) || drawdown > Math.abs(cfg.btcDrawdownPct || 0);
    features.btcFilterReturn30dPct = Math.round(ret30 * 10) / 10;
    features.btcFilterDrawdown30dPct = Math.round(drawdown * 10) / 10;
    features.btcFilterWeak = weak ? 1 : 0;
    if (weak) {
      if (cfg.btcRegimeMode === "block") {
        return {
          blocked: `❌ BTC слабый (${ret30.toFixed(1)}% за 30 дн., просадка ${drawdown.toFixed(1)}%) — новые лонги не открываем`,
          sizeFactor: 0,
          reasons,
        };
      }
      sizeFactor = clamp01(Number(cfg.btcWeakSizeFactor) || 0.5);
      reasons.push(
        `⚠️ BTC слабый (${ret30.toFixed(1)}% за 30 дн., просадка ${drawdown.toFixed(1)}%) — размер ×${sizeFactor.toFixed(2)}`,
      );
    }
  }

  // 2. Liquidity: 24h quote turnover from the 1h bars (base volume × close).
  if (cfg.minTurnoverQuote > 0 && candles.length >= 24) {
    let turnover = 0;
    for (let i = candles.length - 24; i < candles.length; i += 1) {
      const c = candles[i];
      turnover += Math.max(0, Number(c.volume) || 0) * (Number(c.close) || 0);
    }
    features.turnover24hQuote = Math.round(turnover);
    if (turnover < cfg.minTurnoverQuote) {
      return {
        blocked: `❌ Низкая ликвидность: оборот 24ч ${Math.round(turnover / 1000)}k < ${Math.round(cfg.minTurnoverQuote / 1000)}k USDT`,
        sizeFactor: 0,
        reasons,
      };
    }
  }

  // 3. Volatility corridor for the ATR-based stop.
  if (atr4h && atr4h > 0 && price > 0) {
    const atrPct = (atr4h / price) * 100;
    features.atrFilterPct = Math.round(atrPct * 100) / 100;
    const minPct = Math.max(0, Number(cfg.minAtrPct) || 0);
    const maxPct = Math.max(0, Number(cfg.maxAtrPct) || 0);
    if (minPct > 0 && atrPct < minPct) {
      return {
        blocked: `❌ Слишком низкая волатильность: ATR 4h ${atrPct.toFixed(2)}% < ${minPct}% — после комиссий нет края`,
        sizeFactor: 0,
        reasons,
      };
    }
    if (maxPct > 0 && atrPct > maxPct) {
      return {
        blocked: `❌ Перегрев волатильности: ATR 4h ${atrPct.toFixed(2)}% > ${maxPct}% — стоп превращается в монетку`,
        sizeFactor: 0,
        reasons,
      };
    }
  }

  // 4. Coin's own 30-day trend: a falling coin is not a dip, it is the trend.
  if (cfg.minCoinReturn30dPct !== 0 && input.dailyCloses && input.dailyCloses.length >= 31) {
    const closes = input.dailyCloses;
    const now = closes[closes.length - 1];
    const past = closes[closes.length - 1 - 30];
    const ret30 = past > 0 ? ((now - past) / past) * 100 : 0;
    features.coinFilterReturn30dPct = Math.round(ret30 * 10) / 10;
    if (ret30 < cfg.minCoinReturn30dPct) {
      return {
        blocked: `❌ Монета падает за 30 дн. (${ret30.toFixed(1)}% < ${cfg.minCoinReturn30dPct}%) — лонги не открываем`,
        sizeFactor: 0,
        reasons,
      };
    }
  }

  if (sizeFactor < 1) reasons.push(`⚠️ Фильтр рынка: размер ×${sizeFactor.toFixed(2)}`);
  return { blocked: null, sizeFactor, reasons };
}
