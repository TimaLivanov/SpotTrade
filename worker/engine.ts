import { aiConfirmSignal, buildMarketContext, type AiTrackRecord, type AiVerdict } from "./ai";
import { activeLessons } from "./lessons";
import { getNewsDigest } from "./news";
import { getTradingMode, logEvent, tradingEnabled } from "./db";
import {
  allSourcesPaused,
  cachedCandles,
  fetchCandles,
  pauseTrigger,
  resetSubrequestBudget,
  subrequestBudgetLeft,
  toCanonicalSymbol,
  tradablePairs,
} from "./exchanges";
import { executeBuy, executeSell } from "./execution";
import { buildRiskContext, evaluateRisk, type RiskContext } from "./risk";
import { aggregateCandles, DAILY_TIMEFRAME, ENTRY_TIMEFRAME, higherTrend, timeframeMs, TREND_TIMEFRAME, type TrendReading } from "./timeframes";
import { barsSince, manageClassic, roundPrice, type ExitDecision } from "./exits";
import { breakoutExitConfig, breakoutStep, breakoutSupportLevel, chaseStretch, entryBreakout, isChasingEntry } from "./level_exit";
import { approvedMessage, notify, tradeErrorMessage } from "./notify";
import type { BotRow, Candle, Env, ExchangeAccount, StrategyConfig, TradeSignal } from "./types";
import { mergeConfig } from "./types";
import { completedH4, evaluateAdaptiveEntry, evaluateEntry, manageAdaptive } from "./strategy";
import { applyStyle, isAdaptiveEngine, loadCoinProfiles, normalizeCoinStyle, type CoinProfileRow } from "./profiles";
import { syncShadowTrades } from "./shadow";
import type { CoinStyle } from "./types";

export interface CycleResult {
  bots: number;
  scanned: number;
  signals: number;
  trades: number;
  errors: string[];
}

/**
 * Highest price seen since entry: the persisted peak plus the highs of fresh
 * 1h bars after entry (and the current price). Used for the post-partial
 * trailing stop, which trails from the peak HIGH rather than the last close.
 */
function peakHighSinceEntry(base: number | null, window: Candle[], price: number, openedAt?: string | null): number {
  let peak = base != null && Number.isFinite(Number(base)) ? Number(base) : 0;
  const entryMs = openedAt ? Date.parse(String(openedAt).replace(" ", "T") + "Z") : NaN;
  for (const bar of window) {
    if (Number.isFinite(entryMs) && bar.ts <= entryMs) continue;
    if (bar.high > peak) peak = bar.high;
  }
  if (price > peak) peak = price;
  return peak > 0 ? peak : price;
}

const TIMEFRAME_MINUTES: Record<string, number> = {
  "1m": 1,
  "5m": 5,
  "15m": 15,
  "1h": 60,
  "4h": 240,
  "1d": 1440,
};

// Rough cost of one bot that finds a signal: AI check + order + Telegram message.
export const MIN_BUDGET_PER_BOT = 3;

interface BotRef {
  id: number;
  name: string;
}

/** Everything a bot needs for one cycle, resolved from D1 before any market request. */
interface BotPlan {
  bot: BotRow;
  account: ExchangeAccount;
  config: StrategyConfig;
  symbols: string[];
  /** Symbols the bot does not trade but needs as context (BTC for AdaptiveTrend). */
  contextSymbols?: string[];
  /** Symbols from the bot config that the exchange does not list. */
  invalid: string[];
  windowMinutes: number;
}

interface OpenPositionRow {
  id: number;
  symbol: string;
  amount: number;
  avg_price: number;
  stop_loss: number | null;
  take_profit: number | null;
  /** AdaptiveTrend: the ATR trailing level; null for classic positions. */
  trailing_stop: number | null;
  /** 1 when the partial exit already fired (Classic 60% / Adaptive 80%). */
  partial_exit_done: number | null;
  /** Highest close seen since entry — used for trailing-from-peak after partial exit. */
  highest_price: number | null;
  /** Lowest price seen since entry — MFE/MAE diagnostics at exit. */
  lowest_price?: number | null;
  updated_at: string | null;
  opened_at: string | null;
  bot_id: number | null;
  exchange_account_id: number;
  /** Style template the position was opened with (profile / style bots). */
  profile_style?: string | null;
  break_level?: number | null;
  break_below?: number | null;
  break_alerted?: number | null;
  /** Frozen strategy config of the trade that opened this position. */
  exit_config?: string | null;
  /** Actual entry fee as % of notional (for the fee-aware breakeven stop). */
  entry_fee_pct?: number | null;
}

/** Per-position exit config snapshot: a strategy switch must not move an open trade's stop rules. */
function parseExitConfigSnapshot(text: string | null | undefined): StrategyConfig | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? mergeConfig(parsed) : null;
  } catch {
    return null;
  }
}

function marketKey(exchange: string, symbol: string, timeframe: string): string {
  return `${exchange}|${symbol}|${timeframe}`;
}

/** SL/TP only: a manual position has no strategy, so indicator exits do not apply. */
function protectOnlyConfig(): StrategyConfig {
  const cfg = mergeConfig(null);
  cfg.indicators.rsi.enabled = false;
  cfg.exit.emaCrossDown = false;
  // A manual position has no strategy: its stop/target are closed in full,
  // never partially banked by the strategy's double-exit rule.
  cfg.exit.doubleExit.enabled = false;
  return cfg;
}

/**
 * Bars an exit check may act on. Normally the cycle runs every minute, so a
 * violation is seen on the bar that produced it. After a downtime (bot off,
 * data outage, bug) the window would otherwise contain hours of old bars and
 * an exit would be booked at the old bar's close while the market has moved
 * (LIT: stop "filled" at the 04:00 close 2.4941, then bought back at 2.5614).
 * So only bars that closed within the last 10 minutes (plus the forming bar)
 * are scanned; if the price is still beyond the level now, the latest bar
 * triggers the exit at the CURRENT price; if the price recovered, the old
 * break is history and the position keeps working with the same stop.
 */
const EXIT_CATCHUP_MS = 10 * 60_000;

function freshExitWindow(candles: Candle[], sinceMs: number | null, barMs: number): Candle[] {
  const since = barsSince(candles, sinceMs);
  const cutoff = Date.now() - EXIT_CATCHUP_MS;
  const fresh = since.filter((c) => c.ts + barMs >= cutoff);
  if (fresh.length) return fresh;
  return candles.slice(-1);
}

interface ManagedPosition {
  id: number;
  symbol: string;
  amount: number;
  avg_price: number;
  stop_loss: number | null;
  take_profit: number | null;
  trailing_stop: number | null;
  partial_exit_done: number | null;
  highest_price: number | null;
  lowest_price?: number | null;
  updated_at: string | null;
  opened_at: string | null;
  bot_id: number | null;
  profile_style?: string | null;
  break_level?: number | null;
  break_below?: number | null;
  break_alerted?: number | null;
  exit_config?: string | null;
  entry_fee_pct?: number | null;
}

/**
 * Breakout-exit step for one open position (level_exit.ts). Two modes:
 *
 *  - exit mode (config.exit.breakoutExit.enabled): updates the below-level
 *    counter, sends the informational alerts and SELLS when the break is
 *    confirmed. Returns true when the position was closed here.
 *  - alert-only mode (default): no selling at all — just the same
 *    watch / false-breakout alerts against the rolling 10-day low, so the
 *    user sees a support break on an open position without changing trades.
 *    The backtest showed that widening the stop loses money, so alerts are
 *    the default and the exit mode stays opt-in per strategy.
 *
 * Returns true only when the position was sold (exit mode, confirmed break).
 */
