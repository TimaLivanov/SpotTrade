import { applyStyle, isAdaptiveEngine } from "./profiles";
import { evaluateEntry } from "./strategy";
import { barsSince, manageClassic, protectiveLevels, type ExitDecision } from "./exits";
import { completedH4, evaluateAdaptiveEntry, manageAdaptive } from "./strategy";
import { breakoutExitConfig, breakoutStep, entryBreakout, isChasingEntry } from "./level_exit";
import { aggregateCandles, DAILY_TIMEFRAME, ENTRY_TIMEFRAME, higherTrend, timeframeMs, TREND_TIMEFRAME } from "./timeframes";
import { mergeConfig, type CoinStyle, type StrategyConfig } from "./types";
import type { Candle, Env } from "./types";

/**
 * Backtest: replay the live engine's technical side over history.
 *
 * The point of a backtest is to tell the truth about what the bot WOULD have
 * done, so it runs the exact same code the cron runs — evaluateEntry on 1h
 * with the 4h direction gate, protectiveLevels for stop/target, decideExit on
 * every bar — and nothing else. No AI: the AI filter is a live-trading aid,
 * and replaying thousands of Groq calls would be neither cheap nor honest.
 *
 * Simplifications that are stated in the report rather than hidden:
 *  - one open position per symbol, at most `maxOpenTrades` at once (0 = none),
 *  - entries fill at the bar's close, exits at the stop/target level (or the
 *    bar's open when it gapped through), same as the live engine,
 *  - taker fee + conservative slippage on both sides (0.1 % + 0.05 %),
 *  - position size = min(risk-based, maxPositionQuotePct) of current equity.
 */

import { FEE_PCT_PER_SIDE, MAKER_FILL_PCT, ROUND_TRIP_COST_PCT, SLIPPAGE_PCT_PER_SIDE } from "./costs";

export const BACKTEST_FEE_PCT = FEE_PCT_PER_SIDE;
export const BACKTEST_SLIPPAGE_PCT = SLIPPAGE_PCT_PER_SIDE;

export interface BacktestTrade {
  symbol: string;
  entry_ts: number;
  exit_ts: number;
  entry_price: number;
  exit_price: number;
  stop_loss: number;
  take_profit: number;
  amount: number;
  cost: number;
  pnl: number;
  /** Net of both fees and slippage. */
  net_pnl: number;
  pnl_pct: number;
  /** Commission + slippage paid on both sides. */
  fees: number;
  bars: number;
  entry_reason: string;
  exit_reason: string;
  exit_kind: "stop" | "target" | "indicator" | "end";
  /** AdaptiveTrend: the trailing stop at the time of exit (0 for classic trades). */
  trailing_stop?: number;
  confidence: number;
}

export interface BacktestReport {
  symbol: string;
  bars: number;
  from: number;
  to: number;
  trades: BacktestTrade[];
  stats: {
    trades: number;
    wins: number;
    losses: number;
    win_rate: number;
    gross_pnl: number;
    fees: number;
    net_pnl: number;
    net_pnl_pct: number;
    max_drawdown_pct: number;
    avg_bars: number;
    avg_win_pct: number;
    avg_loss_pct: number;
    profit_factor: number | null;
    /**
     * Trades the 4h gate refused that the 1h setup alone would have taken.
     * Estimated from every 4th such bar (scaled ×4) to stay inside the CPU budget.
     */
    blocked_by_4h: number;
    /** Setups the indicators produced before any gate. */
    setups: number;
    /** Entries skipped by the chase guard ("цена ушла от базы"). */
    chase_skipped: number;
  };
  equity_curve: Array<{ ts: number; equity: number }>;
}

export interface BacktestOptions {
  startBalance?: number;
  feePct?: number;
  slippagePct?: number;
  /** Apply the 4h direction gate (default true). Turn off to measure what it buys you. */
  use4h?: boolean;
  /** Minimum bars of history before the first entry is allowed (indicator warm-up). */
  warmup?: number;
  /**
   * BTC 1h closes over the same period (oldest first, aligned by timestamp is
   * not required — the lookup is by ts). AdaptiveTrend reads relative strength
   * and the BTC regime from it; without it those two filters are simply off.
   */
  btcCandles?: Candle[];
  /** Worker env: the optional technical-target calculation needs it. */
  env?: Env;
  /** Profile bot (B): style of this coin, applied on top of the base config. */
  profileStyle?: CoinStyle | null;
  /** Deterministic maker entry fill rate, % (default: 65 for limit entries, 0 otherwise). */
  makerFillPct?: number;
}

const DAY_MS = 24 * 60 * 60_000;

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Full risk.ts sizing mirror for the replay: dynamic multiplier (drawdown and
 * losing streak), volatility discount, the minimum position size, free-balance
 * check and the slot cap. Without these the backtest opened $30 positions in a
 * drawdown that live risk.ts would have refused.
 */
function sizeLikeLive(
  equity: number,
  entry: number,
  stop: number,
  config: StrategyConfig,
  sizeFactor: number,
  openCost: number,
  openCount: number,
  state: { peak: number; consecutiveLosses: number; dailyLoss: number; dayKey: string },
  barTs: number,
  openRisk = 0,
): number {
  const risk = config.risk;
  const stopDistance = Math.abs(entry - stop) || entry * 0.02;
  // Mirror risk.ts: the hard stop pays round-trip fees/slippage, so size from
  // the all-in loss per unit to keep a stop-out inside 1R net.
  const costRate = ROUND_TRIP_COST_PCT / 100;
  const riskPerUnit = stopDistance + entry * costRate;
  const maxCost = (equity * (risk.maxPositionQuotePct || 20)) / 100;
  void openCount;
  const regimeFactor = Number.isFinite(sizeFactor) ? Math.max(0, Math.min(1, sizeFactor)) : 1;
  if (regimeFactor <= 0) return 0;

  const drawdownPct = state.peak > 0 ? Math.max(0, ((state.peak - equity) / state.peak) * 100) : 0;
  let dynamic = 1;
  if (drawdownPct >= 8) dynamic *= 0.4;
  else if (drawdownPct >= 5) dynamic *= 0.6;
  else if (drawdownPct >= 3) dynamic *= 0.8;
  if (state.consecutiveLosses >= 3) dynamic *= 0.6;
  else if (state.consecutiveLosses >= 2) dynamic *= 0.8;
  const dynamicEnabled = risk.dynamicRisk !== false;
  const dynamicFactor = dynamicEnabled ? Math.min(Math.max(1, Number(risk.maxRiskMultiplier) || 1.2), Math.max(0.5, dynamic)) : 1;

  const volatilityPct = (stopDistance / entry) * 100;
  const volFactor = volatilityPct > 8 ? 0.6 : volatilityPct > 5 ? 0.8 : 1;
  const factor = regimeFactor * dynamicFactor * volFactor;

  // Daily loss limit, same UTC day as risk.ts.
  const dayKey = new Date(barTs).toISOString().slice(0, 10);
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dailyLoss = 0;
  }
  const lossLimit = (equity * risk.dailyLossLimitPct) / 100;
  if (state.dailyLoss >= lossLimit) return 0;

  const base = Math.min((equity * (risk.riskPerTradePct || 1)) / 100 / riskPerUnit * entry, maxCost) * factor;
  const minQuote = Math.max(Number(risk.minPositionQuote ?? 25), maxCost * (Number(risk.minPositionSharePct ?? 25) / 100));
  if (base < minQuote) return 0;
  // Dry-run free balance = equity - locked cost of open positions.
  const available = Math.max(0, equity - openCost);
  if (available < base) return 0;
  // Mirror the account-wide portfolio caps from risk.ts.
  const newRisk = base * (stopDistance / entry + costRate);
  const maxTotalRiskPct = Number(risk.maxTotalRiskPct ?? 0);
  if (maxTotalRiskPct > 0 && openRisk + newRisk > (equity * maxTotalRiskPct) / 100 + 1e-9) return 0;
  const maxTotalExposurePct = Number(risk.maxTotalExposurePct ?? 0);
  if (maxTotalExposurePct > 0 && openCost + base > (equity * maxTotalExposurePct) / 100 + 1e-9) return 0;
  return base;
}

