/**
 * Single source of truth for execution costs shared by the demo model, the
 * live risk gate, the backtest and the adaptive breakeven stop. Before this
 * module the same numbers were repeated in execution.ts, backtest.ts, risk.ts
 * and strategy.ts and could drift apart silently.
 */

/** Taker fee per side, % of notional (Bybit spot standard tier). */
export const FEE_PCT_PER_SIDE = 0.1;
/** Conservative slippage per fill, % of price (worse buy, worse sell). */
export const SLIPPAGE_PCT_PER_SIDE = 0.05;
/** Round-trip taker fee used by the edge filter (entry + exit), %. */
export const ROUND_TRIP_FEE_PCT = FEE_PCT_PER_SIDE * 2;
/** Exit-side cost (fee + slippage) used when moving a stop to breakeven, %. */
export const EXIT_COST_PCT = FEE_PCT_PER_SIDE + SLIPPAGE_PCT_PER_SIDE;
/**
 * Breakeven stop is set at entry + entry fee + exit cost (0.25 % for a maker
 * entry: 0.1 % in + 0.1 % out + 0.05 % slippage). Prices are rounded by
 * roundPrice, so no extra buffer is added on top.
 */
export const BREAKEVEN_BUFFER_PCT = 0;
/** Default entry cost when the actual entry fee is unknown (fee + slippage). */
export const ENTRY_COST_PCT = FEE_PCT_PER_SIDE + SLIPPAGE_PCT_PER_SIDE;
/** Round-trip cost (fee + slippage on both sides), %. */
export const ROUND_TRIP_COST_PCT = ENTRY_COST_PCT + EXIT_COST_PCT;
/**
 * Demo maker entry: the live bot places a post-only-ish limit at the best bid
 * and skips the entry if it does not fill within ~3 seconds. The demo models
 * that with a deterministic 65 % fill rate.
 */
export const MAKER_FILL_PCT = 65;

/**
 * Break-even stop move after a partial exit, % above entry. Uses the actual
 * entry fee when known (positions.entry_fee / cost); otherwise the standard
 * taker entry cost is assumed.
 */
export function breakevenCostPct(entryFeePct?: number | null): number {
  const entry = Number.isFinite(Number(entryFeePct)) && Number(entryFeePct) > 0
    ? Number(entryFeePct)
    : ENTRY_COST_PCT;
  return entry + EXIT_COST_PCT + BREAKEVEN_BUFFER_PCT;
}
