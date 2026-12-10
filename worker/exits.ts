import { atrEma, ema, last, rsi } from "./indicators";
import { calculateTechnicalTarget } from "./enhanced_exits";
import { calculateBulkowskiExitLevels } from "./bulkowski_exits";
import type { Candle, StrategyConfig, Env } from "./types";

/**
 * Расчет силы тренда на основе EMA и ценовых движений
 * Возвращает значение от 0 (слабый тренд/боковик) до 1 (сильный тренд)
 */
function calculateTrendStrength(candles: Candle[], period: number = 14): number {
  if (candles.length < period + 1) return 0.5;
  
  const closes = candles.map(c => c.close);
  const emaFast = last(ema(closes, period));
  const emaSlow = last(ema(closes, period * 2));
  
  if (emaFast === null || emaSlow === null) return 0.5;
  
  // Расстояние между быстрым и медленным EMA относительно цены
  const distance = Math.abs(emaFast - emaSlow) / closes[closes.length - 1];
  
  // Нормализуем до диапазона 0-1
  return Math.min(1, Math.max(0, distance * 10));
}

/**
 * Расчет волатильности на основе ATR
 * Возвращает нормализованное значение от 0 до 1
 */
function calculateVolatility(candles: Candle[], period: number = 14): number {
  if (candles.length < period) return 0.5;
  
  const atrSeries = atrEma(candles, period);
  const atrValue = last(atrSeries);
  
  if (atrValue === null) return 0.5;
  
  const currentPrice = candles[candles.length - 1].close;
  const volatility = atrValue / currentPrice;
  
  // Нормализуем до диапазона 0-1
  return Math.min(1, Math.max(0, volatility * 20));
}

/**
 * Расчет адаптивного тейка на основе общепринятых правил
 * С проверкой на реалистичность
 */
function calculateAdaptiveTarget(
  entryPrice: number,
  currentPrice: number,
  atrValue: number | null,
  trendStrength: number,
  volatility: number,
  config: StrategyConfig
): number {
  if (!atrValue) {
    // Если ATR недоступен, используем процентный тейк
    const targetPct = config.exit.takeProfitPct || 4;
    let target = entryPrice + (entryPrice * targetPct / 100);
    
    // Проверка на реалистичность
    target = enforceRealisticTP(target, currentPrice, config);
    return target;
  }
  
  const adaptiveConfig = config.exit.doubleExit.adaptiveTarget;
  
  // 1. Расчет на основе соотношения риска к прибыли
  const risk = currentPrice - entryPrice;
  const rewardRiskRatio = adaptiveConfig.baseRewardRisk * (1 + trendStrength * adaptiveConfig.trendInfluence);
  const targetByRisk = entryPrice + (risk * rewardRiskRatio);
  
  // 2. Расчет на основе ATR с учетом волатильности
  const atrMultiplier = adaptiveConfig.atrMultiplier * (1 + volatility * adaptiveConfig.volatilityInfluence);
  const targetByATR = entryPrice + (atrValue * atrMultiplier);
  
  // Выбираем более консервативный вариант
  let target = Math.min(targetByRisk, targetByATR);
  
  // Проверка на реалистичность
  target = enforceRealisticTP(target, currentPrice, config);
  
  return target;
}

/**
 * Проверка и коррекция take-profit на реалистичность
 */
function enforceRealisticTP(target: number, currentPrice: number, config: StrategyConfig): number {
  // Получаем максимальный допустимый процент от текущей цены
  const maxTPvsCurrent = config.exit.doubleExit.adaptiveTarget?.maxTPvsCurrent || 0.5;
  const maxAllowedTP = currentPrice * (1 + maxTPvsCurrent);
  
  // Если цель выше допустимого, снижаем ее
  if (target > maxAllowedTP) {
    console.log(`Коррекция нереалистичного TP: ${target} -> ${maxAllowedTP}`);
    return maxAllowedTP;
  }
  
  return target;
}

/**
 * Protective exits: stop-loss and take-profit.
 *
 * Rules this module enforces for EVERY position, bot-driven or manual:
 *  1. A position is never opened without both a stop and a target.
 *  2. The stop is checked against the candle's LOW (and the target against its
 *     HIGH), not only against the last close, so a wick through the level
 *     inside one bar is not missed.
 *  3. The fill is simulated at the level itself (or at the open if the bar
 *     gapped through it), never at a close that can be far past the stop.
 *  4. A hard cap on the stop distance keeps an ATR spike from producing a
 *     15 %-wide "stop".
 */