/**
 * Incremental 1h → 4h aggregation for a replay loop that walks one bar at a
 * time. Only the newest 4h bucket is touched per step; the finished buckets
 * are reused. The result is the same as `aggregateCandles(candles.slice(0, i+1))`
 * at every step, at a fraction of the cost.
 */
class TrendAggregator {
  private readonly bucket: number;
  private readonly bars: Candle[] = [];
  private lastBucket = -1;

  constructor(target: string) {
    this.bucket = timeframeMs(target);
  }

  /** Feed the next 1h bar; returns the 4h series as seen at that bar. */
  push(c: Candle): Candle[] {
    const b = Math.floor(c.ts / this.bucket);
    if (b !== this.lastBucket) {
      this.bars.push({ ts: b * this.bucket, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume });
      this.lastBucket = b;
    } else {
      const cur = this.bars[this.bars.length - 1];
      cur.high = Math.max(cur.high, c.high);
      cur.low = Math.min(cur.low, c.low);
      cur.close = c.close;
      cur.volume += c.volume;
    }
    return this.bars;
  }
}

/**
 * Run one symbol. `candles` are 1h bars, oldest first. The function never
 * looks ahead: at bar i it only sees candles[0..i].
 */
export async function backtestSymbol(
  symbol: string,
  candles: Candle[],
  rawConfig: Partial<StrategyConfig> | StrategyConfig,
  options: BacktestOptions = {},
): Promise<BacktestReport> {
  let config = mergeConfig(rawConfig);
  if (config.kind === "style" && config.style) config = applyStyle(config, config.style);
  const profileStyle = config.kind === "profile" ? options.profileStyle ?? null : null;
  if (config.kind === "profile" && profileStyle) config = applyStyle(config, profileStyle);
  const skipEntries = config.kind === "profile" && profileStyle === "avoid";
  const adaptive = isAdaptiveEngine(config);
  const startBalance = options.startBalance ?? 1000;
  const feePct = options.feePct ?? BACKTEST_FEE_PCT;
  const slippagePct = options.slippagePct ?? BACKTEST_SLIPPAGE_PCT;
  // Maker limit entries fill at the signal price with fee only and a
  // deterministic fill rate (65 % by default for execution.entryOrder=limit);
  // taker entries pay slippage on top. Exits stay taker (conservative).
  const makerFillPct = Math.max(
    0,
    Math.min(100, Number(options.makerFillPct ?? (config.execution.entryOrder === "limit" ? MAKER_FILL_PCT : 0)) || 0),
  );
  const entryCostPct = makerFillPct > 0 ? feePct : feePct + slippagePct;
  const exitCostPct = feePct + slippagePct;
  const use4h = options.use4h !== false;
  const warmup = options.warmup ?? 120; // 120 h = 30 4h bars: the slow SMA needs 26, plus room
  const maxOpen = config.risk.maxOpenTrades > 0 ? config.risk.maxOpenTrades : Number.POSITIVE_INFINITY;
  // The live engine sees the last 300 bars of 1h and nothing more; the replay
  // shows the indicators the same window. It also keeps each step O(300)
  // instead of O(i), which is what keeps a 90-day run inside the CPU budget.
  const WINDOW = 300;
  // BTC benchmark for AdaptiveTrend, indexed by bar ts. The engine reads the
  // last 300 1h bars of BTC; the replay hands it the same window.
  const btcByTs = new Map<number, number>();
  const btcTs: number[] = [];
  if (adaptive && options.btcCandles) {
    for (const c of options.btcCandles) {
      btcByTs.set(c.ts, c.close);
      btcTs.push(c.ts);
    }
  }
  /** The 300 BTC 1h bars up to and including `ts`, as the engine would see them. */
  const btcWindow = (ts: number): Candle[] | null => {
    if (!btcTs.length) return null;
    let lo = 0;
    let hi = btcTs.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (btcTs[mid] <= ts) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (idx < 0) return null;
    const from = Math.max(0, idx + 1 - WINDOW);
    const out: Candle[] = [];
    for (let k = from; k <= idx; k += 1) out.push({ ts: btcTs[k], open: 0, high: 0, low: 0, close: btcByTs.get(btcTs[k]) ?? 0, volume: 0 });
    return out;
  };
  // Daily closes for relative strength and the regime. They come from the WHOLE
  // loaded history, not the 300-bar window: 60 daily bars are 1440 hourly ones.
  // Only completed days count — the day containing `ts` is still forming.
  // The evaluator only needs the last ~90 closes (60-day regime + 30-day RS),
  // so a growing pointer hands back a short tail instead of copying the whole
  // array on every one of the 4440 bars — that copy blew the CPU budget.
  const DAY = timeframeMs(DAILY_TIMEFRAME);
  const DAILY_TAIL = 90;
  const toDaily = (series: Candle[]): Array<{ ts: number; close: number }> => aggregateCandles(series, DAILY_TIMEFRAME).map((c) => ({ ts: c.ts, close: c.close }));
  const coinDaily = adaptive ? toDaily(candles) : [];
  const btcDaily = adaptive && options.btcCandles ? toDaily(options.btcCandles) : [];
  const makeDailyCursor = (daily: Array<{ ts: number; close: number }>) => {
    let idx = -1; // last completed day for the current bar
    let tail: number[] = [];
    return (ts: number): number[] | null => {
      if (!daily.length) return null;
      const dayStart = Math.floor(ts / DAY) * DAY;
      while (idx + 1 < daily.length && daily[idx + 1].ts < dayStart) {
        idx += 1;
        tail.push(daily[idx].close);
        if (tail.length > DAILY_TAIL) tail.shift();
      }
      return tail.length ? tail : null;
    };
  };
  const coinDailyAt = makeDailyCursor(coinDaily);
  const btcDailyAt = makeDailyCursor(btcDaily);

  let equity = startBalance;
  let peak = equity;
  let maxDrawdown = 0;
  // Risk-state mirror for sizeLikeLive (per-symbol replay; account-wide slots
  // are still a simplification of the report).
  const riskState = { peak: startBalance, consecutiveLosses: 0, dailyLoss: 0, dayKey: "" };
  const trades: BacktestTrade[] = [];
  const curve: Array<{ ts: number; equity: number }> = [];
  let open: {
    entryIndex: number;
    entry_ts: number;
    entry_price: number;
    /** Levels at entry, kept for the report even after the stop trails. */
    initial_stop_loss: number;
    initial_take_profit: number | null;
    stop_loss: number;
    take_profit: number | null;
    trailing_stop: number | null;
    /** Remaining amount and cost basis (shrink after a partial exit). */
    amount: number;
    cost: number;
    /** Initial amount and cost of the whole position at entry. */
    initial_amount: number;
    invested: number;
    /** Highest close since entry — the peak for trailing after a partial exit. */
    highest: number;
    /** True once the partial exit fired (mirrors positions.partial_exit_done). */
    partial_done: boolean;
    /** Realized gross P&L and fees of the partial exit; added to the final trade. */
    partial_gross: number;
    partial_net: number;
    partial_fees: number;
    partial_reason: string | null;
    entry_reason: string;
    confidence: number;
    /** Breakout mode: frozen support level and the below-level counter. */
    break_level: number;
    break_below: number;
  } | null = null;
  let setups = 0;
  let chaseSkipped = 0;
  let blockedBy4h = 0;
  let lastSignalBar = -1;
  let openCount = 0;
  const bk = breakoutExitConfig(config);
  // Stagger the sampling phase per symbol so a 5-coin run does not sample the
  // same bar index everywhere (the estimate stays independent across coins).
  const sampleOffset = symbol.length % 4;

  const trend4h = new TrendAggregator(TREND_TIMEFRAME);
  // Warm the aggregator with the bars before the first decision so the 4h
  // series is complete from the first step on.
  for (let k = 0; k < warmup && k < candles.length; k += 1) trend4h.push(candles[k]);

  for (let i = warmup; i < candles.length; i += 1) {
    // The window the indicators see: the last WINDOW bars up to and including i.
    const from = Math.max(0, i + 1 - WINDOW);
    const window = candles.slice(from, i + 1);
    const bar = candles[i];
    const higher = use4h ? higherTrend(trend4h.push(bar)) : null;

    // 1. Manage the open position on this bar, exactly like the engine does:
    //    only bars since the last check, intrabar hard stop, close-confirmed
    //    trailing stop, target on high.
    if (open) {
      // Replay one closed bar per step. `barsSince(window, bar.ts)` is just
      // this bar; using the previous ts also re-scanned the bar we already
      // managed (and an entry bar's pre-entry high) with updated levels.
      const sinceWindow = barsSince(window, bar.ts);
      let exit: ExitDecision | null = null;
      let partial: { ratio: number; newStop: number; newTrailing: number } | null = null;
      // Breakout mode: a confirmed support break closes the position before
      // the regular manage step runs (same order as the live engine).
      if (bk && open.break_level > 0) {
        const bstep = breakoutStep(sinceWindow, open.break_below, open.break_level, bk);
        open.break_below = bstep.below;
        if (bstep.exit) exit = bstep.exit;
      }
      if (!exit) {
      if (adaptive) {
        // AdaptiveTrend: exit on the 1h close, ratchet on the completed 4h bar.
        // The current close is part of the peak before the strategy decides, the
        // same order the live engine uses.
        open.highest = Math.max(open.highest, bar.high);
        const step = manageAdaptive(completedH4(window), sinceWindow, config, {
          avg_price: open.entry_price,
          stop_loss: open.stop_loss,
          take_profit: open.take_profit,
          trailing_stop: open.trailing_stop,
          partial_exit_done: open.partial_done ? 1 : 0,
          highest_price: open.highest,
          opened_at: open.entry_ts,
        });
        if (step.changed && step.trailing_stop !== null) open.trailing_stop = step.trailing_stop;
        if (step.partial) {
          partial = step.partial;
          exit = step.exit;
        } else {
          exit = step.exit;
        }
      } else {
        const step = manageClassic(window, sinceWindow, config, {
          amount: open.amount,
          avg_price: open.entry_price,
          stop_loss: open.stop_loss,
          take_profit: open.take_profit,
          trailing_stop: open.trailing_stop,
          partial_exit_done: open.partial_done ? 1 : 0,
          highest_price: open.highest,
          opened_at: open.entry_ts,
        });
        if (step.partial) {
          partial = step.partial;
          exit = step.exit;
          if (step.partial.highest > open.highest) open.highest = step.partial.highest;
        } else {
          if (step.changed && step.stop_loss !== null) {
            open.stop_loss = step.stop_loss;
            if (step.trailing_stop !== null) open.trailing_stop = step.trailing_stop;
          }
          if (step.highest_price !== null) open.highest = step.highest_price;
          exit = step.exit;
        }
      }
      }
      if (partial && exit) {
        // Partial exit at the first target: bank this slice and move the
        // runner to breakeven/trailing exactly like the live engine.
        const soldAmount = open.amount * partial.ratio;
        const soldCost = open.cost * partial.ratio;
        const proceeds = soldAmount * exit.price;
        const fees = soldCost * (entryCostPct / 100) + proceeds * (exitCostPct / 100);
        const gross = proceeds - soldCost;
        const net = gross - fees;
        open.partial_gross += gross;
        open.partial_fees += fees;
        open.partial_net += net;
        open.partial_reason = exit.reason;
        open.partial_done = true;
        open.amount -= soldAmount;
        open.cost -= soldCost;
        open.stop_loss = partial.newStop;
        open.trailing_stop = partial.newTrailing;
        equity += net;
        if (equity > riskState.peak) riskState.peak = equity;
      } else if (exit?.exit) {
        const proceeds = open.amount * exit.price;
        const feeOut = proceeds * (exitCostPct / 100);
        const feeIn = open.cost * (entryCostPct / 100);
        const pnl = proceeds - open.cost;
        const fees = feeIn + feeOut;
        const net = pnl - fees;
        const totalPnl = open.partial_gross + pnl;
        const totalNet = open.partial_net + net;
        const totalFees = open.partial_fees + fees;
        equity += net;
        openCount -= 1;
        // Update the risk-state mirror the same way risk.ts reads closed trades.
        if (equity > riskState.peak) riskState.peak = equity;
        riskState.consecutiveLosses = totalNet < 0 ? riskState.consecutiveLosses + 1 : 0;
        const closeDay = new Date(bar.ts).toISOString().slice(0, 10);
        if (totalNet < 0) {
          riskState.dayKey = closeDay;
          riskState.dailyLoss += Math.abs(totalNet);
        }
        trades.push({
          symbol,
          entry_ts: open.entry_ts,
          exit_ts: bar.ts,
          entry_price: open.entry_price,
          exit_price: exit.price,
          stop_loss: open.initial_stop_loss,
          take_profit: open.initial_take_profit ?? 0,
          trailing_stop: open.trailing_stop ?? 0,
          amount: open.initial_amount,
          cost: round(open.invested, 2),
          pnl: round(totalPnl, 4),
          net_pnl: round(totalNet, 4),
          pnl_pct: round((totalNet / open.invested) * 100, 2),
          fees: round(totalFees, 4),
          bars: i - open.entryIndex,
          entry_reason: open.entry_reason,
          exit_reason: open.partial_reason ? `${open.partial_reason}; остаток: ${exit.reason}` : exit.reason,
          exit_kind: exit.kind === "none" ? "indicator" : exit.kind,
          confidence: open.confidence,
        });
        open = null;
      }
    }

    // 2. Look for a new entry when flat (one position per symbol) and under the
    //    bot's cap. A setup is evaluated once per bar; a refused one is not
    //    retried until the next bar, same as the live engine's one-signal-per-bar rule.
    //    A wiped-out account stops trading: in reality there is nothing left to
    //    buy with, and letting equity go negative would only distort the curve.
    if (!open && !skipEntries && openCount < maxOpen && equity > startBalance * 0.05) {
      let signal: { stop_loss: number | null; take_profit: number | null; trailing_stop?: number | null; size_factor?: number; confidence: number; reason: string } | null = null;
      if (adaptive) {
        const btc = btcWindow(bar.ts);
        const btcTrend = use4h && btc && btc.length >= 120 ? higherTrend(aggregateCandles(btc, TREND_TIMEFRAME)) : null;
        const evaluation = evaluateAdaptiveEntry(symbol, window, config, higher, {
          btcTrend,
          dailyCloses: coinDailyAt(bar.ts),
          btcDailyCloses: btcDailyAt(bar.ts),
        });
        signal = evaluation.signal;
      } else {
        signal = (await evaluateEntry(symbol, window, config, higher, options.env)).signal;
      }
      if (signal) {
        // Chase guard: skip entries whose price already left the local base
        // ("цена ушла") — same rule the engine applies before the AI call.
        if (isChasingEntry(window, (config.entry as { maxChasePct?: number }).maxChasePct)) {
          chaseSkipped += 1;
          continue;
        }
        setups += 1;
        if (makerFillPct > 0 && !makerFillsAt(symbol, bar.ts, makerFillPct)) {
          continue;
        }
        if (i !== lastSignalBar) {
          lastSignalBar = i;
          const entry = bar.close;
          // AdaptiveTrend carries its own stop (hard stop or the trailing
          // level) and, since the fixed-target change, its own target; classic
          // strategies derive both from ATR.
          const levels = adaptive
            ? { stop_loss: Number(signal.stop_loss), take_profit: Number(signal.take_profit) }
            : await protectiveLevels(window, config, entry, {}, options.env, symbol);
          const cost = sizeLikeLive(
            equity,
            entry,
            levels.stop_loss,
            config,
            adaptive ? Math.max(0, Math.min(1, Number(signal.size_factor ?? 1))) : 1,
            0,
            0,
            riskState,
            bar.ts,
          );
          if (cost >= 5 && levels.stop_loss > 0 && levels.stop_loss < entry) {
            openCount += 1;
            // Breakout mode: the frozen support level + widened emergency stop
            // replace the tight stop for exits; sizing still uses the original
            // stop distance so risk per trade stays the same.
            const brk = entryBreakout(window, bar.ts, entry, bk);
            const stopForExit = brk ? brk.emergencyStop : levels.stop_loss;
            open = {
              entryIndex: i,
              entry_ts: bar.ts,
              entry_price: entry,
              initial_stop_loss: stopForExit,
              initial_take_profit: levels.take_profit,
              stop_loss: stopForExit,
              take_profit: levels.take_profit,
              trailing_stop: adaptive ? Number(signal.trailing_stop ?? levels.stop_loss) : null,
              amount: cost / entry,
              cost,
              initial_amount: cost / entry,
              invested: cost,
              highest: entry,
              partial_done: false,
              partial_gross: 0,
              partial_net: 0,
              partial_fees: 0,
              partial_reason: null,
              entry_reason: signal.reason,
              confidence: signal.confidence,
              break_level: brk ? brk.level : 0,
              break_below: 0,
            };
          }
        }
      } else if (use4h && higher?.trend === "down" && !adaptive) {
        // Would the 1h setup have fired on its own? That is what the gate cost
        // (or saved). The cheap early return above means this is the expensive
        // call (full indicator set), so it runs on every 4th such bar and the
        // count is scaled — an estimate with a few percent error, in exchange
        // for staying inside the worker's CPU budget on long runs.
        if ((i + sampleOffset) % 4 === 0) {
          const bare = await evaluateEntry(symbol, window, config, null, options.env);
          if (bare.signal) blockedBy4h += 4;
        }
      }
    }

    // 3. Mark to market for the drawdown.
    const mark = open ? equity + (bar.close - open.entry_price) * open.amount : equity;
    if (mark > peak) peak = mark;
    const dd = peak > 0 ? ((peak - mark) / peak) * 100 : 0;
    if (dd > maxDrawdown) maxDrawdown = dd;
    if (i % 6 === 0 || i === candles.length - 1) curve.push({ ts: bar.ts, equity: round(mark, 2) });
  }

  // Close whatever is still open at the last close so the report is complete.
  if (open) {
    const lastBar = candles[candles.length - 1];
    const proceeds = open.amount * lastBar.close;
    const fees = open.cost * (entryCostPct / 100) + proceeds * (exitCostPct / 100);
    const pnl = proceeds - open.cost;
    const net = pnl - fees;
    const totalPnl = open.partial_gross + pnl;
    const totalNet = open.partial_net + net;
    const totalFees = open.partial_fees + fees;
    equity += net;
    trades.push({
      symbol,
      entry_ts: open.entry_ts,
      exit_ts: lastBar.ts,
      entry_price: open.entry_price,
      exit_price: lastBar.close,
      stop_loss: open.initial_stop_loss,
      take_profit: open.initial_take_profit ?? 0,
      trailing_stop: open.trailing_stop ?? 0,
      amount: open.initial_amount,
      cost: round(open.invested, 2),
      pnl: round(totalPnl, 4),
      net_pnl: round(totalNet, 4),
      pnl_pct: round((totalNet / open.invested) * 100, 2),
      fees: round(totalFees, 4),
      bars: candles.length - 1 - open.entryIndex,
      entry_reason: open.entry_reason,
      exit_reason: open.partial_reason
        ? `${open.partial_reason}; остаток: Конец периода (позиция закрыта по последней цене)`
        : "Конец периода (позиция закрыта по последней цене)",
      exit_kind: "end",
      confidence: open.confidence,
    });
  }

  const wins = trades.filter((t) => t.net_pnl > 0);
  const losses = trades.filter((t) => t.net_pnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.net_pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.net_pnl, 0));
  const netTotal = trades.reduce((s, t) => s + t.net_pnl, 0);
  const feesTotal = trades.reduce((s, t) => s + t.fees, 0);
  const avg = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);

  return {
    symbol,
    bars: candles.length,
    from: candles[warmup]?.ts ?? candles[0]?.ts ?? 0,
    to: candles[candles.length - 1]?.ts ?? 0,
    trades,
    stats: {
      trades: trades.length,
      wins: wins.length,
      losses: losses.length,
      win_rate: trades.length ? round((wins.length / trades.length) * 100, 1) : 0,
      gross_pnl: round(trades.reduce((s, t) => s + t.pnl, 0), 2),
      fees: round(feesTotal, 2),
      net_pnl: round(netTotal, 2),
      net_pnl_pct: round((netTotal / startBalance) * 100, 2),
      max_drawdown_pct: round(maxDrawdown, 2),
      avg_bars: Math.round(avg(trades.map((t) => t.bars))),
      avg_win_pct: round(avg(wins.map((t) => t.pnl_pct)), 2),
      avg_loss_pct: round(avg(losses.map((t) => t.pnl_pct)), 2),
      profit_factor: grossLoss > 0 ? round(grossWin / grossLoss, 2) : null,
      blocked_by_4h: blockedBy4h,
      setups,
      chase_skipped: chaseSkipped,
    },
    equity_curve: curve,
  };
}

