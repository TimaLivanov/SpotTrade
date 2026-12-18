import type { Candle, StrategyConfig } from "./types";
import type { ExitDecision } from "./exits";

/**
 * Exit by a confirmed support break ("пробой уровня") — replaces the tight
 * percentage stop with structure:
 *
 *   1. Support = the lowest low of the `lookbackBars` closed 1h bars strictly
 *      before entry. The level is frozen at entry and never moves.
 *   2. A close below the level starts the count. `confirmBars` CONSECUTIVE
 *      closed bars below the level confirm the break → sell.
 *   3. A close above level×(1+resetPct/100) cancels the count — a false
 *      breakout (the retest back above the level) lets the position live.
 *      A later break simply starts counting again.
 *   4. The strategy's own percentage stop stays as a widened emergency
 *      backstop (`emergencyPct` from entry) for a crash that never breaks
 *      the level slowly. Sizing still uses the ORIGINAL stop distance, so
 *      risk per trade does not change.
 *
 * The engine (and the backtest, which replays the same code) calls
 * `breakoutStep` once per cycle on the bars since the last check and
 * persists `below`; the informational alerts (watch / false breakout) are
 * the caller's job — they compare `below` transitions against the stored
 * `break_alerted` flag.
 */

export interface BreakoutExitConfig {
  /** Support window before entry, in 1h bars. 480 = 20 days. */
  lookbackBars: number;
  /** Consecutive closed 1h bars below the level that confirm the break. */
  confirmBars: number;
  /** A close above level×(1+resetPct/100) cancels the count (false-breakout guard). */
  resetPct: number;
  /** Emergency % stop from entry when breakout mode is on. 0 = keep the strategy stop. */
  emergencyPct: number;
}

export function breakoutExitConfig(config: StrategyConfig): BreakoutExitConfig | null {
  const raw = (config.exit as { breakoutExit?: Partial<BreakoutExitConfig> | null }).breakoutExit;
  if (!raw?.enabled) return null;
  return {
    lookbackBars: Math.max(24, Number(raw.lookbackBars) || 480),
    confirmBars: Math.max(1, Number(raw.confirmBars) || 2),
    resetPct: Math.max(0.05, Number(raw.resetPct) || 0.3),
    emergencyPct: Math.max(0, Number(raw.emergencyPct) || 0),
  };
}

/** Lowest low of the `lookbackBars` closed bars strictly before `entryTs`. */
export function breakoutSupportLevel(candles: Candle[], entryTs: number, lookbackBars: number): number {
  let level = 0;
  for (let i = candles.length - 1; i >= 0; i -= 1) {
    const bar = candles[i];
    if (bar.ts >= entryTs) continue;
    if (level === 0 || bar.low < level) level = bar.low;
    if (--lookbackBars <= 0) break;
  }
  return level;
}

export interface BreakoutStep {
  /** Consecutive closed bars below the level after this step (persist me). */
  below: number;
  /** Confirmed break → sell at this price with this reason. */
  exit: ExitDecision | null;
}

/**
 * Incremental walk over the bars since the last check. `prevBelow` is the
 * persisted count from the previous cycle, so the counter survives the
 * window sliding.
 */
export function breakoutStep(
  bars: Candle[],
  prevBelow: number,
  level: number,
  cfg: BreakoutExitConfig,
): BreakoutStep {
  let below = Math.max(0, Number(prevBelow) || 0);
  const resetAbove = level * (1 + cfg.resetPct / 100);
  for (const bar of bars) {
    if (!(bar.close > 0)) continue;
    if (bar.close < level) {
      below += 1;
      if (below >= cfg.confirmBars) {
        return {
          below,
          exit: {
            exit: true,
            kind: "break",
            reason: `Пробой уровня ${level.toPrecision(6)} подтверждён (${below} закр. бара ниже)`,
            price: bar.close,
          },
        };
      }
    } else if (bar.close > resetAbove) {
      // False breakout: the price is back above the level with a margin.
      below = 0;
    }
    // A close inside [level, resetAbove) is the retest zone: the count holds.
  }
  return { below, exit: null };
}

/** Entry-time breakout levels for a new position (or null when disabled/level unknown). */
export function entryBreakout(
  candles: Candle[],
  entryTs: number,
  entryPrice: number,
  cfg: BreakoutExitConfig | null,
): { level: number; emergencyStop: number } | null {
  if (!cfg || cfg.emergencyPct <= 0) return null;
  const level = breakoutSupportLevel(candles, entryTs, cfg.lookbackBars);
  if (!(level > 0) || level >= entryPrice) return null;
  return {
    level,
    emergencyStop: Number((entryPrice * (1 - cfg.emergencyPct / 100)).toPrecision(8)),
  };
}

/**
 * How far the price has stretched above its local base (the lowest low of
 * the last `bars` closed bars), in percent. A big stretch = buying an
 * extended move that already left the entry zone ("цена ушла").
 */
export function chaseStretch(candles: Candle[], bars = 10): number {
  const slice = candles.slice(-Math.max(2, bars + 1), -1);
  let base = 0;
  for (const bar of slice) {
    if (!(bar.low > 0)) continue;
    if (base === 0 || bar.low < base) base = bar.low;
  }
  const close = candles[candles.length - 1]?.close ?? 0;
  if (!(base > 0) || !(close > 0)) return 0;
  return ((close - base) / base) * 100;
}

/**
 * True when the entry must be skipped: the close is `maxPct`% above the
 * local base — the setup already ran away, entering here is chasing.
 * 0 / undefined maxPct disables the guard.
 */
export function isChasingEntry(candles: Candle[], maxPct: number | undefined | null): boolean {
  const limit = Number(maxPct ?? 0);
  return limit > 0 && chaseStretch(candles) >= limit;
}
