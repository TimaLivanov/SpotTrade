import { isAdaptiveEngine } from "./profiles";
import { logEvent } from "./db";
import { fetchPrice, limitBuyBybit, limitSellBybit, marketBuyQuote, marketSellBase, subrequestBudgetLeft } from "./exchanges";
import { protectiveLevels } from "./exits";
import { notify, sellMessage } from "./notify";
import { FEE_PCT_PER_SIDE, SLIPPAGE_PCT_PER_SIDE } from "./costs";
import { recordExecution } from "./executionStats";
import type { Env, ExchangeAccount, StrategyConfig, TradeSignal } from "./types";

interface BotRef {
  id: number;
  name: string;
}

/** Re-exported for callers that imported the old names from this module. */
export const DRY_RUN_FEE_PCT = FEE_PCT_PER_SIDE;
export const DRY_RUN_SLIPPAGE_PCT = SLIPPAGE_PCT_PER_SIDE;
// Demo simulation no longer drops 35 % of valid entries by a synthetic hash:
// the real maker fill rate is modelled in the backtest (MAKER_FILL_PCT), while
// demo statistics need every approved entry to be measurable.
export const DRY_RUN_MAKER_FILL_PCT = 100;

function dryMakerFills(symbol: string, minuteBucket: number): boolean {
  let hash = 2166136261;
  const text = `${symbol}:${minuteBucket}`;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 100 < DRY_RUN_MAKER_FILL_PCT;
}

/**
 * Find the buy that opened the position being sold.
 * Primary source: positions.entry_trade_id. Fallback (legacy rows): the latest
 * buy on the same account+symbol that is not yet claimed by another sell.
 */
export async function resolveEntryTrade(
  env: Env,
  accountId: number,
  symbol: string,
  positionId?: number,
  botId?: number | null,
): Promise<{ id: number; fee: number; price: number; amount: number; cost: number; created_at: string } | null> {
  if (positionId) {
    const linked = await env.DB.prepare(
      `SELECT t.id, t.fee, t.price, t.amount, t.cost, t.created_at
       FROM positions p JOIN trades t ON t.id = p.entry_trade_id
       WHERE p.id = ? AND t.side = 'buy'`,
    )
      .bind(positionId)
      .first<{ id: number; fee: number; price: number; amount: number; cost: number; created_at: string }>();
    if (linked) return { ...linked, fee: Number(linked.fee || 0) };
  }
  // Fallback is only used for legacy rows without entry_trade_id. Keep it
  // scoped to the same owner: two bots trading the same symbol on one account
  // must never claim each other's entries.
  const ownerClause = botId === undefined
    ? ""
    : botId === null
      ? "AND b.bot_id IS NULL"
      : "AND b.bot_id = ?";
  const fallbackStmt = env.DB.prepare(
    `SELECT b.id, b.fee, b.price, b.amount, b.cost, b.created_at
     FROM trades b
     WHERE b.side = 'buy' AND b.exchange_account_id = ? AND b.symbol = ?
       ${ownerClause}
       AND NOT EXISTS (SELECT 1 FROM trades s WHERE s.entry_trade_id = b.id)
     ORDER BY b.created_at DESC, b.id DESC
     LIMIT 1`,
  );
  const fallback = await (botId === undefined || botId === null
    ? fallbackStmt.bind(accountId, symbol)
    : fallbackStmt.bind(accountId, symbol, botId))
    .first<{ id: number; fee: number; price: number; amount: number; cost: number; created_at: string }>();
  return fallback ? { ...fallback, fee: Number(fallback.fee || 0) } : null;
}

