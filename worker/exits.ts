import { atrEma, ema, last, rsi } from "./indicators";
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
 *  2. On spot there is no resting exchange stop order, so the worker can only
 *     react after a bar has closed below the stop. The stop is checked against
 *     the candle CLOSE, not its wick, and filled at that close (or at the live
 *     market price when the sell order executes). The target is still checked
 *     against the candle HIGH so a limit fill inside the bar is not missed.
 *  3. A hard cap on the stop distance keeps an ATR spike from producing a
 *     15 %-wide "stop".
 */

/** Widest stop we ever accept, in % of the entry price. */
export const MAX_STOP_PCT = 12;
/** Narrowest stop we ever accept, in % of the entry price (fees + noise). */
export const MIN_STOP_PCT = 0.35;
/**
 * Ceiling for an ATR-based target, in % of the entry price. Without it an ATR
 * spike (a news candle) placed the target at 25–30 %, which the price then
 * never reached and the trade sat "open" forever. The percentage target
 * (`takeProfitPct`) is the user's explicit choice and is NOT capped.
 */
export const MAX_TP_PCT = 15;
/** Reward:risk floor when a target has to be derived from a stop. */
export const MIN_RR = 1.2;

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

/** Position fields the Classic exit path reads from `positions`. */
export interface ClassicPosition {
  amount: number;
  avg_price: number;
  stop_loss: number | null;
  take_profit: number | null;
  trailing_stop?: number | null;
  partial_exit_done?: number | null;
  highest_price?: number | null;
  /** Entry time; the entry bar's high happened before the position existed. */
  opened_at?: string | number | null;
}

export interface ClassicStep {
  exit: ExitDecision;
  /** First target hit with doubleExit: sell this share and persist the new levels. */
  partial: { ratio: number; newStop: number; newTrailing: number; highest: number } | null;
  stop_loss: number | null;
  trailing_stop: number | null;
  highest_price: number | null;
  /** The protective stop moved — persist stop_loss/trailing_stop/updated_at. */
  changed: boolean;
  /** Only highest_price changed — persist it without moving updated_at. */
  highestChanged: boolean;
}