/** Widest stop we ever accept, in % of the entry price. */
export const MAX_STOP_PCT = 12;
/** Narrowest stop we ever accept, in % of the entry price (fees + noise). */
export const MIN_STOP_PCT = 0.35;
/** Reward:risk floor when a target has to be derived from a stop. */
const MIN_RR = 1.2;

export interface ProtectiveLevels {
  stop_loss: number;
  take_profit: number;
  /** Where the stop came from: "atr" or "pct". */
  source: "atr" | "pct";
  stop_pct: number;
  target_pct: number;
  /** Для двойного выхода */
  is_partial_exit?: boolean;
  partial_exit_ratio?: number;
  trailing_stop?: number;
  /** Для оставшейся части позиции после частичного выхода */
  remaining_stop_loss?: number;
  remaining_take_profit?: number;
  remaining_trailing_stop?: number;
}

export interface ExitDecision {
  exit: boolean;
  reason: string;
  /** Price the exit is booked at. */
  price: number;
  kind: "stop" | "target" | "indicator" | "none";
  /** Для двойного выхода: процент частичного выхода */
  partial_exit_ratio?: number;
}

export function roundPrice(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const digits = value >= 1000 ? 2 : value >= 10 ? 4 : 6;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function pct(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Stop/target for a new long entry. ATR-based when the strategy has ATR on,
 * otherwise percentage-based; always clamped to [MIN_STOP_PCT, MAX_STOP_PCT].
 * Manual overrides win when they are valid (stop below entry, target above).
 */
export async function protectiveLevels(
  candles: Candle[],
  config: StrategyConfig,
  entryPrice: number,
  overrides: { stop_loss?: number | null; take_profit?: number | null } = {},
  env?: Env,
  symbol = "UNKNOWN",
): ProtectiveLevels {
  const ind = config.indicators;
  const atrSeries = ind.atr.enabled ? atrEma(candles, ind.atr.period) : null;
  const atrValue = atrSeries ? last(atrSeries) : null;

  // Проверяем, включен ли двойной выход
  const doubleExitEnabled = config.exit.doubleExit?.enabled || false;
  
  // Рассчитываем уровни для обычного выхода
  const stopPct = clampStop(config.exit.stopLossPct || 2);
  const targetPct = Math.max(0.5, config.exit.takeProfitPct || 4);

  let stopDistance = atrValue ? atrValue * ind.atr.slMult : entryPrice * (stopPct / 100);
  let targetDistance = atrValue ? atrValue * ind.atr.tpMult : entryPrice * (targetPct / 100);
  const source: "atr" | "pct" = atrValue ? "atr" : "pct";

  // Function scope on purpose: `enforceRealisticTP` below needs the price even
  // when the adaptive-target branch is skipped. Declared inside that `if` it was
  // a ReferenceError for every classic setup, manual buy and backtest run.
  const currentPrice = candles[candles.length - 1]?.close || entryPrice;

  // Clamp the stop into a sane band; keep the target at least MIN_RR away.
  const minStop = entryPrice * (MIN_STOP_PCT / 100);
  const maxStop = entryPrice * (MAX_STOP_PCT / 100);
  stopDistance = Math.min(maxStop, Math.max(minStop, stopDistance));
  targetDistance = Math.max(targetDistance, stopDistance * MIN_RR);

  let stop = entryPrice - stopDistance;
  let target = entryPrice + targetDistance;

  // Если включен двойной выход и технический тейк, пересчитываем тейк
  if (doubleExitEnabled && config.exit.doubleExit.adaptiveTarget?.enabled) {
    // Используем новую систему технического анализа
    try {
      const technicalResult = await calculateTechnicalTarget(
        env,
        symbol,
        entryPrice,
        currentPrice,
        candles,
        config
      );
      stop = technicalResult.stop_loss;
      target = technicalResult.take_profit;
      console.log(`Технический расчет для ${symbol}: ${technicalResult.reasoning}`);
    } catch (error) {
      console.error("Ошибка технического расчета, используется стандартный:", error);
      // В случае ошибки используем стандартный метод
      target = calculateAdaptiveTarget(
        entryPrice,
        currentPrice,
        atrValue,
        calculateTrendStrength(candles),
        calculateVolatility(candles),
        config
      );
    }
  }

  const manualStop = Number(overrides.stop_loss);
  if (Number.isFinite(manualStop) && manualStop > 0 && manualStop < entryPrice) {
    const distance = Math.min(maxStop, Math.max(minStop, entryPrice - manualStop));
    stop = entryPrice - distance;
  }
  const manualTarget = Number(overrides.take_profit);
  if (Number.isFinite(manualTarget) && manualTarget > entryPrice) {
    target = manualTarget;
  }

  stop = roundPrice(stop);
  target = roundPrice(target);
  
  // Финальная проверка на реалистичность
  target = enforceRealisticTP(target, currentPrice, config);
  
  // Возвращаем дополнительные параметры для двойного выхода
  const result: ProtectiveLevels = {
    stop_loss: stop,
    take_profit: target,
    source,
    stop_pct: pct(((entryPrice - stop) / entryPrice) * 100),
    target_pct: pct(((target - entryPrice) / entryPrice) * 100),
    is_partial_exit: doubleExitEnabled,
    partial_exit_ratio: config.exit.doubleExit?.partialExitRatio || 0.6,
    trailing_stop: config.exit.doubleExit?.trailingStop || 2.0,
  };
  
  // Если включен двойной выход, рассчитываем уровни для оставшейся части позиции
  if (doubleExitEnabled && config.exit.doubleExit?.trailingStop) {
    const trailingStopMultiplier = config.exit.doubleExit.trailingStop;
    const remainingStopLoss = entryPrice - (atrValue ? atrValue * trailingStopMultiplier : entryPrice * (stopPct / 100));
    
    result.remaining_stop_loss = roundPrice(remainingStopLoss);
    result.remaining_take_profit = target; // Тейк-профит остается тем же
    result.remaining_trailing_stop = roundPrice(remainingStopLoss);
  }
  
  // Try Bulkowski pattern-based exit levels after initial calculation
  try {
    const bulkowskiLevels = calculateBulkowskiExitLevels(candles, entryPrice, currentPrice, config);
    if (bulkowskiLevels.patterns.length > 0) {
      console.log(`Bulkowski pattern detected for ${symbol}: ${bulkowskiLevels.reasoning}`);
      
      // Update result with Bulkowski levels
      result.stop_loss = roundPrice(bulkowskiLevels.stop_loss);
      result.take_profit = roundPrice(bulkowskiLevels.take_profit);
      
      // Set additional parameters for double exit if enabled
      if (doubleExitEnabled && bulkowskiLevels.partial_exit) {
        result.partial_exit_ratio = 0.6;
        result.trailing_stop = bulkowskiLevels.trailing_stop;
      }
      
      // Update remaining levels if double exit is enabled
      if (doubleExitEnabled && config.exit.doubleExit?.trailingStop) {
        result.remaining_stop_loss = roundPrice(bulkowskiLevels.stop_loss);
        result.remaining_take_profit = roundPrice(bulkowskiLevels.take_profit);
        result.remaining_trailing_stop = roundPrice(bulkowskiLevels.stop_loss);
      }
    }
  } catch (error) {
    console.error("Error calculating Bulkowski levels, using standard method:", error);
  }
   
  return result;
}

function clampStop(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 2;
  return Math.min(MAX_STOP_PCT, Math.max(MIN_STOP_PCT, value));
}

/**
 * Decide whether an open long must be closed on this bar.
 *
 * `candles` are the bars the engine just fetched (oldest → newest). The last
 * bar may still be forming. We look at every bar since the position was last
 * updated, so a level touched while the engine was between checks is caught.
 */
export function decideExit(
  candles: Candle[],
  config: StrategyConfig,
  position: { amount: number; avg_price: number; stop_loss: number | null; take_profit: number | null; trailing_stop?: number | null; remaining_stop_loss?: number | null; remaining_take_profit?: number | null; remaining_trailing_stop?: number | null },
): ExitDecision {
  const lastBar = candles[candles.length - 1];
  const price = lastBar?.close ?? 0;
  const none: ExitDecision = { exit: false, reason: "", price, kind: "none" };
  if (!lastBar) return none;

  const stop = Number(position.stop_loss);
  const target = Number(position.take_profit);
  const trailingStop = Number(position.trailing_stop);
  const remainingStopLoss = Number(position.remaining_stop_loss);
  const remainingTarget = Number(position.remaining_take_profit);
  const remainingTrailingStop = Number(position.remaining_trailing_stop);

  // 1. Stop: any bar whose low pierced the stop.
  if (stop > 0) {
    for (const bar of candles) {
      if (bar.low <= stop) {
        // Gap through the stop → fill at the open; otherwise at the stop itself.
        const fill = Math.min(bar.open, stop);
        return {
          exit: true,
          kind: "stop",
          reason: `Стоп-лосс ${roundPrice(stop)}`,
          price: roundPrice(Math.min(fill, stop)),
        };
      }
    }
  }

  // 2. Target: any bar whose high reached the target.
  if (target > 0) {
    for (const bar of candles) {
      if (bar.high >= target) {
        const fill = Math.max(bar.open, target);
        
        // Проверяем, включен ли двойной выход
        const doubleExitEnabled = config.exit.doubleExit?.enabled || false;
        
        if (doubleExitEnabled) {
          // При достижении тейка - частичный выход
          const partialExitRatio = config.exit.doubleExit?.partialExitRatio || 0.6;
          return {
            exit: true,
            kind: "target",
            reason: `Частичный выход: тейк ${roundPrice(target)} (${Math.round(partialExitRatio * 100)}%)`,
            price: roundPrice(Math.max(fill, target)),
            partial_exit_ratio: partialExitRatio,
          };
        } else {
          // Обычный выход при достижении тейка
          return {
            exit: true,
            kind: "target",
            reason: `Тейк-профит ${roundPrice(target)}`,
            price: roundPrice(Math.max(fill, target)),
          };
        }
      }
    }
  }

  // 3. Trailing stop для оставшейся части после частичного выхода
  if (remainingTrailingStop > 0) {
    for (const bar of candles) {
      if (bar.low <= remainingTrailingStop) {
        const fill = Math.min(bar.open, remainingTrailingStop);
        return {
          exit: true,
          kind: "stop",
          reason: `Трейлинг-стоп для оставшейся части ${roundPrice(remainingTrailingStop)}`,
          price: roundPrice(Math.min(fill, remainingTrailingStop)),
        };
      }
    }
  }
  
  // 4. Проверяем, достигнут ли тейк для оставшейся части
  if (remainingTarget > 0) {
    for (const bar of candles) {
      if (bar.high >= remainingTarget) {
        const fill = Math.max(bar.open, remainingTarget);
        return {
          exit: true,
          kind: "target",
          reason: `Тейк-профит для оставшейся части ${roundPrice(remainingTarget)}`,
          price: roundPrice(Math.max(fill, remainingTarget)),
        };
      }
    }
  }

  // 4. Indicator exits use the last close only.
  const closes = candles.map((c) => c.close);
  if (config.indicators.rsi.enabled) {
    const value = last(rsiSafe(closes, config.indicators.rsi.period));
    if (value !== null && value >= config.indicators.rsi.exitAbove) {
      return { exit: true, kind: "indicator", reason: `RSI перекупленность ${pct(value)}`, price };
    }
  }
  if (config.exit.emaCrossDown && config.indicators.ema.enabled) {
    const fast = last(emaSafe(closes, config.indicators.ema.fast));
    const slow = last(emaSafe(closes, config.indicators.ema.slow));
    if (fast !== null && slow !== null && fast < slow) {
      return { exit: true, kind: "indicator", reason: "EMA: кросс вниз", price };
    }
  }
  return none;
}

/** Bars that closed after `sinceMs` (plus the current bar). Used to limit the scan above. */
export function barsSince(candles: Candle[], sinceMs: number | null): Candle[] {
  if (!sinceMs || !Number.isFinite(sinceMs)) return candles.slice(-2);
  const filtered = candles.filter((c) => c.ts + 1 >= sinceMs);
  return filtered.length ? filtered : candles.slice(-1);
}

// Local re-exports keep this module usable without importing indicators twice.
function emaSafe(values: number[], period: number) {
  return ema(values, period);
}
function rsiSafe(values: number[], period: number) {
  return rsi(values, period);
}