export async function executeBuy(
  env: Env,
  bot: BotRef,
  account: ExchangeAccount,
  config: StrategyConfig,
  signal: TradeSignal,
  quoteAmount: number,
  dryRun: boolean,
  signalId: number | null = null,
  /** Breakout mode (level_exit.ts): frozen support level + widened emergency stop. */
  breakout?: { level: number; emergencyStop: number } | null,
  /** Style template used for a profile/style bot entry (stored on the position). */
  profileStyle?: string | null,
): Promise<{ tradeId: number; price: number; amount: number; addedToPosition: boolean; skipped?: boolean; reason?: string }> {
  const symbol = signal.symbol;
  let price = signal.entry;
  let amount = quoteAmount / price;
  let cost = quoteAmount;
  let fee = 0;
  let orderId = `dry-${crypto.randomUUID().slice(0, 8)}`;

  // A position is never opened without protection. The signal already carries
  // ATR-based levels; if they are missing or invalid we derive them from the
  // strategy's percentages right here. AdaptiveTrend now carries a fixed
  // backstop target as well (the partial exit at +1×ATR is not a target for
  // the runner that is left).
  const adaptive = isAdaptiveEngine(config);
  const stopLoss = Number(signal.stop_loss);
  const takeProfit = Number(signal.take_profit);
  const stopOk = stopLoss > 0 && stopLoss < price;
  const targetOk = takeProfit > price;
  // AdaptiveTrend with fixedTarget=false deliberately has NO fixed target:
  // the trailing stop (and the partial exit) manage the exit. Do not inject
  // the old +4 % fallback here — it capped every pump and diverged from the
  // backtest, which passes take_profit=null through unchanged.
  const targetDisabled =
    adaptive &&
    (config.indicators.adaptive as { fixedTarget?: boolean }).fixedTarget === false &&
    !targetOk;
  if (!stopOk || (!targetOk && !targetDisabled)) {
    const levels = await protectiveLevels([], config, price, {}, env);
    signal = {
      ...signal,
      stop_loss: stopOk ? signal.stop_loss : levels.stop_loss,
      take_profit: targetDisabled ? null : targetOk ? signal.take_profit : levels.take_profit,
    };
  }

  // Last barrier before the order: the account must not already hold this coin
  // in another bot's position. The engine symbol lock covers the usual path;
  // this closes the gap if executeBuy is called directly or a lock expired.
  const foreign = await env.DB.prepare(
    "SELECT id, bot_id FROM positions WHERE exchange_account_id = ? AND symbol = ? AND status = 'open' AND amount > 0 AND bot_id IS NOT ? LIMIT 1",
  )
    .bind(account.id, symbol, bot.id)
    .first<{ id: number; bot_id: number | null }>();
  if (foreign) {
    await logEvent(
      env,
      "info",
      `Вход ${symbol} пропущен: монета уже открыта ботом #${foreign.bot_id ?? "ручной"} (защита от дубля)`,
      bot.id,
    );
    return {
      tradeId: 0,
      price: 0,
      amount: 0,
      addedToPosition: false,
      skipped: true,
      reason: `Монета уже в открытой позиции на аккаунте (бот #${foreign.bot_id ?? "ручной"})`,
    };
  }

  if (!dryRun) {
    // Live Bybit entries prefer a maker limit at the best bid. When the budget
    // is too tight for create + poll + optional cancel, fall back to market.
    const maker = config.execution.entryOrder !== "market" && account.exchange === "bybit" && subrequestBudgetLeft() >= 5;
    let order = maker ? await limitBuyBybit(account, env, symbol, quoteAmount) : null;
    if (maker && !order) {
      await recordExecution(env, {
        bot_id: bot.id,
        exchange_account_id: account.id,
        symbol,
        side: "buy",
        purpose: "entry",
        order_type: "limit",
        mode: "live",
        status: "unfilled",
        requested_quote: quoteAmount,
        reason: "лимитная заявка не исполнилась",
      });
      await logEvent(env, "info", `Лимитка ${symbol} не исполнилась — вход пропущен (maker)`, bot.id);
      return {
        tradeId: 0,
        price: 0,
        amount: 0,
        addedToPosition: false,
        skipped: true,
        reason: "Лимитная заявка (maker) не исполнилась за отведённое время",
      };
    }
    if (maker && order) {
      const requestedQty = order.raw?.qty != null ? Number(order.raw.qty) : order.amount;
      await recordExecution(env, {
        bot_id: bot.id,
        exchange_account_id: account.id,
        symbol,
        side: "buy",
        purpose: "entry",
        order_type: "limit",
        mode: "live",
        status: requestedQty > 0 && order.amount < requestedQty * 0.999 ? "partial" : "filled",
        requested_quote: quoteAmount,
        filled_quote: order.cost || order.amount * order.price,
        limit_price: order.raw?.price != null ? Number(order.raw.price) : order.price,
        fill_price: order.price,
        fee: order.fee,
        order_id: order.id,
      });
    }
    if (!order) order = await marketBuyQuote(account, env, symbol, quoteAmount);
    price = order.price || price;
    amount = order.amount || amount;
    cost = order.cost || quoteAmount;
    // Some venues do not return the fee in the order response; fall back to
    // the standard taker rate instead of silently recording zero.
    fee = order.fee || quoteAmount * (DRY_RUN_FEE_PCT / 100);
    orderId = order.id;
  } else {
    const maker = config.execution.entryOrder !== "market" && account.exchange === "bybit";
    if (maker) {
      // Demo maker simulation: fill at the signal price without taker
      // slippage (a limit at the bid gets the quoted price, not worse), or
      // skip the entry like the live bot does when the limit times out.
      if (!dryMakerFills(symbol, Math.floor(Date.now() / 60_000))) {
        await logEvent(env, "info", `Демо-лимитка ${symbol} не исполнилась — вход пропущен (maker)`, bot.id);
        return {
          tradeId: 0,
          price: 0,
          amount: 0,
          addedToPosition: false,
          skipped: true,
          reason: "Лимитная заявка (maker) не исполнилась — демо-симуляция",
        };
      }
      price = signal.entry;
      amount = quoteAmount / price;
      cost = quoteAmount;
      fee = quoteAmount * (DRY_RUN_FEE_PCT / 100);
      await recordExecution(env, {
        bot_id: bot.id,
        exchange_account_id: account.id,
        symbol,
        side: "buy",
        purpose: "entry",
        order_type: "limit",
        mode: "dry",
        status: "filled",
        requested_quote: quoteAmount,
        filled_quote: cost,
        limit_price: signal.entry,
        fill_price: price,
        fee,
        order_id: orderId,
      });
    } else {
      // Conservative taker path: worse buy price + taker fee.
      price = signal.entry * (1 + DRY_RUN_SLIPPAGE_PCT / 100);
      amount = quoteAmount / price;
      cost = quoteAmount;
      fee = quoteAmount * (DRY_RUN_FEE_PCT / 100);
    }
  }

  const result = await env.DB.prepare(
    `INSERT INTO trades (bot_id, exchange_account_id, symbol, side, amount, price, status, exchange, order_id, cost, fee, mode, reason, stop_loss, take_profit, signal_id)
     VALUES (?, ?, ?, 'buy', ?, ?, 'filled', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(
      bot.id,
      account.id,
      symbol,
      amount,
      price,
      account.exchange,
      orderId,
      cost,
      fee,
      dryRun ? "dry" : "live",
      signal.reason.slice(0, 500),
      breakout ? breakout.emergencyStop : signal.stop_loss,
      signal.take_profit,
      signalId,
    )
    .first<{ id: number }>();

  const entryTradeId = result?.id ?? null;
  const entryFeePct = cost > 0 ? (fee / cost) * 100 : null;
  const trailing = adaptive && Number(signal.trailing_stop) > 0 ? Number(signal.trailing_stop) : null;
  const sizeFactor = adaptive ? Math.max(0, Math.min(1, Number(signal.size_factor ?? 1))) : 1;

  // Positions are owned by one bot. Another bot on the same exchange account
  // trading the same coin gets its own row — never merge into a foreign position.
  const existing = await env.DB.prepare(
    "SELECT id, amount, avg_price, entry_trade_id, stop_loss, take_profit, trailing_stop FROM positions WHERE bot_id = ? AND exchange_account_id = ? AND symbol = ?",
  )
    .bind(bot.id, account.id, symbol)
    .first<{ id: number; amount: number; avg_price: number; entry_trade_id: number | null; stop_loss: number | null; take_profit: number | null; trailing_stop: number | null }>();

  if (existing && existing.amount > 0) {
    // Adding to a position: average the price, keep the TIGHTER stop and the
    // ORIGINAL target so the protection never loosens on a re-entry. The
    // trailing stop only ever rises, so the higher of the two wins.
    const newAmount = existing.amount + amount;
    const avg = (existing.amount * existing.avg_price + amount * price) / newAmount;
    const prevStop = Number(existing.stop_loss);
    const prevTarget = Number(existing.take_profit);
    const prevTrail = Number(existing.trailing_stop);
    const signalTarget = Number(signal.take_profit);
    const nextStop = prevStop > 0 ? Math.max(prevStop, Number(signal.stop_loss)) : signal.stop_loss;
    // The tighter target survives, but a missing one never erases the one the
    // position already has (adaptive re-entries used to write NULL here).
    const nextTarget = prevTarget > 0 && signalTarget > 0
      ? Math.min(prevTarget, signalTarget)
      : prevTarget > 0
        ? prevTarget
        : signalTarget > 0
          ? signalTarget
          : null;
    const nextTrail = trailing !== null ? (prevTrail > 0 ? Math.max(prevTrail, trailing) : trailing) : existing.trailing_stop;
    await env.DB.prepare(
      "UPDATE positions SET amount = ?, avg_price = ?, stop_loss = ?, take_profit = ?, trailing_stop = ?, size_factor = ?, entry_fee_pct = COALESCE(?, entry_fee_pct), profile_style = COALESCE(profile_style, ?), break_level = COALESCE(break_level, ?), exit_config = COALESCE(exit_config, ?), status = 'open', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    )
      .bind(newAmount, avg, nextStop, nextTarget, nextTrail, sizeFactor, entryFeePct, profileStyle ?? null, breakout?.level ?? null, JSON.stringify(config), existing.id)
      .run();
  } else if (existing) {
    // Reopening a CLOSED row: partial-exit state belongs to the previous trade.
    // Leaving partial_exit_done=1 made the engine treat the fresh entry as
    // "already 80% sold" and put the stop at the entry price, so the position
    // was closed seconds later at 0 PnL. highest_price is stale for the same
    // reason and would distort the trailing-from-peak level.
    await env.DB.prepare(
      "UPDATE positions SET bot_id = ?, amount = ?, avg_price = ?, stop_loss = ?, take_profit = ?, trailing_stop = ?, size_factor = ?, entry_fee_pct = ?, profile_style = ?, entry_trade_id = ?, partial_exit_done = 0, highest_price = NULL, lowest_price = NULL, break_level = ?, break_below = 0, break_alerted = 0, exit_config = ?, status = 'open', opened_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    )
      .bind(bot.id, amount, price, breakout ? breakout.emergencyStop : signal.stop_loss, signal.take_profit, trailing, sizeFactor, entryFeePct, profileStyle ?? null, entryTradeId, breakout?.level ?? null, JSON.stringify(config), existing.id)
      .run();
  } else {
    await env.DB.prepare(
      "INSERT INTO positions (bot_id, exchange_account_id, symbol, amount, avg_price, stop_loss, take_profit, trailing_stop, size_factor, entry_fee_pct, profile_style, entry_trade_id, partial_exit_done, highest_price, break_level, exit_config, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, 'open')",
    )
      .bind(bot.id, account.id, symbol, amount, price, breakout ? breakout.emergencyStop : signal.stop_loss, signal.take_profit, trailing, sizeFactor, entryFeePct, profileStyle ?? null, entryTradeId, breakout?.level ?? null, JSON.stringify(config))
      .run();
  }

  await logEvent(
    env,
    "info",
    `BUY ${symbol} ${amount.toFixed(6)} @ ${price} (${dryRun ? "dry" : "live"})`,
    bot.id,
  );

  return { tradeId: result?.id ?? 0, price, amount, addedToPosition: Boolean(existing && existing.amount > 0) };
}

export async function executeSell(
  env: Env,
  bot: BotRef,
  account: ExchangeAccount,
  position: { id: number; symbol: string; amount: number; avg_price: number; opened_at?: string | null },
  reason: string,
  dryRun: boolean,
  /** Fill price decided by the exit logic (stop/target level). Falls back to the live price. */
  fillPrice?: number,
  /** Override for trades.bot_id (manual positions have no bot → null). */
  botIdOverride?: number | null,
  /** Partial exit ratio (0-1) for double exit functionality */
  partialExitRatio?: number,
  /** Exit metadata: kind ("target" enables limit TP) and order preference. */
  opts?: { exitKind?: string; takeProfitOrder?: "limit" | "market" },
): Promise<{ tradeId: number; price: number; pnl: number; netPnl: number }> {
  const symbol = position.symbol;
  let price = fillPrice && fillPrice > 0 ? fillPrice : await fetchPrice(account.exchange, symbol);
  const requestedAmount = (() => {
    if (partialExitRatio && partialExitRatio > 0 && partialExitRatio < 1) {
      return position.amount * partialExitRatio;
    }
    return position.amount;
  })();

  // Take-profit exits (full target and the partial target of doubleExit) use
  // a limit sell at the target level so the bot pays maker fees and avoids
  // taker slippage. If the limit does not fill in the poll window, the sell
  // falls back to a market order so the exit is never lost.
  const isTargetExit = opts?.exitKind
    ? opts.exitKind === "target"
    : /^(Тейк-профит|Частичный выход)/.test(reason);
  const tpLimit = isTargetExit && opts?.takeProfitOrder !== "market";

  // Calculate amount to sell
  let amount = requestedAmount;
  let fee = 0;
  let orderId = `dry-${crypto.randomUUID().slice(0, 8)}`;

  if (!dryRun) {
    let order: Awaited<ReturnType<typeof marketSellBase>> | null = null;
    if (tpLimit && account.exchange === "bybit" && subrequestBudgetLeft() >= 6) {
      const limitPrice = price;
      const requestedQuote = amount * limitPrice;
      try {
        order = await limitSellBybit(account, env, symbol, amount, limitPrice);
        if (order) {
          const partial = order.amount < amount * 0.999;
          await recordExecution(env, {
            bot_id: botIdOverride === undefined ? bot.id : botIdOverride,
            exchange_account_id: account.id,
            symbol,
            side: "sell",
            purpose: "take_profit",
            order_type: "limit",
            mode: "live",
            status: partial ? "partial" : "filled",
            requested_quote: requestedQuote,
            filled_quote: order.cost || order.amount * order.price,
            limit_price: limitPrice,
            fill_price: order.price,
            fee: order.fee,
            order_id: order.id,
            reason,
          });
        } else {
          await recordExecution(env, {
            bot_id: botIdOverride === undefined ? bot.id : botIdOverride,
            exchange_account_id: account.id,
            symbol,
            side: "sell",
            purpose: "take_profit",
            order_type: "limit",
            mode: "live",
            status: "unfilled",
            requested_quote: requestedQuote,
            limit_price: limitPrice,
            reason,
          });
        }
      } catch (error) {
        await recordExecution(env, {
          bot_id: botIdOverride === undefined ? bot.id : botIdOverride,
          exchange_account_id: account.id,
          symbol,
          side: "sell",
          purpose: "take_profit",
          order_type: "limit",
          mode: "live",
          status: "error",
          requested_quote: requestedQuote,
          limit_price: limitPrice,
          reason: error instanceof Error ? error.message : String(error),
        });
        order = null;
      }
      if (!order) {
        order = await marketSellBase(account, env, symbol, amount);
        await recordExecution(env, {
          bot_id: botIdOverride === undefined ? bot.id : botIdOverride,
          exchange_account_id: account.id,
          symbol,
          side: "sell",
          purpose: "take_profit_fallback",
          order_type: "market",
          mode: "live",
          status: "filled",
          requested_quote: requestedQuote,
          filled_quote: order.cost || order.amount * order.price,
          fill_price: order.price,
          fee: order.fee,
          order_id: order.id,
          reason: "фолбэк после неисполненной лимитки тейка",
        });
      }
    } else {
      order = await marketSellBase(account, env, symbol, amount);
    }
    price = order.price || price;
    amount = order.amount || amount;
    fee = order.fee || amount * price * (DRY_RUN_FEE_PCT / 100);
    orderId = order.id;
  } else {
    if (tpLimit) {
      // Demo limit take-profit: fills at the target level with maker fee and
      // no taker slippage.
      fee = amount * price * (DRY_RUN_FEE_PCT / 100);
    } else {
      price = price * (1 - DRY_RUN_SLIPPAGE_PCT / 100);
      fee = amount * price * (DRY_RUN_FEE_PCT / 100);
    }
    if (tpLimit) {
      await recordExecution(env, {
        bot_id: botIdOverride === undefined ? bot.id : botIdOverride,
        exchange_account_id: account.id,
        symbol,
        side: "sell",
        purpose: "take_profit",
        order_type: "limit",
        mode: "dry",
        status: "filled",
        requested_quote: amount * price,
        filled_quote: amount * price,
        limit_price: price,
        fill_price: price,
        fee,
        order_id: orderId,
        reason,
      });
    }
  }

  const entryBotId = botIdOverride === undefined ? bot.id : botIdOverride;
  const entry = await resolveEntryTrade(env, account.id, symbol, position.id, entryBotId);
  // On a partial exit only the corresponding share of the entry commission
  // belongs to this sell; charging the full entry fee on every partial would
  // double-count it across the position's lifespan.
  const entryShare = entry ? Math.min(1, amount / Math.max(entry.amount, amount)) : 1;
  const entryFee = (entry?.fee ?? 0) * entryShare;
  const grossPnl = (price - position.avg_price) * amount;
  const pnl = grossPnl - fee;
  const netPnl = pnl - entryFee;
  // MFE/MAE diagnostics: the position row tracks the highest/lowest price seen
  // since entry (engine updates them each cycle); store them on every exit leg
  // as % from the average entry so post-exit analysis needs no external replay.
  const extremes = await env.DB.prepare(
    "SELECT avg_price, highest_price, lowest_price FROM positions WHERE id = ?",
  )
    .bind(position.id)
    .first<{ avg_price: number | null; highest_price: number | null; lowest_price: number | null }>();
  const avgEntry = Number(extremes?.avg_price ?? position.avg_price) || 0;
  const mfePct = avgEntry > 0 && extremes?.highest_price != null
    ? Math.round(((extremes.highest_price - avgEntry) / avgEntry) * 100 * 1000) / 1000
    : null;
  const maePct = avgEntry > 0 && extremes?.lowest_price != null
    ? Math.round(((extremes.lowest_price - avgEntry) / avgEntry) * 100 * 1000) / 1000
    : null;
  const result = await env.DB.prepare(
    `INSERT INTO trades (bot_id, exchange_account_id, symbol, side, amount, price, status, exchange, order_id, cost, fee, mode, reason, pnl, entry_trade_id, entry_fee, net_pnl, mfe_pct, mae_pct, closed_at)
     VALUES (?, ?, ?, 'sell', ?, ?, 'filled', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP) RETURNING id`,
  )
    .bind(
      botIdOverride === undefined ? bot.id : botIdOverride,
      account.id,
      symbol,
      amount,
      price,
      account.exchange,
      orderId,
      amount * price,
      fee,
      dryRun ? "dry" : "live",
      reason.slice(0, 500),
      pnl,
      entry?.id ?? null,
      entryFee,
      netPnl,
      mfePct,
      maePct,
    )
    .first<{ id: number }>();

  // Update position amount - close completely if full exit, or reduce if partial exit
  const remainingAmount = position.amount - amount;
  if (remainingAmount > 0) {
    // Partial exit - update the position with remaining amount
    await env.DB.prepare(
      "UPDATE positions SET amount = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    )
      .bind(remainingAmount, position.id)
      .run();
  } else {
    // Full exit - close the position
    await env.DB.prepare(
      "UPDATE positions SET amount = 0, status = 'closed', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    )
      .bind(position.id)
      .run();
  }

  await logEvent(
    env,
    netPnl >= 0 ? "info" : "warning",
    `SELL ${symbol} ${amount.toFixed(6)} @ ${price} PnL ${netPnl.toFixed(2)} (${dryRun ? "dry" : "live"})`,
    bot.id || null,
  );
  await notify(
    env,
    "sell",
    sellMessage({
      botName: bot.name,
      symbol,
      amount,
      entryPrice: position.avg_price,
      exitPrice: price,
      grossPnl,
      fees: fee + entryFee,
      netPnl,
      reason,
      dryRun,
      tradeId: result?.id ?? 0,
      openedAt: position.opened_at ?? null,
      manual: !bot.id,
    }),
    bot.id || null,
  );

  return { tradeId: result?.id ?? 0, price, pnl, netPnl };
}