/**
 * Portfolio replay: every coin walks the same timeline, while equity, the risk
 * state (drawdown, losing streak, daily loss) and the slot counter are shared
 * across the whole book. This is the honest version of the per-symbol replay:
 * live the bot can hold at most `maxPositionQuotePct`-sized slots and the 5th
 * loss changes the size of the 6th trade.
 *
 * Optional execution realism:
 *  - `makerFillPct` > 0 models the demo/live maker entry: a deterministic
 *    hash of symbol+minute skips that share of entries, and a filled entry
 *    pays only the fee (no taker slippage); exits stay taker.
 *  - `entryFilter` lets a research run emulate the AI filter: return true for
 *    a setup that the AI would have refused.
 */
export interface PortfolioCoin {
  symbol: string;
  candles: Candle[];
}

export interface PortfolioOptions extends Omit<BacktestOptions, "profileStyle"> {
  /** Deterministic maker entry fill rate, % (0 = every entry fills). */
  makerFillPct?: number;
  /** Emulates the AI filter: return true to refuse a setup. */
  entryFilter?: (ctx: { symbol: string; ts: number; features: Record<string, unknown> | null; reason: string }) => boolean;
}

export interface PortfolioReport {
  symbols: string[];
  trades: BacktestTrade[];
  stats: BacktestReport["stats"] & { symbols: number; days: number; maker_skipped: number; ai_rejected: number };
  equity_curve: Array<{ ts: number; equity: number }>;
}