export function roundPrice(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const abs = Math.abs(value);
  // Six decimals is plenty for a $1–$10 coin but destroys sub-cent prices:
  // PEPE at 0.00000539 became 0.000005 (a 7% error, on targets over 10%).
  // Keep at least 6 significant digits for prices below $10.
  const digits =
    abs >= 1000 ? 2 : abs >= 10 ? 4 : Math.min(12, Math.max(6, 6 - Math.floor(Math.log10(abs || 1))));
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
): Promise<ProtectiveLevels> {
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
  const hasValidAtr = atrValue !== null && Number.isFinite(atrValue) && atrValue > 0;

  // Function scope on purpose: `enforceRealisticTP` below needs the price even
  // when the adaptive-target branch is skipped. Declared inside that `if` it was
  // a ReferenceError for every classic setup, manual buy and backtest run.
  const currentPrice = candles[candles.length - 1]?.close || entryPrice;

  // Clamp the stop into a sane band; keep the target at least MIN_RR away.
  const minStop = entryPrice * (MIN_STOP_PCT / 100);
  const maxStop = entryPrice * (MAX_STOP_PCT / 100);
  stopDistance = Math.min(maxStop, Math.max(minStop, stopDistance));
  targetDistance = Math.max(targetDistance, stopDistance * MIN_RR);
  // The ATR-based target also gets a ceiling. Order matters: the MIN_RR floor
  // is applied first, then the cap; when the two conflict (the stop pinned at
  // MAX_STOP_PCT asks for more than MAX_TP_PCT) the cap wins, so a spike can
  // never leave an unreachable target. A percentage target (no ATR) is the
  // user's explicit value and stays untouched.
  if (hasValidAtr) {
    targetDistance = Math.min(targetDistance, entryPrice * (MAX_TP_PCT / 100));
  }

  let stop = entryPrice - stopDistance;
  let target = entryPrice + targetDistance;

  // Stops and targets come from the strategy's own ATR/percentage settings.
  // The old enhanced technical-target path ignored slMult/tpMult, made an LLM
  // call per entry, and after its ReferenceError always returned the same
  // -2% / +5% fallback — that was the real reason every Classic stop sat 2%
  // from entry. It is deliberately not called here anymore (the module is
  // kept fixed for anyone importing it directly, but exits.ts never does).
  const _env = env; // kept in the signature for backward compatibility
  void _env;

  const manualStop = Number(overrides.stop_loss);
  const manualStopApplied = Number.isFinite(manualStop) && manualStop > 0 && manualStop < entryPrice;
  if (manualStopApplied) {
    const distance = Math.min(maxStop, Math.max(minStop, entryPrice - manualStop));
    stop = entryPrice - distance;
  }
  const manualTarget = Number(overrides.take_profit);
  const manualTargetApplied = Number.isFinite(manualTarget) && manualTarget > entryPrice;
  if (manualTargetApplied) {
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
  
  // Bulkowski pattern levels are NOT applied over the strategy's ATR levels.
  // The detector returns absolute prices derived from pattern geometry; for
  // ENA it answered a 0.103 entry with stop 0.0124 / target 0.2397, which the
  // old code clamped to -12 % / +15 % (RR 1.25 → the AI rejected the setup) and
  // for other patterns put the stop inside noise. The strategy's ATR stop and
  // target are already validated against the configured band and RR; pattern
  // overrides only made stops unpredictable and are disabled here.

  // The percentages describe the levels we actually return, after every
  // override — the confidence score reads them.
  result.stop_pct = pct(((entryPrice - result.stop_loss) / entryPrice) * 100);
  result.target_pct = pct(((result.take_profit - entryPrice) / entryPrice) * 100);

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
  position: ClassicPosition,
): ExitDecision {
  const lastBar = candles[candles.length - 1];
  const price = lastBar?.close ?? 0;
  const none: ExitDecision = { exit: false, reason: "", price, kind: "none" };
  if (!lastBar) return none;

  const stop = Number(position.stop_loss);
  const trailingStop = Number(position.trailing_stop);
  const target = Number(position.take_profit);
  const partialDone = Number(position.partial_exit_done ?? 0) === 1;
  // A target is filled on a bar HIGH, but the high of the bar in which the
  // position was opened may have happened before the buy. The stop can use
  // that bar's close (a price after entry); the target cannot use its high.
  const entryMs = position.opened_at == null
    ? NaN
    : typeof position.opened_at === "number"
      ? position.opened_at
      : Date.parse(String(position.opened_at).replace(" ", "T") + "Z");
  const stopLevel = partialDone && Number.isFinite(trailingStop) && trailingStop > stop
    ? trailingStop
    : stop;

  // 1. Stop: spot has no resting stop order, so a close below the level is
  //    the first moment the worker could actually sell. A wick through the
  //    stop that closes back above it is not an exit (PONS/PUMP/ARB were all
  //    stopped this way while their close stayed above the level). The bar
  //    containing the entry is also safe: its close is a price after entry,
  //    unlike its low which could be from before the position existed (BASED
  //    was stopped 52 seconds after buying by the pre-entry low of its bar).
  if (stopLevel > 0) {
    for (const bar of candles) {
      if (bar.close <= stopLevel) {
        return {
          exit: true,
          kind: "stop",
          reason: `Стоп-лосс ${roundPrice(stopLevel)}`,
          price: roundPrice(bar.close),
        };
      }
    }
  }

  // 2. Target: any bar whose high reached the target. After a double exit's
  //    partial fill the remainder is managed by the trailing stop, so the
  //    original target must not immediately sell it on the same high.
  if (!partialDone && target > 0) {
    const doubleExitEnabled = config.exit.doubleExit?.enabled || false;
    const partialExitRatio = Number(config.exit.doubleExit?.partialExitRatio || 0.6);
    for (const bar of candles) {
      if (Number.isFinite(entryMs) && bar.ts <= entryMs) continue;
      if (bar.high >= target) {
        const fill = roundPrice(Math.max(bar.open, target));
        if (doubleExitEnabled && partialExitRatio > 0 && partialExitRatio < 1) {
          return {
            exit: true,
            kind: "target",
            reason: `Частичный выход: тейк ${roundPrice(target)} (${Math.round(partialExitRatio * 100)}%)`,
            price: fill,
            partial_exit_ratio: partialExitRatio,
          };
        }
        return {
          exit: true,
          kind: "target",
          reason: `Тейк-профит ${roundPrice(target)}`,
          price: fill,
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

/**
 * ClassicTrend after a double-exit partial fill: keep the stop at or above
 * breakeven and ratchet it with the highest close minus `trailingStop` × ATR.
 * Before the partial fill only `highest_price` is tracked (the fixed stop is
 * managed by decideExit). Returns the levels the caller should persist.
 */
export function ratchetClassicTrailing(
  candles: Candle[],
  config: StrategyConfig,
  position: ClassicPosition,
): { stop_loss: number | null; trailing_stop: number | null; highest_price: number | null; changed: boolean; highestChanged: boolean } {
  const oldHighest = position.highest_price != null && Number.isFinite(Number(position.highest_price))
    ? Number(position.highest_price)
    : null;
  const lastClose = candles.length ? Number(candles[candles.length - 1].close) : null;
  const highest = lastClose !== null && lastClose > 0
    ? Math.max(oldHighest ?? lastClose, lastClose)
    : oldHighest;
  const oldStop = Number(position.stop_loss);
  const oldTrail = position.trailing_stop != null && Number.isFinite(Number(position.trailing_stop))
    ? Number(position.trailing_stop)
    : 0;
  const partialDone = Number(position.partial_exit_done ?? 0) === 1;
  const highestChanged = highest !== oldHighest || (oldHighest === null && highest !== null);

  if (!partialDone) {
    return {
      stop_loss: position.stop_loss,
      trailing_stop: position.trailing_stop ?? null,
      highest_price: highest,
      changed: false,
      highestChanged,
    };
  }

  // After the partial exit the runner gets breakeven + ATR trailing. The level
  // never moves down: a wider ATR must not loosen protection already gained.
  const entry = Number(position.avg_price);
  let stop = Math.max(Number.isFinite(oldStop) ? oldStop : 0, Number.isFinite(entry) ? entry : 0);
  if (oldTrail > stop) stop = oldTrail;
  const atr = config.indicators.atr?.enabled ? last(atrEma(candles, config.indicators.atr.period || 14)) : null;
  const mult = Number(config.exit.doubleExit?.trailingStop) || 0;
  if (atr !== null && atr > 0 && mult > 0 && highest !== null) {
    const candidate = highest - mult * atr;
    if (candidate > stop) stop = candidate;
  }
  const rounded = roundPrice(stop);
  const changed = !Number.isFinite(oldStop) || oldStop <= 0 || rounded > oldStop;
  const nextStop = changed ? rounded : oldStop;
  return {
    stop_loss: nextStop,
    trailing_stop: changed ? rounded : (oldTrail > 0 ? oldTrail : rounded),
    highest_price: highest,
    changed,
    highestChanged,
  };
}

/**
 * One Classic evaluation step, mirroring manageAdaptive:
 *  - decides stop/target/indicator exits on the window with the levels that
 *    were in force before this cycle (so a freshly raised trailing level is
 *    never applied retroactively to older bars);
 *  - on the first target of doubleExit returns a partial fill plus the new
 *    breakeven/trailing levels for the runner;
 *  - otherwise ratchets the runner's trailing stop and can exit on the latest
 *    close if that new level is already breached.
 */
export function manageClassic(
  candles: Candle[],
  window: Candle[],
  config: StrategyConfig,
  position: ClassicPosition,
): ClassicStep {
  const lastBar = window[window.length - 1] ?? candles[candles.length - 1];
  const price = lastBar?.close ?? 0;
  const oldStop = position.stop_loss != null && Number.isFinite(Number(position.stop_loss)) ? Number(position.stop_loss) : null;
  const oldTrail = position.trailing_stop != null && Number.isFinite(Number(position.trailing_stop)) ? Number(position.trailing_stop) : null;
  const oldHighest = position.highest_price != null && Number.isFinite(Number(position.highest_price)) ? Number(position.highest_price) : null;
  const idle = (): ClassicStep => ({
    exit: { exit: false, reason: "", price, kind: "none" },
    partial: null,
    stop_loss: oldStop,
    trailing_stop: oldTrail,
    highest_price: oldHighest,
    changed: false,
    highestChanged: false,
  });
  if (!lastBar) return idle();

  const exit = decideExit(window, config, position);
  if (exit.exit) {
    if (exit.partial_exit_ratio && exit.partial_exit_ratio > 0 && exit.partial_exit_ratio < 1) {
      // First target hit: send the partial, move the stop to breakeven and
      // seed the runner's ATR trailing from the highest close seen so far.
      const entry = Number(position.avg_price);
      const partialPos: ClassicPosition = {
        ...position,
        partial_exit_done: 1,
        stop_loss: Number.isFinite(entry) && entry > 0 && (!oldStop || entry > oldStop) ? entry : oldStop,
        trailing_stop: Number.isFinite(entry) && entry > 0 && (!oldStop || entry > oldStop) ? entry : oldTrail,
        highest_price: oldHighest,
      };
      const after = ratchetClassicTrailing(candles, config, partialPos);
      return {
        exit,
        partial: {
          ratio: exit.partial_exit_ratio,
          newStop: Number(after.stop_loss ?? partialPos.stop_loss ?? entry),
          newTrailing: Number(after.trailing_stop ?? after.stop_loss ?? partialPos.trailing_stop ?? entry),
          highest: Number(after.highest_price ?? oldHighest ?? price),
        },
        stop_loss: after.stop_loss,
        trailing_stop: after.trailing_stop,
        highest_price: after.highest_price,
        changed: false,
        highestChanged: after.highestChanged,
      };
    }
    return { ...idle(), exit };
  }

  const partialDone = Number(position.partial_exit_done ?? 0) === 1;
  const trail = ratchetClassicTrailing(candles, config, position);
  if (partialDone && trail.changed && trail.stop_loss !== null && lastBar.close <= trail.stop_loss) {
    return {
      exit: {
        exit: true,
        kind: "stop",
        reason: `Трейлинг-стоп ${roundPrice(trail.stop_loss)}`,
        price: roundPrice(lastBar.close),
      },
      partial: null,
      stop_loss: trail.stop_loss,
      trailing_stop: trail.trailing_stop,
      highest_price: trail.highest_price,
      changed: true,
      highestChanged: trail.highestChanged,
    };
  }

  return {
    exit: { exit: false, reason: "", price, kind: "none" },
    partial: null,
    stop_loss: trail.stop_loss,
    trailing_stop: trail.trailing_stop,
    highest_price: trail.highest_price,
    changed: trail.changed,
    highestChanged: trail.highestChanged,
  };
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