async function manageBreakout(
  env: Env,
  bot: BotRef,
  account: ExchangeAccount,
  position: ManagedPosition,
  config: StrategyConfig,
  candles: Candle[],
  window: Candle[],
  dryRun: boolean,
): Promise<boolean> {
  const symbol = toCanonicalSymbol(position.symbol ?? "");
  if (!symbol) {
    await logEvent(env, "error", `Невалидный символ позиции: ${position.symbol}`, bot.id);
    return false;
  }
  const bk = breakoutExitConfig(config);
  const prevBelow = Number(position.break_below ?? 0);
  let level = Number(position.break_level ?? 0);
  let below = prevBelow;
  let exit: ReturnType<typeof breakoutStep>["exit"] | null = null;
  if (!bk) {
    // Alert-only: rolling 10-day low over the closed bars we already have.
    // The state is just «below or not» — no confirmation counter to grow.
    level = breakoutSupportLevel(candles, Number.MAX_SAFE_INTEGER, 240);
    if (!(level > 0)) return false;
    const lastClose = candles[candles.length - 1]?.close ?? 0;
    below = lastClose > 0 && lastClose < level ? 1 : 0;
  } else {
    if (!(level > 0)) return false;
    const step = breakoutStep(window, prevBelow, level, bk);
    below = step.below;
    exit = step.exit;
  }
  const alerted = Number(position.break_alerted ?? 0) === 1;
  const nowAlerted = below > 0;
  if (below !== prevBelow || nowAlerted !== alerted) {
    // Alert-only mode must not touch updated_at: the manage steps use it to
    // decide which bars are new, and the rolling alert re-checks every cycle.
    await env.DB.prepare(
      bk
        ? "UPDATE positions SET break_below = ?, break_alerted = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
        : "UPDATE positions SET break_below = ?, break_alerted = ? WHERE id = ?",
    )
      .bind(below, nowAlerted ? 1 : 0, position.id)
      .run();
  }
  if (nowAlerted && !alerted) {
    const msg = `⚠️ ${symbol}: цена пробила поддержку ${roundPrice(level)} — ${bk ? `жду подтверждение (${bk.confirmBars} закр. бара ниже уровня)` : "сильный уровень пробит"}. Страховочный стоп ${position.stop_loss ? roundPrice(Number(position.stop_loss)) : "—"}`;
    await logEvent(env, "info", msg, position.bot_id);
    await notify(env, "alerts", msg, position.bot_id);
  } else if (!nowAlerted && alerted) {
    const msg = `↩️ ${symbol}: ложный пробой — цена вернулась выше ${roundPrice(level)}, ${bk ? "выход отменён, позиция продолжает работать" : "давление ослабло"}`;
    await logEvent(env, "info", msg, position.bot_id);
    await notify(env, "alerts", msg, position.bot_id);
  }
  if (!exit) return false;
  try {
    await executeSell(
      env,
      bot,
      account,
      { id: position.id, symbol, amount: position.amount, avg_price: position.avg_price, opened_at: position.opened_at },
      exit.reason,
      dryRun,
      exit.price,
      position.bot_id ?? null,
    );
    return true;
  } catch (error) {
    await logEvent(
      env,
      "error",
      `Не удалось продать ${symbol} по пробою уровня: ${error instanceof Error ? error.message : String(error)}`,
      position.bot_id,
    );
    return false;
  }
}

/**
 * Run the Classic exit state machine for one open position: partial fill at
 * the first target of doubleExit, breakeven + ATR trailing for the runner,
 * close-confirmed stop, normal target and indicator exits. Persists the
 * levels and executes the sell; returns what happened so callers can count
 * trades and report errors without duplicating the logic.
 */