/** Same deterministic hash as execution.ts dryMakerFills (symbol + minute). */
function makerFillsAt(symbol: string, ts: number, fillPct: number): boolean {
  let hash = 2166136261;
  const text = `${symbol}:${Math.floor(ts / 60_000)}`;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 100 < fillPct;
}

export async function backtestPortfolio(
  coins: PortfolioCoin[],
  rawConfig: Partial<StrategyConfig> | StrategyConfig,
  options: PortfolioOptions = {},
): Promise<PortfolioReport> {
  let config = mergeConfig(rawConfig);
  if (config.kind === "style" && config.style) config = applyStyle(config, config.style);
  const adaptive = isAdaptiveEngine(config);
  const p_cooldownStopBars = adaptive ? Number(config.indicators.adaptive.cooldownStopBars) || 0 : 0;
  const startBalance = options.startBalance ?? 1000;
  const feePct = options.feePct ?? BACKTEST_FEE_PCT;
  const slippagePct = options.slippagePct ?? BACKTEST_SLIPPAGE_PCT;
  const makerFillPct = Math.max(
    0,
    Math.min(100, Number(options.makerFillPct ?? (config.execution.entryOrder === "limit" ? MAKER_FILL_PCT : 0)) || 0),
  );
  // A maker entry fills at the signal price (fee only); taker entries pay
  // slippage on top. `makerFillPct` switches the maker model on.
  const entryCostPct = makerFillPct > 0 ? feePct : feePct + slippagePct;
  const exitCostPct = feePct + slippagePct;
  const use4h = options.use4h !== false;
  const warmup = options.warmup ?? 120;
  const maxOpen = config.risk.maxOpenTrades > 0 ? config.risk.maxOpenTrades : Number.POSITIVE_INFINITY;
  const WINDOW = 300;
  const DAY = timeframeMs(DAILY_TIMEFRAME);
  const DAILY_TAIL = 90;
  const bk = breakoutExitConfig(config);

  const btcByTs = new Map<number, number>();
  const btcTs: number[] = [];
  if (adaptive && options.btcCandles) {
    for (const c of options.btcCandles) {
      btcByTs.set(c.ts, c.close);
      btcTs.push(c.ts);
    }
  }
  const btcWindow = (ts: number): Candle[] | null => {
    if (!btcTs.length) return null;
    let lo = 0;
    let hi = btcTs.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (btcTs[mid] <= ts) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (idx < 0) return null;
    const from = Math.max(0, idx + 1 - WINDOW);
    const out: Candle[] = [];
    for (let k = from; k <= idx; k += 1) out.push({ ts: btcTs[k], open: 0, high: 0, low: 0, close: btcByTs.get(btcTs[k]) ?? 0, volume: 0 });
    return out;
  };
  const toDaily = (series: Candle[]): Array<{ ts: number; close: number }> =>
    aggregateCandles(series, DAILY_TIMEFRAME).map((c) => ({ ts: c.ts, close: c.close }));
  const makeDailyCursor = (daily: Array<{ ts: number; close: number }>) => {
    let idx = -1;
    let tail: number[] = [];
    return (ts: number): number[] | null => {
      if (!daily.length) return null;
      const dayStart = Math.floor(ts / DAY) * DAY;
      while (idx + 1 < daily.length && daily[idx + 1].ts < dayStart) {
        idx += 1;
        tail.push(daily[idx].close);
        if (tail.length > DAILY_TAIL) tail.shift();
      }
      return tail.length ? tail : null;
    };
  };
  const btcDailyAt = makeDailyCursor(adaptive && options.btcCandles ? toDaily(options.btcCandles) : []);

  interface OpenPos {
    entryIndex: number;
    entry_ts: number;
    entry_price: number;
    initial_stop_loss: number;
    initial_take_profit: number | null;
    stop_loss: number;
    take_profit: number | null;
    trailing_stop: number | null;
    amount: number;
    cost: number;
    initial_amount: number;
    invested: number;
    highest: number;
    partial_done: boolean;
    partial_gross: number;
    partial_net: number;
    partial_fees: number;
    partial_reason: string | null;
    entry_reason: string;
    confidence: number;
    break_level: number;
    break_below: number;
    entryFeePct: number;
  }
  interface CoinState {
    symbol: string;
    candles: Candle[];
    trend4h: TrendAggregator;
    coinDailyAt: (ts: number) => number[] | null;
    pos: OpenPos | null;
    lastSignalBar: number;
    cooldownUntilIndex: number;
    setups: number;
    chaseSkipped: number;
    blockedBy4h: number;
    next: number;
    latestClose: number;
  }

  const states: CoinState[] = [];
  for (const coin of coins) {
    const candles = coin.candles;
    if (candles.length <= warmup) continue;
    const trend4h = new TrendAggregator(TREND_TIMEFRAME);
    for (let k = 0; k < warmup && k < candles.length; k += 1) trend4h.push(candles[k]);
    states.push({
      symbol: coin.symbol,
      candles,
      trend4h,
      coinDailyAt: makeDailyCursor(adaptive ? toDaily(candles) : []),
      pos: null,
      lastSignalBar: -1,
      cooldownUntilIndex: -1,
      setups: 0,
      chaseSkipped: 0,
      blockedBy4h: 0,
      next: warmup,
      latestClose: candles[warmup - 1]?.close ?? 0,
    });
  }

  const tsSet = new Set<number>();
  for (const st of states) {
    for (let i = warmup; i < st.candles.length; i += 1) tsSet.add(st.candles[i].ts);
  }
  const timeline = Array.from(tsSet).sort((a, b) => a - b);

  let equity = startBalance;
  let peak = equity;
  let maxDrawdown = 0;
  const riskState = { peak: startBalance, consecutiveLosses: 0, dailyLoss: 0, dayKey: "" };
  const trades: BacktestTrade[] = [];
  const curve: Array<{ ts: number; equity: number }> = [];
  let openCount = 0;
  let openCost = 0;
  let makerSkipped = 0;
  let aiRejected = 0;

  const closePosition = (st: CoinState, barTs: number, barIndex: number, price: number, kind: BacktestTrade["exit_kind"], reason: string) => {
    const open = st.pos!;
    const proceeds = open.amount * price;
    const fees = open.cost * (entryCostPct / 100) + proceeds * (exitCostPct / 100);
    const pnl = proceeds - open.cost;
    const net = pnl - fees;
    const totalPnl = open.partial_gross + pnl;
    const totalNet = open.partial_net + net;
    const totalFees = open.partial_fees + fees;
    equity += net;
    openCost = Math.max(0, openCost - open.cost);
    openCount -= 1;
    if (equity > riskState.peak) riskState.peak = equity;
    riskState.consecutiveLosses = totalNet < 0 ? riskState.consecutiveLosses + 1 : 0;
    if (totalNet < 0) {
      riskState.dayKey = new Date(barTs).toISOString().slice(0, 10);
      riskState.dailyLoss += Math.abs(totalNet);
    }
    trades.push({
      symbol: st.symbol,
      entry_ts: open.entry_ts,
      exit_ts: barTs,
      entry_price: open.entry_price,
      exit_price: price,
      stop_loss: open.initial_stop_loss,
      take_profit: open.initial_take_profit ?? 0,
      trailing_stop: open.trailing_stop ?? 0,
      amount: open.initial_amount,
      cost: round(open.invested, 2),
      pnl: round(totalPnl, 4),
      net_pnl: round(totalNet, 4),
      pnl_pct: round((totalNet / open.invested) * 100, 2),
      fees: round(totalFees, 4),
      bars: barIndex - open.entryIndex,
      entry_reason: open.entry_reason,
      exit_reason: open.partial_reason ? `${open.partial_reason}; остаток: ${reason}` : reason,
      exit_kind: kind,
      confidence: open.confidence,
    });
    st.pos = null;
    const cooldownBars = adaptive ? Number(config.indicators.adaptive.cooldownStopBars) || 0 : 0;
    if (kind === "stop" && cooldownBars > 0) {
      st.cooldownUntilIndex = Math.max(st.cooldownUntilIndex, barIndex + cooldownBars * 4);
    }
  };

  for (let ti = 0; ti < timeline.length; ti += 1) {
    const ts = timeline[ti];
    const active: Array<{ st: CoinState; i: number; bar: Candle; window: Candle[]; higher: ReturnType<typeof higherTrend> | null }> = [];

    // Advance every coin that has a bar at this timestamp and manage its position.
    for (const st of states) {
      if (st.next >= st.candles.length || st.candles[st.next].ts !== ts) continue;
      const i = st.next;
      st.next += 1;
      const bar = st.candles[i];
      const from = Math.max(0, i + 1 - WINDOW);
      const window = st.candles.slice(from, i + 1);
      const higher = use4h ? higherTrend(st.trend4h.push(bar)) : null;
      st.latestClose = bar.close;
      active.push({ st, i, bar, window, higher });

      const open = st.pos;
      if (!open) continue;
      const sinceWindow = barsSince(window, bar.ts);
      let exit: ExitDecision | null = null;
      let partial: { ratio: number; newStop: number; newTrailing: number } | null = null;
      if (bk && open.break_level > 0) {
        const bstep = breakoutStep(sinceWindow, open.break_below, open.break_level, bk);
        open.break_below = bstep.below;
        if (bstep.exit) exit = bstep.exit;
      }
      if (!exit) {
        if (adaptive) {
          open.highest = Math.max(open.highest, bar.close);
          const step = manageAdaptive(completedH4(window), sinceWindow, config, {
            avg_price: open.entry_price,
            stop_loss: open.stop_loss,
            take_profit: open.take_profit,
            trailing_stop: open.trailing_stop,
            partial_exit_done: open.partial_done ? 1 : 0,
            highest_price: open.highest,
            opened_at: open.entry_ts,
            entry_fee_pct: open.entryFeePct,
          });
          if (step.changed && step.trailing_stop !== null) open.trailing_stop = step.trailing_stop;
          if (step.partial) {
            partial = step.partial;
            exit = step.exit;
          } else {
            exit = step.exit;
          }
        } else {
          const step = manageClassic(window, sinceWindow, config, {
            amount: open.amount,
            avg_price: open.entry_price,
            stop_loss: open.stop_loss,
            take_profit: open.take_profit,
            trailing_stop: open.trailing_stop,
            partial_exit_done: open.partial_done ? 1 : 0,
            highest_price: open.highest,
            opened_at: open.entry_ts,
          });
          if (step.partial) {
            partial = step.partial;
            exit = step.exit;
            if (step.partial.highest > open.highest) open.highest = step.partial.highest;
          } else {
            if (step.changed && step.stop_loss !== null) {
              open.stop_loss = step.stop_loss;
              if (step.trailing_stop !== null) open.trailing_stop = step.trailing_stop;
            }
            if (step.highest_price !== null) open.highest = step.highest_price;
            exit = step.exit;
          }
        }
      }
      if (partial && exit) {
        const soldAmount = open.amount * partial.ratio;
        const soldCost = open.cost * partial.ratio;
        const proceeds = soldAmount * exit.price;
        const fees = soldCost * (entryCostPct / 100) + proceeds * (exitCostPct / 100);
        const gross = proceeds - soldCost;
        const net = gross - fees;
        open.partial_gross += gross;
        open.partial_fees += fees;
        open.partial_net += net;
        open.partial_reason = exit.reason;
        open.partial_done = true;
        open.amount -= soldAmount;
        open.cost -= soldCost;
        openCost = Math.max(0, openCost - soldCost);
        open.stop_loss = partial.newStop;
        open.trailing_stop = partial.newTrailing;
        equity += net;
        if (equity > riskState.peak) riskState.peak = equity;
      } else if (exit?.exit) {
        closePosition(st, bar.ts, i, exit.price, exit.kind === "none" ? "indicator" : exit.kind, exit.reason);
      }
    }

    // New entries after every exit at this timestamp, in coin order.
    for (const { st, i, bar, window, higher } of active) {
      if (st.pos || openCount >= maxOpen || equity <= startBalance * 0.05) continue;
      if (adaptive && p_cooldownStopBars > 0 && i < st.cooldownUntilIndex) continue;
      let signal: { stop_loss: number | null; take_profit: number | null; trailing_stop?: number | null; size_factor?: number; confidence: number; reason: string } | null = null;
      if (adaptive) {
        const btc = btcWindow(bar.ts);
        const btcTrend = use4h && btc && btc.length >= 120 ? higherTrend(aggregateCandles(btc, TREND_TIMEFRAME)) : null;
        const evaluation = evaluateAdaptiveEntry(st.symbol, window, config, higher, {
          btcTrend,
          dailyCloses: st.coinDailyAt(bar.ts),
          btcDailyCloses: btcDailyAt(bar.ts),
        });
        signal = evaluation.signal;
        if (signal && options.entryFilter?.({ symbol: st.symbol, ts: bar.ts, features: evaluation.features as Record<string, unknown>, reason: signal.reason })) {
          aiRejected += 1;
          signal = null;
        }
      } else {
        signal = (await evaluateEntry(st.symbol, window, config, higher, options.env)).signal;
      }
      if (!signal) {
        if (use4h && higher?.trend === "down" && !adaptive) {
          const bare = await evaluateEntry(st.symbol, window, config, null, options.env);
          if (bare.signal) st.blockedBy4h += 1;
        }
        continue;
      }
      if (isChasingEntry(window, (config.entry as { maxChasePct?: number }).maxChasePct)) {
        st.chaseSkipped += 1;
        continue;
      }
      st.setups += 1;
      if (i === st.lastSignalBar) continue;
      st.lastSignalBar = i;
      if (makerFillPct > 0 && !makerFillsAt(st.symbol, bar.ts, makerFillPct)) {
        makerSkipped += 1;
        continue;
      }
      const entry = bar.close;
      const levels = adaptive
        ? { stop_loss: Number(signal.stop_loss), take_profit: Number(signal.take_profit) }
        : await protectiveLevels(window, config, entry, {}, options.env, st.symbol);
      // Account-wide open risk for the portfolio heat cap (same formula as risk.ts).
      let openRisk = 0;
      for (const other of states) {
        if (!other.pos) continue;
        const p = other.pos;
        const dist = p.stop_loss > 0 && p.stop_loss < p.entry_price
          ? (p.entry_price - p.stop_loss) / p.entry_price
          : 0.02;
        openRisk += p.cost * (dist + ROUND_TRIP_COST_PCT / 100);
      }
      const cost = sizeLikeLive(
        equity,
        entry,
        levels.stop_loss,
        config,
        adaptive ? Math.max(0, Math.min(1, Number(signal.size_factor ?? 1))) : 1,
        openCost,
        openCount,
        riskState,
        bar.ts,
        openRisk,
      );
      if (cost >= 5 && levels.stop_loss > 0 && levels.stop_loss < entry) {
        openCount += 1;
        openCost += cost;
        const brk = entryBreakout(window, bar.ts, entry, bk);
        const stopForExit = brk ? brk.emergencyStop : levels.stop_loss;
        st.pos = {
          entryIndex: i,
          entry_ts: bar.ts,
          entry_price: entry,
          initial_stop_loss: stopForExit,
          initial_take_profit: levels.take_profit,
          stop_loss: stopForExit,
          take_profit: levels.take_profit,
          trailing_stop: adaptive ? Number(signal.trailing_stop ?? levels.stop_loss) : null,
          amount: cost / entry,
          cost,
          initial_amount: cost / entry,
          invested: cost,
          highest: entry,
          partial_done: false,
          partial_gross: 0,
          partial_net: 0,
          partial_fees: 0,
          partial_reason: null,
          entry_reason: signal.reason,
          confidence: signal.confidence,
          break_level: brk ? brk.level : 0,
          break_below: 0,
          entryFeePct: entryCostPct,
        };
      }
    }

    // Mark the whole book to market.
    let mark = equity;
    for (const st of states) {
      if (st.pos) mark += (st.latestClose - st.pos.entry_price) * st.pos.amount;
    }
    if (mark > peak) peak = mark;
    const dd = peak > 0 ? ((peak - mark) / peak) * 100 : 0;
    if (dd > maxDrawdown) maxDrawdown = dd;
    if (ti % 6 === 0 || ti === timeline.length - 1) curve.push({ ts, equity: round(mark, 2) });
  }

  // Close whatever is still open at each coin's last bar.
  for (const st of states) {
    if (!st.pos) continue;
    const lastBar = st.candles[st.candles.length - 1];
    closePosition(st, lastBar.ts, st.candles.length - 1, lastBar.close, "end", "Конец периода (позиция закрыта по последней цене)");
  }

  const wins = trades.filter((t) => t.net_pnl > 0);
  const losses = trades.filter((t) => t.net_pnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.net_pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.net_pnl, 0));
  const netTotal = trades.reduce((s, t) => s + t.net_pnl, 0);
  const feesTotal = trades.reduce((s, t) => s + t.fees, 0);
  const avg = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
  const from = Math.min(...states.map((st) => st.candles[warmup]?.ts ?? st.candles[0]?.ts ?? 0));
  const to = Math.max(...states.map((st) => st.candles[st.candles.length - 1]?.ts ?? 0));
  trades.sort((a, b) => a.entry_ts - b.entry_ts);
  return {
    symbols: states.map((st) => st.symbol),
    trades,
    stats: {
      symbols: states.length,
      days: Number.isFinite(from) && Number.isFinite(to) ? Math.max(1, Math.round((to - from) / DAY_MS)) : 0,
      trades: trades.length,
      wins: wins.length,
      losses: losses.length,
      win_rate: trades.length ? round((wins.length / trades.length) * 100, 1) : 0,
      gross_pnl: round(trades.reduce((s, t) => s + t.pnl, 0), 2),
      fees: round(feesTotal, 2),
      net_pnl: round(netTotal, 2),
      net_pnl_pct: round((netTotal / startBalance) * 100, 2),
      max_drawdown_pct: round(maxDrawdown, 2),
      avg_bars: Math.round(avg(trades.map((t) => t.bars))),
      avg_win_pct: round(avg(wins.map((t) => t.pnl_pct)), 2),
      avg_loss_pct: round(avg(losses.map((t) => t.pnl_pct)), 2),
      profit_factor: grossLoss > 0 ? round(grossWin / grossLoss, 2) : null,
      blocked_by_4h: states.reduce((s, st) => s + st.blockedBy4h, 0),
      setups: states.reduce((s, st) => s + st.setups, 0),
      chase_skipped: states.reduce((s, st) => s + st.chaseSkipped, 0),
      maker_skipped: makerSkipped,
      ai_rejected: aiRejected,
    },
    equity_curve: curve,
  };
}