async function runClassicPosition(
  env: Env,
  bot: BotRef,
  account: ExchangeAccount,
  position: ManagedPosition,
  config: StrategyConfig,
  candles: Candle[],
  window: Candle[],
  dryRun: boolean,
): Promise<{ traded: boolean; partial: boolean; exit: ExitDecision | null; error?: string }> {
  const symbol = toCanonicalSymbol(position.symbol);
  // Confirmed support break closes the position before the classic state
  // machine runs — the % stop is only the widened emergency backstop here.
  // Without breakoutExit the same call is alert-only (no selling).
  if (await manageBreakout(env, bot, account, position, config, candles, window, dryRun)) {
    return { traded: true, partial: false, exit: null };
  }
  const step = manageClassic(candles, window, config, position);
  const botIdOverride = position.bot_id ?? null;
  if (step.partial) {
    try {
      await executeSell(
        env,
        bot,
        account,
        { id: position.id, symbol, amount: position.amount, avg_price: position.avg_price, opened_at: position.opened_at },
        step.exit.reason,
        dryRun,
        step.exit.price,
        botIdOverride,
        step.partial.ratio,
        { exitKind: step.exit.kind, takeProfitOrder: config.execution.takeProfitOrder },
      );
      await env.DB.prepare(
        "UPDATE positions SET partial_exit_done = 1, stop_loss = ?, trailing_stop = ?, highest_price = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      )
        .bind(step.partial.newStop, step.partial.newTrailing, step.partial.highest, position.id)
        .run();
      await logEvent(
        env,
        "info",
        `Частичный выход ${Math.round(step.partial.ratio * 100)}% ${symbol} @ ${step.exit.price}, стоп перенесён на безубыток ${step.partial.newStop} (трейлинг ${step.partial.newTrailing})`,
        position.bot_id,
      );
      return { traded: true, partial: true, exit: step.exit };
    } catch (error) {
      return {
        traded: false,
        partial: true,
        exit: step.exit,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (step.changed && step.stop_loss !== null) {
    await env.DB.prepare(
      "UPDATE positions SET stop_loss = ?, trailing_stop = ?, highest_price = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    )
      .bind(step.stop_loss, step.trailing_stop, step.highest_price, position.id)
      .run();
  } else if (step.highestChanged && step.highest_price !== null) {
    await env.DB.prepare("UPDATE positions SET highest_price = ? WHERE id = ?")
      .bind(step.highest_price, position.id)
      .run();
  }

  if (!step.exit.exit) return { traded: false, partial: false, exit: null };
  try {
    await executeSell(
      env,
      bot,
      account,
      { id: position.id, symbol, amount: position.amount, avg_price: position.avg_price, opened_at: position.opened_at },
      step.exit.reason,
      dryRun,
      step.exit.price,
      botIdOverride,
      undefined,
      { exitKind: step.exit.kind, takeProfitOrder: config.execution.takeProfitOrder },
    );
    return { traded: true, partial: false, exit: step.exit };
  } catch (error) {
    return {
      traded: false,
      partial: false,
      exit: step.exit,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function resolveBotConfig(env: Env, bot: BotRow): Promise<StrategyConfig> {
  if (bot.strategy_id) {
    const strategy = await env.DB.prepare("SELECT params, is_active, name FROM strategies WHERE id = ?")
      .bind(bot.strategy_id)
      .first<{ params: string; is_active: number; name: string }>();
    // A rejected strategy sits in drafts until the user brings it back; its
    // bots must not trade meanwhile, whatever their own status says.
    if (strategy && !strategy.is_active) {
      throw new Error(`Стратегия «${strategy.name}» в черновике — бот не торгует, пока её не вернут в работу`);
    }
    return mergeConfig(strategy?.params ?? bot.config);
  }
  return mergeConfig(bot.config);
}

export async function runCycle(env: Env, onlyBotId?: number): Promise<CycleResult> {
  const result: CycleResult = { bots: 0, scanned: 0, signals: 0, trades: 0, errors: [] };
  resetSubrequestBudget();
  const enabled = await tradingEnabled(env);
  const tradingMode = await getTradingMode(env);

  const query = onlyBotId
    ? "SELECT * FROM bots WHERE id = ?"
    : "SELECT * FROM bots WHERE status = 'running'";
  const { results: bots } = onlyBotId
    ? await env.DB.prepare(query).bind(onlyBotId).all<BotRow>()
    : await env.DB.prepare(query).all<BotRow>();
  if (!bots.length) return result;

  // Phase 1 — resolve every bot's plan (D1 only, no external requests).
  const plans: BotPlan[] = [];
  for (const bot of bots) {
    result.bots += 1;
    try {
      plans.push(await resolveBotPlan(env, bot));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.errors.push(`Бот #${bot.id}: ${message}`);
      await env.DB.prepare("UPDATE bots SET last_error = ?, last_run = CURRENT_TIMESTAMP WHERE id = ?")
        .bind(message.slice(0, 500), bot.id)
        .run();
      await logEvent(env, "error", `Ошибка цикла: ${message}`, bot.id);
    }
  }
  const market = new Map<string, Candle[]>();
  const failed = new Map<string, string>();
  if (!plans.length) {
    // No running bot — manual positions still need their stop/target watched.
    await protectOpenPositions(env, plans, market, failed, tradingMode.effective, result);
    return result;
  }

  // Phase 1b — one instrument request (OKX spot catalog, cached 10 min); used
  // to drop pairs the data venue does not list (e.g. XMR/TON have no OKX spot
  // market). "exists" here means exactly "fetchCandles will succeed".
  const knownByExchange = new Map<string, Set<string>>();
  for (const exchange of new Set(plans.map((p) => p.account.exchange))) {
    try {
      const { pairs } = await tradablePairs(exchange, "USDT");
      if (pairs.size) knownByExchange.set(exchange, pairs);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.errors.push(`Тикеры ${exchange}: ${message}`);
      // Visible in the event log: a silent failure here used to pause a venue
      // every cycle with nothing in the log to explain the "в паузе" message.
      await logEvent(env, "warning", `Список пар ${exchange} недоступен: ${message.slice(0, 400)}`, null);
    }
  }
  for (const plan of plans) {
    const known = knownByExchange.get(plan.account.exchange);
    if (!known) continue; // no pair list — trust the config, candles will tell
    plan.invalid = plan.symbols.filter((s) => !known.has(s));
    plan.symbols = plan.symbols.filter((s) => known.has(s));
    // Self-heal: pairs the exchange does not list are removed from the bot once,
    // so the card stops showing "Нет такой пары" on every cycle.
    if (plan.invalid.length && plan.bot.symbols) {
      await pruneBotSymbols(env, plan.bot.id, plan.bot.symbols, plan.invalid);
    }
  }

  // Phase 2 — fetch every unique (exchange, symbol) once for all bots, always
  // on the entry timeframe. The 4h direction is derived from these same bars
  // (aggregateCandles), so the linkage costs no extra exchange request.
  // AdaptiveTrend bots also need BTC/USDT on the same venue (the benchmark for
  // the 4h direction). BTC's daily bars feed relative strength and the market
  // regime. Daily bars for coins that already have an open position are never
  // read (entries are skipped while a position is open and exits only use 1h/4h
  // bars), so they are not fetched — they used to burn the 50-request budget
  // and leave every bot skipped for lack of budget after each cycle.
  const btc = toCanonicalSymbol("BTC/USDT");
  // Two queues, not one: the entry timeframe is what every bot decides on and
  // what every open position's stop is watched on, so it is fetched first.
  // Daily bars (relative strength, regime) come after, with whatever budget is
  // left — a missing daily reading only skips a coin for one cycle, a missing
  // 1h bar leaves a position unwatched.
  const fetchList: Array<{ exchange: string; symbol: string; timeframe: string; botId: number }> = [];
  const dailyList: typeof fetchList = [];
  const queue = (exchange: string, symbol: string, timeframe: string, botId: number) => {
    const key = marketKey(exchange, symbol, timeframe);
    if (market.has(key) || failed.has(key) || fetchList.some((f) => f.exchange === exchange && f.symbol === symbol && f.timeframe === timeframe)) return;
    if (dailyList.some((f) => f.exchange === exchange && f.symbol === symbol && f.timeframe === timeframe)) return;
    (timeframe === DAILY_TIMEFRAME ? dailyList : fetchList).push({ exchange, symbol, timeframe, botId });
  };
  for (const plan of plans) {
    const adaptive = isAdaptiveEngine(plan.config);
    if (adaptive && !plan.symbols.includes(btc)) plan.contextSymbols = [btc];
    for (const symbol of [...plan.symbols, ...(plan.contextSymbols ?? [])]) {
      queue(plan.account.exchange, symbol, ENTRY_TIMEFRAME, plan.bot.id);
      // AdaptiveTrend reads daily closes for relative strength, the coin's
      // 7-day momentum and the market filter's 30-day trend. Without them
      // those filters silently pass (closedDaily returns null), so the live
      // bot traded coins the backtest would have rejected. Daily candles have
      // a 6h TTL in D1, so on most cycles they cost no external request.
      if (adaptive) {
        queue(plan.account.exchange, symbol, DAILY_TIMEFRAME, plan.bot.id);
      }
    }
  }
  // BTC's daily bars are the benchmark for relative strength and the market
  // regime: one request that every adaptive bot depends on. Put it at the head
  // of the daily queue — queued 21st it arrived after the 50-request budget was
  // spent, and every bot silently lost those two filters for the whole cycle.
  const btcDaily = dailyList.findIndex((f) => f.symbol === btc);
  if (btcDaily > 0) dailyList.unshift(dailyList.splice(btcDaily, 1)[0]);
  // Reserve the minimum the bots need for AI verdicts and execution: daily
  // candles older than TTL can wait one minute in the D1 cache, while a cycle
  // whose Phase 3 is skipped cannot manage exits at all. Stale rows are tried
  // again next tick (fresh ones cost no network request), so a 21-symbol book
  // finishes its daily refresh across two ticks instead of starving the bots.
  const botReserve = plans.length * MIN_BUDGET_PER_BOT;
  // When every venue is paused (rate limit + geo-block) stop asking: each further
  // call would only repeat the same error and flood the event log with copies.
  let pause = allSourcesPaused();
  if (pause) {
    const trigger = pauseTrigger();
    await logEvent(
      env,
      "warning",
      `${pause}${trigger ? ` Причина паузы ${trigger.source}: ${trigger.detail}` : ""}`,
      null,
    );
  }
  let budgetNote: string | null = null;
  let deferredNote: string | null = null;
  for (const item of [...fetchList, ...dailyList]) {
    const key = marketKey(item.exchange, item.symbol, item.timeframe);
    if (pause) {
      // A pause must not blind the cycle: serve whatever the cache holds and
      // only give up on coins whose cache is empty too.
      const fromCache = await cachedCandles(env, item.symbol, item.timeframe, 300);
      if (fromCache) {
        market.set(key, fromCache);
        continue;
      }
      failed.set(key, pause);
      continue;
    }
    try {
      const daily = item.timeframe === DAILY_TIMEFRAME;
      market.set(
        key,
        await fetchCandles(env, item.exchange, item.symbol, item.timeframe, daily ? 90 : 300, daily ? botReserve : 0),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.set(key, message);
      // A coin without daily history (new listing, venue gap) is not an error
      // worth a line every cycle: the strategy simply skips it.
      const overBudget = /исчерпан лимит/.test(message);
      const deferred = /обновление отложено/.test(message);
      if (overBudget) {
        budgetNote =
          budgetNote ??
          (item.timeframe === DAILY_TIMEFRAME
            ? "Дневные свечи не обновлены для части монет — лимит запросов Cloudflare на этот цикл"
            : "Часть свечей 1h не обновлена — лимит запросов Cloudflare на этот цикл");
      }
      if (deferred && !deferredNote) {
        deferredNote = "Часть дневных свечей обновим следующим циклом — бюджет сохранён для решений ботов";
      }
      const quiet =
        overBudget ||
        deferred ||
        (item.timeframe === DAILY_TIMEFRAME &&
          /нет свечей|пустой ответ|не найден|Instrument|нет данных|в паузе|50011/i.test(message));
      if (!quiet) await logEvent(env, "warning", `Нет данных ${item.symbol} (${item.timeframe}): ${message}`, item.botId);
      const nowPaused = allSourcesPaused();
      if (nowPaused && !pause) {
        pause = nowPaused;
        const trigger = pauseTrigger();
        await logEvent(
          env,
          "warning",
          `${pause}${trigger ? ` Причина паузы ${trigger.source}: ${trigger.detail}` : ""}`,
          null,
        );
      }
    }
  }
  if (budgetNote) await logEvent(env, "warning", budgetNote, null);
  if (deferredNote) await logEvent(env, "info", deferredNote, null);

  // Phase 2b — every open position must have its stop/target watched, even
  // when its coin left the bot's list (pruned, edited) or it was opened by
  // hand. Runs before the bots so capital protection gets budget first.
  await protectOpenPositions(env, plans, market, failed, tradingMode.effective, result);

  // Phase 2c — shadow trades on rejected signals (zero exchange requests: the
  // 1h candles above are already in memory). Never breaks the trading cycle.
  try {
    await syncShadowTrades(env, market);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await logEvent(env, "warning", `Теневые сделки не обновлены: ${message}`.slice(0, 400), null);
  }

  // Phase 3 — run each bot on the shared market data. A low request budget
  // must never skip the whole bot: exits were already decided from the fetched
  // 1h bars, and entry AI is fail-closed on its own when the budget is gone.
  for (const plan of plans) {
    try {
      await runBot(env, plan, enabled, result, tradingMode.effective, market, failed);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.errors.push(`Бот #${plan.bot.id}: ${message}`);
      await env.DB.prepare("UPDATE bots SET last_error = ?, last_run = CURRENT_TIMESTAMP WHERE id = ?")
        .bind(message.slice(0, 500), plan.bot.id)
        .run();
      await logEvent(env, "error", `Ошибка цикла: ${message}`, plan.bot.id);
    }
  }
  return result;
}

async function resolveBotPlan(env: Env, bot: BotRow): Promise<BotPlan> {
  const account = await env.DB.prepare("SELECT * FROM exchanges WHERE id = ?")
    .bind(bot.exchange_account_id)
    .first<ExchangeAccount>();
  if (!account) throw new Error("Биржевой аккаунт не найден");
  if (!account.is_active) throw new Error("Биржевой аккаунт отключён");

  let config: StrategyConfig;
  try {
    config = await resolveBotConfig(env, bot);
  } catch (error) {
    // A draft strategy is a deliberate stop, not a broken config: surface it.
    if (error instanceof Error && /черновик/.test(error.message)) throw error;
    config = mergeConfig(bot.config);
  }

  let requested = config.symbols.map((item) => toCanonicalSymbol(String(item)));
  if (bot.symbols) {
    try {
      const parsed = JSON.parse(bot.symbols);
      if (Array.isArray(parsed) && parsed.length) {
        requested = parsed.map((item) => toCanonicalSymbol(String(item)));
      }
    } catch {
      // keep config symbols
    }
  }
  const symbols = Array.from(new Set(requested));
  // One hour = one bar on the entry timeframe: a bot may re-signal a symbol
  // once per closed bar, never more.
  const windowMinutes = TIMEFRAME_MINUTES[ENTRY_TIMEFRAME];

  // valid/invalid are filled in by runCycle once the exchange pair list is known.
  return { bot, account, config, symbols, invalid: [], windowMinutes };
}

/**
 * One-line human explanation of what happened to a signal after the indicators
 * fired. Shown next to the status badge so a rejected signal never looks like
 * a mystery: the AI's verdict, the risk rule, the order error — or, for an
 * executed entry, the trade it became.
 */
function decisionText(
  status: string,
  rejection: string,
  tradeId: number | null,
  signal: TradeSignal,
  dryRun: boolean,
): string | null {
  switch (status) {
    case "executed":
      return `${dryRun ? "Демо-сделка" : "Сделка"} №${tradeId ?? "?"}: покупка по ${signal.entry}, стоп ${signal.stop_loss ?? "—"}, тейк ${signal.take_profit ?? "—"}`;
    case "approved":
      return "Одобрено риск-менеджером, ожидает исполнения";
    case "signal_only":
      return rejection || "Режим «только сигнал»: сделка не открывается";
    case "rejected":
    case "error":
      return rejection || "Отклонено";
    default:
      return rejection || null;
  }
}

/** Risk-filter refusals that are part of normal trading and must not ping Telegram. */
/** Short-lived per-account/symbol lock: the cross-bot duplicate guard must be
 * atomic even when two bots evaluate the same coin in concurrent cycles. */
async function acquireSymbolLock(
  env: Env,
  accountId: number,
  symbol: string,
  botId: number,
  signalId: number | null,
): Promise<boolean> {
  await env.DB.prepare("DELETE FROM symbol_locks WHERE expires_at < CURRENT_TIMESTAMP").run();
  const result = await env.DB.prepare(
    "INSERT OR IGNORE INTO symbol_locks (exchange_account_id, symbol, bot_id, signal_id, expires_at) VALUES (?, ?, ?, ?, datetime('now', '+10 minutes'))",
  )
    .bind(accountId, symbol, botId, signalId)
    .run();
  return Number((result as { meta?: { changes?: number } }).meta?.changes ?? 0) > 0;
}

async function releaseSymbolLock(env: Env, accountId: number, symbol: string, botId: number): Promise<void> {
  await env.DB.prepare("DELETE FROM symbol_locks WHERE exchange_account_id = ? AND symbol = ? AND bot_id = ?")
    .bind(accountId, symbol, botId)
    .run();
}

function isRoutineRiskRejection(reason: string): boolean {
  return (
    /ниже минимума/i.test(reason) ||
    /лимит открытых позиций/i.test(reason) ||
    /Слишком маленький размер/i.test(reason) ||
    /Недостаточно свободного баланса/i.test(reason) ||
    /Свободных слотов/i.test(reason) ||
    /низкий множитель риска/i.test(reason) ||
    /Дневной лимит убытка/i.test(reason) ||
    /Некорректный стоп-лосс/i.test(reason) ||
    /запрещает новые входы/i.test(reason) ||
    /ниже минимума .*комиссии/i.test(reason) ||
    /Портфельный лимит/i.test(reason) ||
    /Лимит на монету/i.test(reason) ||
    /Корреляционный лимит/i.test(reason) ||
    /Торговля выключена/i.test(reason)
  );
}

/**
 * The AI's own scorecard for one bot: how its approved trades ended and how
 * many of the setups it rejected went up anyway. One query per bot per cycle,
 * so the model calibrates on evidence instead of a fixed "be conservative".
 */
async function aiTrackRecord(env: Env, botId: number): Promise<AiTrackRecord> {
  const approved = await env.DB.prepare(
    "SELECT COUNT(*) AS n, SUM(CASE WHEN COALESCE(net_pnl, pnl, 0) >= 0 THEN 1 ELSE 0 END) AS wins " +
      "FROM trades WHERE side = 'sell' AND bot_id = ? AND signal_id IN (SELECT id FROM signals WHERE ai_action = 'buy')",
  )
    .bind(botId)
    .first<{ n: number; wins: number | null }>();
  // Rejected setups: did the price move up > 2 % within the next 24 bars? We
  // only know this for signals that have a follow-up trade on the same symbol
  // (a later buy above the rejected entry), so the sample is honest but small.
  const rejected = await env.DB.prepare(
    "SELECT COUNT(*) AS n, SUM(CASE WHEN EXISTS (SELECT 1 FROM trades b WHERE b.side = 'buy' AND b.bot_id = s.bot_id AND b.symbol = s.symbol AND b.created_at > s.created_at AND b.price > s.entry * 1.02) THEN 1 ELSE 0 END) AS missed " +
      "FROM signals s WHERE s.bot_id = ? AND s.status = 'rejected' AND s.ai_action = 'hold' AND s.entry IS NOT NULL",
  )
    .bind(botId)
    .first<{ n: number; missed: number | null }>();
  return {
    approved_closed: Number(approved?.n ?? 0),
    approved_wins: Number(approved?.wins ?? 0),
    rejected_checked: Number(rejected?.n ?? 0),
    rejected_missed: Number(rejected?.missed ?? 0),
  };
}

async function runBot(
  env: Env,
  plan: BotPlan,
  enabled: boolean,
  result: CycleResult,
  globalMode: "demo" | "live",
  market: Map<string, Candle[]>,
  failed: Map<string, string>,
): Promise<void> {
  const { bot, account, config, symbols, invalid, windowMinutes } = plan;
  const dryRun = config.execution.mode !== "live" || globalMode === "demo";
  let noData = 0;
  let dailyMissing = 0;
  // Why some coins were not traded this cycle; written to the bot card at the end.
  const notes: string[] = [];
  const btcSymbol = toCanonicalSymbol("BTC/USDT");

  // Per-bot context the AI needs to judge a setup, resolved once per cycle.
  const track = await aiTrackRecord(env, bot.id);
  // Cached news digest: one D1 read per bot per cycle, zero external requests;
  // null until the first feed refresh + summary has succeeded.
  const news = await getNewsDigest(env).catch(() => null);
  // Dynamic risk state: equity curve, losing streak and cached news risk are
  // resolved once per bot, then applied to every signal of this cycle.
  const riskContext: RiskContext | null = await buildRiskContext(
    env,
    account,
    config,
    dryRun,
    news?.risk ?? 0,
  ).catch(() => null);
  const { results: openRows } = await env.DB.prepare(
    "SELECT symbol, avg_price FROM positions WHERE bot_id = ? AND status = 'open' AND amount > 0",
  )
    .bind(bot.id)
    .all<{ symbol: string; avg_price: number }>();
  // Account-level guard: one coin = one position per exchange account, even
  // across different bots. ENA bought by three bots at once multiplied risk
  // and burned AI quota for the same setup.
  const { results: accountOpenRows } = await env.DB.prepare(
    "SELECT symbol FROM positions WHERE exchange_account_id = ? AND status = 'open' AND amount > 0",
  )
    .bind(account.id)
    .all<{ symbol: string }>();
  const accountOpenSymbols = new Set(accountOpenRows.map((row) => toCanonicalSymbol(row.symbol)));
  // A pending user-visible signal from an unavailable AI call expires with the
  // 15-minute entry window instead of staying «pending» forever.
  await env.DB.prepare(
    "UPDATE signals SET status = 'rejected', decision = 'ИИ недоступен — окно входа истекло, вход пропущен' " +
      "WHERE bot_id = ? AND status = 'pending_ai' AND created_at < datetime('now', '-15 minutes')",
  )
    .bind(bot.id)
    .run();
  const openPositions = openRows.map((p) => {
    const last = market.get(marketKey(account.exchange, p.symbol, ENTRY_TIMEFRAME));
    const price = last?.[last.length - 1]?.close;
    return {
      symbol: p.symbol,
      pnl_pct: price && p.avg_price > 0 ? Math.round(((price - p.avg_price) / p.avg_price) * 1000) / 10 : null,
    };
  });
  // The 4h direction for one symbol, read from the 1h bars already in memory.
  const trendFor = (symbol: string): TrendReading | null => {
    const h1 = market.get(marketKey(account.exchange, symbol, ENTRY_TIMEFRAME));
    if (!h1 || h1.length < 120) return null;
    return higherTrend(aggregateCandles(h1, TREND_TIMEFRAME));
  };

  // AdaptiveTrend context: BTC on the same venue. Read once per cycle; every
  // coin of this bot is judged against it (relative strength, regime, 4h).
  // Daily bars are used as CLOSED days only: the newest daily candle is today's
  // and is still forming, so it is dropped.
  const adaptive = isAdaptiveEngine(config);
  // Cooldown after a stop-loss: do not re-enter the same coin for N 4h bars.
  // One query per bot per cycle; stops are recorded in trades.reason.
  const cooldownBars = adaptive ? Number(config.indicators.adaptive.cooldownStopBars) || 0 : 0;
  const stopCooldownSymbols = new Set<string>();
  if (cooldownBars > 0) {
    // Account-wide: a stop on one bot must not let the other bot (or the
    // same bot after autoselect shuffles the list) buy the same falling coin
    // minutes later. Loss closures of any kind also arm the cooldown.
    const cooldownRows = await env.DB.prepare(
      "SELECT DISTINCT symbol FROM trades WHERE exchange_account_id = ? AND side = 'sell' AND closed_at >= datetime('now', ?) " +
        "AND (reason LIKE '%Стоп-лосс%' OR reason LIKE '%Трейлинг-стоп%' OR COALESCE(net_pnl, 0) < 0)",
    )
      .bind(account.id, `-${cooldownBars * 4} hours`)
      .all<{ symbol: string }>();
    for (const row of cooldownRows.results || []) stopCooldownSymbols.add(toCanonicalSymbol(row.symbol));
  }
  const btcCandles = adaptive ? market.get(marketKey(account.exchange, btcSymbol, ENTRY_TIMEFRAME)) : undefined;
  const btcTrend = btcCandles && btcCandles.length >= 120 ? higherTrend(aggregateCandles(btcCandles, TREND_TIMEFRAME)) : null;
  const closedDaily = (symbol: string): number[] | null => {
    const daily = market.get(marketKey(account.exchange, symbol, DAILY_TIMEFRAME));
    if (!daily || daily.length < 2) return null;
    const dayStart = Math.floor(Date.now() / timeframeMs(DAILY_TIMEFRAME)) * timeframeMs(DAILY_TIMEFRAME);
    const closed = daily.filter((c) => c.ts < dayStart);
    return closed.length ? closed.map((c) => c.close) : null;
  };
  const btcDailyCloses = adaptive ? closedDaily(btcSymbol) : null;
  if (adaptive && !btcTrend) {
    notes.push("Нет данных BTC — 4h-направление рынка не проверяется");
  }
  if (adaptive && !btcDailyCloses) {
    notes.push("Нет дневных данных BTC — входы с дневными фильтрами отложены до обновления свечей");
  }
  // Profile bot (B): one bot, per-coin style templates from the daily review.
  // Style bot (C): one template from the strategy row for every coin.
  const coinProfiles = config.kind === "profile" ? await loadCoinProfiles(env) : new Map<string, CoinProfileRow>();
  const fixedStyle = config.kind === "style" ? normalizeCoinStyle(config.style) : null;
  const fixedStyleConfig = fixedStyle ? applyStyle(config, fixedStyle) : null;

  for (const symbol of symbols) {
    result.scanned += 1;
    let lockHeld = false;
    try {
      const key = marketKey(account.exchange, symbol, ENTRY_TIMEFRAME);
      const candles = market.get(key);
      if (!candles) {
        noData += 1;
        continue;
      }
      if (candles.length < 60) continue;
      const price = candles[candles.length - 1].close;
      const profile = config.kind === "profile" ? coinProfiles.get(symbol) : undefined;
      const profileStyle = normalizeCoinStyle(profile?.style);

      // updated_at is the moment the position (or its levels) last changed; the
      // exit scan starts there so a level edit never triggers on older bars.
      const position = await env.DB.prepare(
        "SELECT id, bot_id, amount, avg_price, stop_loss, take_profit, trailing_stop, partial_exit_done, highest_price, lowest_price, updated_at, opened_at, profile_style, break_level, break_below, break_alerted, exit_config, entry_fee_pct FROM positions WHERE exchange_account_id = ? AND symbol = ? AND bot_id = ? AND status = 'open' AND amount > 0",
      )
        .bind(account.id, symbol, bot.id)
        .first<ManagedPosition>();

      if (position) {
        // Track the lowest price since entry for MFE/MAE diagnostics. The
        // highest price is already persisted by the exit logic; the low is
        // independent of exits and cheap to update only on a new low.
        const newLowest = position.lowest_price != null ? Math.min(position.lowest_price, price) : price;
        if (position.lowest_price == null || newLowest < position.lowest_price) {
          await env.DB.prepare("UPDATE positions SET lowest_price = ? WHERE id = ?")
            .bind(newLowest, position.id)
            .run();
          position.lowest_price = newLowest;
        }
        // Exit config follows the strategy the position was opened with; a
        // strategy switch or daily reclassification must not change the trail
        // of an already open trade.
        const positionStyle = normalizeCoinStyle(position.profile_style) ?? fixedStyle ?? profileStyle;
        const exitConfig =
          parseExitConfigSnapshot(position.exit_config) ??
          (positionStyle ? applyStyle(config, positionStyle) : config);
        // Only recently closed bars (and the forming one) may trigger an exit:
        // stale bars after a downtime must not sell at an old price.
        const since = position.updated_at ? Date.parse(position.updated_at.replace(" ", "T") + "Z") : NaN;
        const window = freshExitWindow(candles, Number.isFinite(since) ? since - 60_000 : null, timeframeMs(ENTRY_TIMEFRAME));
        if (adaptive) {
          // Exit check on every 1h close, ratchet on every completed 4h bar —
          // the paper's rule. The new level is persisted so the next cycle
          // starts from it (and the chart shows it).
          if (await manageBreakout(env, bot, account, { ...position, symbol }, exitConfig, candles, window, dryRun)) {
            result.trades += 1;
            continue;
          }
          // Peak HIGH since entry is part of the state before the strategy
          // runs, so a partial exit trails from the true high of the move.
          const newHighest = peakHighSinceEntry(position.highest_price, window, price, position.opened_at);
          const step = manageAdaptive(completedH4(candles, true), window, exitConfig, { ...position, highest_price: newHighest }, { lastBarForming: true, levelChangedAt: position.updated_at, tickPrice: price });

          if (step.partial) {
            // Partial exit: sell 80%, move stop to breakeven, trail the rest from peak.
            try {
              await executeSell(
                env,
                bot,
                account,
                { id: position.id, symbol, amount: position.amount, avg_price: position.avg_price, opened_at: position.opened_at },
                step.exit.reason,
                dryRun,
                step.exit.price,
                undefined,
                step.partial.ratio,
                { exitKind: step.exit.kind, takeProfitOrder: exitConfig.execution.takeProfitOrder },
              );
              result.trades += 1;
              await env.DB.prepare(
                "UPDATE positions SET partial_exit_done = 1, stop_loss = ?, trailing_stop = ?, highest_price = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
              )
                .bind(step.partial.newStop, step.partial.newTrailing, newHighest, position.id)
                .run();
              await logEvent(
                env,
                "info",
                `Частичный выход ${Math.round(step.partial.ratio * 100)}% ${symbol} @ ${step.exit.price}, стоп перенесён на безубыток ${step.partial.newStop}`,
                bot.id,
              );
            } catch (error) {
              await logEvent(
                env,
                "error",
                `Не удалось выполнить частичный выход ${symbol}: ${error instanceof Error ? error.message : error}`,
                bot.id,
              );
            }
            continue;
          }

          if (step.changed && step.trailing_stop !== null) {
            await env.DB.prepare("UPDATE positions SET trailing_stop = ?, highest_price = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
              .bind(step.trailing_stop, newHighest, position.id)
              .run();
          } else if (newHighest !== position.highest_price) {
            // Highest price only: keep updated_at as "when the stop last moved"
            // so the next scan knows which bar the fresh level started in.
            await env.DB.prepare("UPDATE positions SET highest_price = ? WHERE id = ?")
              .bind(newHighest, position.id)
              .run();
          }

          if (step.exit.exit) {
            try {
              await executeSell(
                env,
                bot,
                account,
                { id: position.id, symbol, amount: position.amount, avg_price: position.avg_price, opened_at: position.opened_at },
                step.exit.reason,
                dryRun,
                step.exit.price,
                undefined,
                undefined,
                { exitKind: step.exit.kind, takeProfitOrder: exitConfig.execution.takeProfitOrder },
              );
              result.trades += 1;
            } catch (error) {
              await logEvent(
                env,
                "error",
                `Не удалось продать ${symbol}: ${error instanceof Error ? error.message : error}`,
                bot.id,
              );
            }
          }
          continue;
        }
        // Exits (SL/TP) stay active even when new entries are disabled:
        // protecting capital comes first. Classic doubleExit is handled here:
        // first target = partial fill + breakeven/ATR trailing on the runner.
        const handled = await runClassicPosition(env, bot, account, { ...position, symbol }, exitConfig, candles, window, dryRun);
        if (handled.traded) result.trades += 1;
        if (handled.error) {
          await logEvent(env, "error", `Не удалось продать ${symbol}: ${handled.error}`, bot.id);
        }
        continue;
      }

      // Account-level duplicate guard: another bot on this account already
      // holds the coin — the setup is the same risk, skip it before AI/orders.
      if (accountOpenSymbols.has(symbol)) continue;
      // Cooldown after a stop-loss on this symbol (optional, see config).
      if (stopCooldownSymbols.has(symbol)) continue;
      // A coin whose profile says "avoid" is not entered: the money waits for a
      // coin that is not falling. An open position above was still managed.
      if (config.kind === "profile" && profileStyle === "avoid") continue;
      const entryConfig = fixedStyleConfig ?? (profileStyle ? applyStyle(config, profileStyle) : config);
      const entryStyle: CoinStyle | null = fixedStyle ?? profileStyle;
      const coinDailyCloses = adaptive ? closedDaily(symbol) : null;
      if (adaptive && !coinDailyCloses) dailyMissing += 1;
      const evaluation = adaptive
        ? evaluateAdaptiveEntry(symbol, candles, entryConfig, trendFor(symbol), {
            btcTrend,
            dailyCloses: coinDailyCloses,
            btcDailyCloses,
            lastBarForming: true,
            now: Date.now(),
          })
        : await evaluateEntry(symbol, candles, entryConfig, trendFor(symbol), env);
      if (!evaluation.signal) continue;
      // Chase guard ("цена ушла"): the close is far above the local base —
      // the setup already ran away. Skip before the AI call to save budget;
      // when the price returns to the base the entry is allowed again.
      if (isChasingEntry(candles, entryConfig.entry.maxChasePct)) {
        // One chase row per symbol per signal window: the engine runs every
        // minute, and the raw insert used to log the same refusal every tick
        // (18 rows for 3 real episodes). The latest row is enough for the log.
        const recentChase = await env.DB.prepare(
          "SELECT id FROM signals WHERE bot_id = ? AND symbol = ? AND side = 'buy' AND status = 'rejected' AND reason LIKE 'Пропущен: цена ушла%' AND created_at >= datetime('now', ?) LIMIT 1",
        )
          .bind(bot.id, symbol, `-${windowMinutes} minutes`)
          .first<{ id: number }>();
        if (!recentChase) {
          const stretch = chaseStretch(candles);
          await env.DB.prepare(
            "INSERT INTO signals (bot_id, strategy_id, symbol, side, entry, stop_loss, take_profit, confidence, reason, status) VALUES (?, ?, ?, 'buy', ?, ?, ?, ?, ?, 'rejected')",
          )
            .bind(
              bot.id,
              bot.strategy_id,
              symbol,
              evaluation.signal.entry,
              evaluation.signal.stop_loss,
              evaluation.signal.take_profit,
              evaluation.signal.confidence,
              `Пропущен: цена ушла от базы +${stretch.toFixed(1)}% (погоня за движением), жду возврата к уровню`.slice(0, 1000),
            )
            .run();
        }
        continue;
      }
      const sizeFactor = adaptive ? Number(evaluation.signal.size_factor ?? 1) : 1;
      // Snapshot of the setup's indicators at decision time: makes the
      // post-trade breakdown (EMA state, momentum, RS, ATR, confidence parts)
      // possible without recomputing candles later.
      const featuresJson = JSON.stringify(evaluation.features ?? {}).slice(0, 4000);

      const pending = await env.DB.prepare(
        "SELECT id FROM signals WHERE bot_id = ? AND symbol = ? AND side = 'buy' AND created_at >= datetime('now', ?) " +
          "AND (status = 'pending_ai' OR (status = 'rejected' AND (reason LIKE 'ИИ недоступен%' OR reason LIKE 'ИИ пропущен%'))) " +
          "ORDER BY id DESC LIMIT 1",
      )
        .bind(bot.id, symbol, `-${windowMinutes} minutes`)
        .first<{ id: number }>();
      const recent = await env.DB.prepare(
        "SELECT id FROM signals WHERE bot_id = ? AND symbol = ? AND side = 'buy' AND created_at >= datetime('now', ?) " +
          "AND status != 'pending_ai' " +
          "AND NOT (status = 'rejected' AND (reason LIKE 'Пропущен: цена ушла%' OR reason LIKE 'ИИ недоступен%' OR reason LIKE 'ИИ пропущен%')) LIMIT 1",
      )
        .bind(bot.id, symbol, `-${windowMinutes} minutes`)
        .first<{ id: number }>();
      if (recent) continue;

      // Claim the coin before spending an AI request: if another bot already
      // holds it (open position or a concurrent entry), skip the setup.
      if (!(await acquireSymbolLock(env, account.id, symbol, bot.id, pending?.id ?? null))) continue;
      lockHeld = true;

      let signal = evaluation.signal;
      let verdict: { action: string; confidence: number; reason: string } | undefined;
      let status = "approved";
      let rejection = "";
      let lessonId: number | null = null;

      // AI is always on: every setup gets a verdict from the model. Approved
      // lessons are part of the AI filter's rulebook for this bot; their ids
      // travel with the rejection so the lesson impact is measurable.
      const lessonRows = await activeLessons(env, { strategyId: bot.strategy_id ?? null, botId: bot.id });
      const lessons = lessonRows.map((lesson) => lesson.text);
      // A Groq call is an external request too; with the free plan's 50-request
      // budget nearly spent, skip the verdict rather than fail the whole cycle.
      const ai: AiVerdict =
        subrequestBudgetLeft() < 2
          ? { action: "hold", confidence: 0, reason: "ИИ пропущен: исчерпан лимит внешних запросов на этот цикл", available: false }
          : await aiConfirmSignal(env, signal, entryConfig, lessons, {
              market: buildMarketContext(candles, signal.features),
              track,
              higher_trend: trendFor(symbol)?.trend ?? null,
              open_positions: openPositions.filter((p) => p.symbol !== symbol),
              news,
            });
      verdict = { action: ai.action, confidence: ai.confidence, reason: ai.reason };
      // ai.confirm off = «ИИ + сигналы»: the verdict is recorded and blended
      // into the score, but it never blocks the trade on its own.
      const blocking = config.ai.confirm !== false;
      if (!ai.available) {
        // Fail closed: a rate-limited / skipped AI call is not a green light.
        // The setup is kept as pending_ai and retried every minute while the
        // 15-minute entry window is open, instead of burning the whole window.
        if (blocking) {
          const pendingReason = `ИИ недоступен — повтор в окне 15 мин: ${ai.reason}`.slice(0, 1000);
          if (pending?.id) {
            await env.DB.prepare(
              "UPDATE signals SET strategy_id = ?, entry = ?, stop_loss = ?, take_profit = ?, confidence = ?, reason = ?, features = ?, " +
                "ai_action = 'hold', ai_confidence = 0, ai_reason = ?, decision = ?, status = 'pending_ai' WHERE id = ?",
            )
              .bind(
                bot.strategy_id,
                signal.entry,
                signal.stop_loss,
                signal.take_profit,
                signal.confidence,
                signal.reason.slice(0, 1000),
                featuresJson,
                ai.reason.slice(0, 500),
                pendingReason,
                pending.id,
              )
              .run();
          } else {
            await env.DB.prepare(
              "INSERT INTO signals (bot_id, strategy_id, symbol, side, entry, stop_loss, take_profit, confidence, reason, features, status, ai_action, ai_confidence, ai_reason, decision) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_ai', 'hold', 0, ?, ?)",
            )
              .bind(
                bot.id,
                bot.strategy_id,
                symbol,
                signal.side,
                signal.entry,
                signal.stop_loss,
                signal.take_profit,
                signal.confidence,
                signal.reason.slice(0, 1000),
                featuresJson,
                ai.reason.slice(0, 500),
                pendingReason,
              )
              .run();
            await logEvent(env, "warning", `ИИ недоступен для ${symbol} — сигнал отложен до повтора в окне 15 мин: ${ai.reason}`.slice(0, 500), bot.id);
          }
          continue;
        }
        status = "approved";
      } else if (blocking && ai.action === "hold" && ai.confidence >= config.ai.minConfidence) {
        // The model found a named red flag it is confident about. A hold with
        // low confidence is a shrug, not a veto: the setup goes through.
        status = "rejected";
        const lessonTag = ai.lesson_index ? ` [урок №${ai.lesson_index}]` : "";
        if (ai.lesson_index && lessons.length && ai.lesson_index >= 1 && ai.lesson_index <= lessonRows.length) {
          lessonId = lessonRows[ai.lesson_index - 1].id;
        }
        const flagTag = ai.flags?.length ? ` [${ai.flags.join(", ")}]` : "";
        rejection = `ИИ: hold (${(ai.confidence * 100).toFixed(0)}%)${flagTag}${lessonTag} — ${ai.reason}`;
      } else if (blocking && ai.action === "sell") {
        status = "rejected";
        rejection = `ИИ: sell (${(ai.confidence * 100).toFixed(0)}%) — ${ai.reason}`;
      } else if (ai.action === "buy") {
        // Both agree: the honest score is the mean of the two, never inflated.
        signal = {
          ...signal,
          confidence: Math.min(0.85, Math.round(((signal.confidence + ai.confidence) / 2) * 100) / 100),
        };
      }

      // Record the signal BEFORE the order so the trade can point back at it
      // (trades.signal_id). A pending_ai row from an earlier failed attempt is
      // reused, so retries never spam duplicate signal rows.
      let rowId: number | null = null;
      if (pending?.id) {
        await env.DB.prepare(
          "UPDATE signals SET strategy_id = ?, entry = ?, stop_loss = ?, take_profit = ?, confidence = ?, reason = ?, features = ?, " +
            "status = 'approved', ai_action = ?, ai_confidence = ?, ai_reason = ?, trade_id = NULL WHERE id = ?",
        )
          .bind(
            bot.strategy_id,
            signal.entry,
            signal.stop_loss,
            signal.take_profit,
            signal.confidence,
            signal.reason.slice(0, 1000),
            featuresJson,
            verdict?.action ?? null,
            verdict ? Math.round(verdict.confidence * 100) / 100 : null,
            verdict?.reason?.slice(0, 500) ?? null,
            pending.id,
          )
          .run();
        rowId = pending.id;
      } else {
        const signalId = await env.DB.prepare(
          "INSERT INTO signals (bot_id, strategy_id, symbol, side, entry, stop_loss, take_profit, confidence, reason, features, status, ai_action, ai_confidence, ai_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?) RETURNING id",
        )
          .bind(
            bot.id,
            bot.strategy_id,
            symbol,
            signal.side,
            signal.entry,
            signal.stop_loss,
            signal.take_profit,
            signal.confidence,
            signal.reason.slice(0, 1000),
            featuresJson,
            verdict?.action ?? null,
            verdict ? Math.round(verdict.confidence * 100) / 100 : null,
            verdict?.reason?.slice(0, 500) ?? null,
          )
          .first<{ id: number }>();
        rowId = signalId?.id ?? null;
      }

      let tradeId: number | null = null;
      if (status === "approved" && enabled) {
          const risk = await evaluateRisk(env, account, entryConfig, signal, dryRun, bot.id, sizeFactor, news?.risk ?? 0, riskContext, market);
        if (!risk.approved) {
          status = "rejected";
          rejection = risk.reason;
          // Everyday filter rules (confidence threshold, position cap, tiny
          // size) are recorded on the signal, not sent to Telegram as an
          // "error". Only real operational failures deserve a notification.
          if (!isRoutineRiskRejection(risk.reason)) {
            await notify(
              env,
              "errors",
              tradeErrorMessage({ botName: bot.name, symbol, stage: "signal", message: risk.reason }),
              bot.id,
            );
          }
        } else if (config.execution.mode === "signal") {
          status = "signal_only";
        } else {
          try {
            const buy = await executeBuy(env, bot, account, entryConfig, signal, risk.quoteAmount, dryRun, rowId, entryBreakout(candles, candles[candles.length - 1]?.ts ?? Date.now(), signal.entry, breakoutExitConfig(entryConfig)), entryStyle);
            if (buy.skipped) {
              status = "rejected";
              rejection = buy.reason || "Лимитная заявка (maker) не исполнилась";
            } else {
              result.trades += 1;
              tradeId = buy.tradeId;
              status = "executed";
              accountOpenSymbols.add(toCanonicalSymbol(symbol));
              // One card per executed entry: levels, size, confidence and the AI's verdict.
              await notify(
                env,
                "approved",
                approvedMessage({
                  botName: bot.name,
                  symbol,
                  entry: buy.price,
                  stopLoss: signal.stop_loss,
                  takeProfit: signal.take_profit,
                  trailingStop: signal.trailing_stop ?? null,
                  amount: buy.amount,
                  cost: buy.amount * buy.price,
                  confidence: signal.confidence,
                  aiConfidence: verdict?.action === "buy" ? verdict.confidence : null,
                  reason: signal.reason,
                  dryRun,
                  tradeId,
                  addedToPosition: buy.addedToPosition,
                }),
                bot.id,
              );
            }
          } catch (error) {
            status = "error";
            rejection = `Ошибка ордера: ${error instanceof Error ? error.message : error}`;
            await notify(
              env,
              "errors",
              tradeErrorMessage({ botName: bot.name, symbol, stage: "buy", message: rejection }),
              bot.id,
            );
          }
        }
      } else if (status === "approved" && !enabled) {
        status = "signal_only";
        rejection = "Торговля выключена";
      }

      if (rowId) {
        await env.DB.prepare(
          "UPDATE signals SET status = ?, decision = ?, trade_id = ?, confidence = ?, lesson_id = COALESCE(?, lesson_id) WHERE id = ?",
        )
          .bind(status, decisionText(status, rejection, tradeId, signal, dryRun), tradeId, signal.confidence, lessonId, rowId)
          .run();
      } else {
        // RETURNING is not available on this D1 build: fall back to a plain insert.
        await env.DB.prepare(
          "INSERT INTO signals (bot_id, strategy_id, symbol, side, entry, stop_loss, take_profit, confidence, reason, status, ai_action, ai_confidence, ai_reason, decision, trade_id, lesson_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
          .bind(
            bot.id,
            bot.strategy_id,
            symbol,
            signal.side,
            signal.entry,
            signal.stop_loss,
            signal.take_profit,
            signal.confidence,
            signal.reason.slice(0, 1000),
            status,
            verdict?.action ?? null,
            verdict ? Math.round(verdict.confidence * 100) / 100 : null,
            verdict?.reason?.slice(0, 500) ?? null,
            decisionText(status, rejection, tradeId, signal, dryRun),
            tradeId,
            lessonId,
          )
          .run();
      }

      result.signals += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.errors.push(`Бот #${bot.id} / ${symbol}: ${message}`);
      await logEvent(env, "warning", `Пропуск ${symbol}: ${message}`, bot.id);
    } finally {
      if (lockHeld) {
        await releaseSymbolLock(env, account.id, symbol, bot.id).catch(() => undefined);
      }
    }
  }

  // Explain on the bot card why some coins were not traded this cycle.
  // Pairs the exchange does not list are pruned from the bot above, so they
  // are reported as a one-off note, not as a standing error.
  if (noData > 0) {
    const reasons = new Set<string>();
    for (const symbol of symbols) {
      const reason = failed.get(marketKey(account.exchange, symbol, ENTRY_TIMEFRAME));
      if (reason) reasons.add(reason.slice(0, 400));
    }
    notes.push(`Нет данных по ${noData} монет(ам)${reasons.size ? `: ${[...reasons].join("; ")}` : ""}`);
  }
  if (dailyMissing > 0) {
    notes.push(`Нет дневных свечей по ${dailyMissing} монет(ам) — входы отложены до обновления`);
  }
  await env.DB.prepare(
    "UPDATE bots SET last_run = CURRENT_TIMESTAMP, last_error = ? WHERE id = ?",
  )
    .bind(notes.length ? notes.join(" · ").slice(0, 1500) : null, bot.id)
    .run();
}

/**
 * Phase 2b — stop-loss / take-profit for EVERY open position.
 *
 * runBot only watches the coins in its own list, so a position whose coin was
 * pruned from the bot (ZEC after the Bybit spot cleanup), whose bot is stopped,
 * or that was opened by hand would sit without protection. Here we take every
 * open position no running bot covers and run the same decideExit on it,
 * reusing candles the bots already fetched when the symbol is among them.
 */
async function protectOpenPositions(
  env: Env,
  plans: BotPlan[],
  market: Map<string, Candle[]>,
  failed: Map<string, string>,
  globalMode: "demo" | "live",
  result: CycleResult,
): Promise<void> {
  const { results: positions } = await env.DB.prepare(
    `SELECT id, symbol, amount, avg_price, stop_loss, take_profit, trailing_stop, partial_exit_done, highest_price, lowest_price, updated_at, opened_at, bot_id, exchange_account_id, profile_style, break_level, break_below, break_alerted, exit_config, entry_fee_pct
     FROM positions WHERE status = 'open' AND amount > 0`,
  ).all<OpenPositionRow>();
  if (!positions.length) return;

  const covered = new Set<string>();
  const accounts = new Map<number, ExchangeAccount>();
  for (const plan of plans) {
    accounts.set(plan.account.id, plan.account);
    for (const symbol of plan.symbols) {
      // Cover only the position this bot actually owns: another bot scanning
      // the same symbol must not hide the owner's position from protection.
      covered.add(`${plan.bot.id}|${plan.account.id}|${symbol}`);
    }
  }
  const orphans = positions.filter(
    (p) => !covered.has(`${p.bot_id ?? 0}|${p.exchange_account_id}|${p.symbol}`),
  );
  if (!orphans.length) return;

  // Accounts of positions whose bots are all stopped are not in any plan.
  for (const id of new Set(orphans.map((p) => p.exchange_account_id))) {
    if (accounts.has(id)) continue;
    const account = await env.DB.prepare("SELECT * FROM exchanges WHERE id = ?")
      .bind(id)
      .first<ExchangeAccount>();
    if (account) accounts.set(id, account);
  }

  // Execution mode of the owning bot (even a stopped one) decides dry vs live.
  const botConfigs = new Map<number, StrategyConfig>();
  const botNames = new Map<number, string>();
  for (const id of new Set(orphans.map((p) => p.bot_id).filter((v): v is number => Boolean(v)))) {
    const bot = await env.DB.prepare("SELECT id, name, strategy_id, config FROM bots WHERE id = ?")
      .bind(id)
      .first<BotRow>();
    if (!bot) continue;
    botNames.set(id, bot.name);
    try {
      botConfigs.set(id, await resolveBotConfig(env, bot));
    } catch {
      botConfigs.set(id, mergeConfig(bot.config));
    }
  }

  const protectOnly = protectOnlyConfig();
  for (const position of orphans) {
    const account = accounts.get(position.exchange_account_id);
    if (!account) continue;
    const symbol = toCanonicalSymbol(position.symbol);

    // Prefer a timeframe the bots already loaded for this symbol; else 5m,
    // which keeps the gap-fill price close to the real touch of the level.
    // An AdaptiveTrend position is managed on 1h (its trailing stop ratchets
    // on completed 4h bars), so it always asks for 1h.
    const ownerConfig = position.bot_id ? botConfigs.get(position.bot_id) : undefined;
    const snapshotExitConfig = parseExitConfigSnapshot(position.exit_config);
    const ownerConfigResolved = ownerConfig ?? snapshotExitConfig ?? undefined;
    const ownerAdaptive = ownerConfigResolved ? isAdaptiveEngine(ownerConfigResolved) : false;
    const ownerStyle =
      normalizeCoinStyle(position.profile_style) ??
      (ownerConfig?.kind === "style" ? normalizeCoinStyle(ownerConfig.style) : null);
    const ownerExitConfig =
      snapshotExitConfig ?? (ownerConfig && ownerStyle ? applyStyle(ownerConfig, ownerStyle) : ownerConfig);
    let timeframe = ownerAdaptive ? ENTRY_TIMEFRAME : "5m";
    let candles: Candle[] | undefined;
    if (!ownerAdaptive) {
      for (const [key, data] of market) {
        const [exchange, sym, tf] = key.split("|");
        if (exchange === account.exchange && sym === symbol) {
          timeframe = tf;
          candles = data;
          break;
        }
      }
    } else {
      candles = market.get(marketKey(account.exchange, symbol, ENTRY_TIMEFRAME));
    }
    const key = marketKey(account.exchange, symbol, timeframe);
    if (!candles) {
      if (failed.has(key)) continue;
      const paused = allSourcesPaused();
      if (paused) {
        failed.set(key, paused);
        continue;
      }
      if (subrequestBudgetLeft() < 1) {
        failed.set(key, "исчерпан лимит внешних запросов Cloudflare на этот цикл");
        continue;
      }
      try {
        candles = await fetchCandles(env, account.exchange, symbol, timeframe, 250);
        market.set(key, candles);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failed.set(key, message);
        await logEvent(env, "warning", `Нет данных ${symbol} (${timeframe}) для контроля стопа: ${message}`, position.bot_id);
        continue;
      }
    }
    if (candles.length < 2) continue;

    const since = position.updated_at ? Date.parse(position.updated_at.replace(" ", "T") + "Z") : NaN;
    const window = freshExitWindow(candles, Number.isFinite(since) ? since - 60_000 : null, timeframeMs(timeframe));
    if (ownerAdaptive && ownerConfigResolved && ownerExitConfig) {
      const dryRun = globalMode === "demo" || ownerConfigResolved.execution.mode !== "live";
      if (await manageBreakout(env, { id: position.bot_id ?? 0, name: botNames.get(position.bot_id!) || `Бот #${position.bot_id}` }, account, position, ownerExitConfig, candles, window, dryRun)) {
        result.trades += 1;
        continue;
      }
      const price = candles[candles.length - 1]?.close ?? position.avg_price;
      const orphanLowest = position.lowest_price != null ? Math.min(position.lowest_price, price) : price;
      if (position.lowest_price == null || orphanLowest < position.lowest_price) {
        await env.DB.prepare("UPDATE positions SET lowest_price = ? WHERE id = ?")
          .bind(orphanLowest, position.id)
          .run();
        position.lowest_price = orphanLowest;
      }
      // Peak HIGH since entry before the strategy runs (see runBot).
      const newHighest = peakHighSinceEntry(position.highest_price, window, price, position.opened_at);
      const step = manageAdaptive(completedH4(candles, true), window, ownerExitConfig, { ...position, highest_price: newHighest }, { lastBarForming: true, levelChangedAt: position.updated_at, tickPrice: price });

      if (step.partial) {
        try {
          await executeSell(
            env,
            { id: position.bot_id ?? 0, name: botNames.get(position.bot_id!) || `Бот #${position.bot_id}` },
            account,
            { id: position.id, symbol, amount: position.amount, avg_price: position.avg_price, opened_at: position.opened_at },
            step.exit.reason,
            dryRun,
            step.exit.price,
            position.bot_id ?? null,
            step.partial.ratio,
            { exitKind: step.exit.kind, takeProfitOrder: ownerExitConfig.execution.takeProfitOrder },
          );
          result.trades += 1;
          await env.DB.prepare(
            "UPDATE positions SET partial_exit_done = 1, stop_loss = ?, trailing_stop = ?, highest_price = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
          )
            .bind(step.partial.newStop, step.partial.newTrailing, newHighest, position.id)
            .run();
          await logEvent(
            env,
            "info",
            `Частичный выход ${Math.round(step.partial.ratio * 100)}% ${symbol} @ ${step.exit.price}, стоп перенесён на безубыток ${step.partial.newStop}`,
            position.bot_id,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          result.errors.push(`Позиция #${position.id} ${symbol}: ${message}`);
          await logEvent(env, "error", `Не удалось выполнить частичный выход ${symbol}: ${message}`, position.bot_id);
        }
        continue;
      }

      if (step.changed && step.trailing_stop !== null) {
        await env.DB.prepare("UPDATE positions SET trailing_stop = ?, highest_price = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .bind(step.trailing_stop, newHighest, position.id)
          .run();
      } else if (newHighest !== position.highest_price) {
        // Highest price only: keep updated_at as "when the stop last moved".
        await env.DB.prepare("UPDATE positions SET highest_price = ? WHERE id = ?")
          .bind(newHighest, position.id)
          .run();
      }

      if (!step.exit.exit) continue;
      const bot: BotRef = { id: position.bot_id ?? 0, name: botNames.get(position.bot_id!) || `Бот #${position.bot_id}` };
      try {
        await executeSell(
          env,
          bot,
          account,
          { id: position.id, symbol, amount: position.amount, avg_price: position.avg_price, opened_at: position.opened_at },
          step.exit.reason,
          dryRun,
          step.exit.price,
          position.bot_id ?? null,
          undefined,
          { exitKind: step.exit.kind, takeProfitOrder: ownerExitConfig.execution.takeProfitOrder },
        );
        result.trades += 1;
        await logEvent(
          env,
          "info",
          `Защитный выход по ${symbol}: ${step.exit.reason} — позиция #${position.id} не входила в список ни одного запущенного бота`,
          position.bot_id,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push(`Позиция #${position.id} ${symbol}: ${message}`);
        await logEvent(env, "error", `Не удалось продать ${symbol} по защитному выходу: ${message}`, position.bot_id);
      }
      continue;
    }
    const botConfig = position.bot_id ? botConfigs.get(position.bot_id) : undefined;
    const dryRun = globalMode === "demo" || (botConfig ? botConfig.execution.mode !== "live" : false);
    const classicExitConfig = snapshotExitConfig ?? protectOnly;
    const bot: BotRef = {
      id: position.bot_id ?? 0,
      name: position.bot_id ? botNames.get(position.bot_id) || `Бот #${position.bot_id}` : "Вручную",
    };
    // Orphans are managed with the exit config captured at entry; legacy rows
    // without a snapshot fall back to SL/TP only (protectOnlyConfig), never
    // the strategy's partial-exit rule.
    const handled = await runClassicPosition(env, bot, account, position, classicExitConfig, candles, window, dryRun);
    if (handled.traded) {
      result.trades += 1;
      if (!handled.partial) {
        await logEvent(
          env,
          "info",
          `Защитный выход по ${symbol}: ${handled.exit?.reason ?? ""} — позиция #${position.id} не входила в список ни одного запущенного бота`,
          position.bot_id,
        );
      }
    }
    if (handled.error) {
      result.errors.push(`Позиция #${position.id} ${symbol}: ${handled.error}`);
      await logEvent(env, "error", `Не удалось продать ${symbol} по защитному выходу: ${handled.error}`, position.bot_id);
    }
  }
}

/**
 * Remove pairs the data venue (OKX) does not list from the bot's own symbol list.
 * Runs only when the bot stores its symbols explicitly (bot.symbols); a bot
 * that inherits symbols from its strategy is left alone. Logs once.
 */
async function pruneBotSymbols(env: Env, botId: number, raw: string, invalid: string[]): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!Array.isArray(parsed) || !parsed.length) return;
  const drop = new Set(invalid);
  const kept = parsed.map((item) => toCanonicalSymbol(String(item))).filter((s) => !drop.has(s));
  if (kept.length === parsed.length) return;
  await env.DB.prepare("UPDATE bots SET symbols = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
    .bind(JSON.stringify(kept), botId)
    .run();
  await logEvent(
    env,
    "info",
    `Удалены пары, которых нет на OKX: ${invalid.join(", ")}. Осталось ${kept.length}.`,
    botId,
  );
}