/** Merge per-symbol reports into one portfolio view (equity is shared, not per symbol). */
export function summarizeBacktest(reports: BacktestReport[], startBalance: number): {
  stats: BacktestReport["stats"] & { symbols: number; days: number };
  equity_curve: Array<{ ts: number; equity: number }>;
} {
  const all = reports.flatMap((r) => r.trades).sort((a, b) => a.exit_ts - b.exit_ts);
  const wins = all.filter((t) => t.net_pnl > 0);
  const losses = all.filter((t) => t.net_pnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.net_pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.net_pnl, 0));
  const netTotal = all.reduce((s, t) => s + t.net_pnl, 0);
  const feesTotal = all.reduce((s, t) => s + t.fees, 0);
  const avg = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);

  // Shared equity: every closed trade moves one balance, in exit order.
  let equity = startBalance;
  let peak = equity;
  let maxDrawdown = 0;
  const curve: Array<{ ts: number; equity: number }> = [];
  for (const t of all) {
    equity += t.net_pnl;
    if (equity > peak) peak = equity;
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDrawdown) maxDrawdown = dd;
    curve.push({ ts: t.exit_ts, equity: round(equity, 2) });
  }

  const from = Math.min(...reports.map((r) => r.from).filter(Boolean));
  const to = Math.max(...reports.map((r) => r.to).filter(Boolean));
  return {
    stats: {
      symbols: reports.length,
      days: Number.isFinite(from) && Number.isFinite(to) ? Math.max(1, Math.round((to - from) / DAY_MS)) : 0,
      trades: all.length,
      wins: wins.length,
      losses: losses.length,
      win_rate: all.length ? round((wins.length / all.length) * 100, 1) : 0,
      gross_pnl: round(all.reduce((s, t) => s + t.pnl, 0), 2),
      fees: round(feesTotal, 2),
      net_pnl: round(netTotal, 2),
      net_pnl_pct: round((netTotal / startBalance) * 100, 2),
      max_drawdown_pct: round(maxDrawdown, 2),
      avg_bars: Math.round(avg(all.map((t) => t.bars))),
      avg_win_pct: round(avg(wins.map((t) => t.pnl_pct)), 2),
      avg_loss_pct: round(avg(losses.map((t) => t.pnl_pct)), 2),
      profit_factor: grossLoss > 0 ? round(grossWin / grossLoss, 2) : null,
      blocked_by_4h: reports.reduce((s, r) => s + r.stats.blocked_by_4h, 0),
      setups: reports.reduce((s, r) => s + r.stats.setups, 0),
      chase_skipped: reports.reduce((s, r) => s + (r.stats.chase_skipped ?? 0), 0),
    },
    equity_curve: curve,
  };
}

/** Bars needed to cover `days` on 1h, with warm-up on top. */
export function barsForDays(days: number): number {
  return Math.ceil((days * DAY_MS) / timeframeMs(ENTRY_TIMEFRAME)) + 120;
}
