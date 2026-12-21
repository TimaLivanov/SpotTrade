import { getTradingMode, logEvent } from "./db";
import { FEE_PCT_PER_SIDE, SLIPPAGE_PCT_PER_SIDE } from "./costs";
import { executeSell, resolveEntryTrade } from "./execution";

const DRY_RUN_FEE_PCT = FEE_PCT_PER_SIDE;
const DRY_RUN_SLIPPAGE_PCT = SLIPPAGE_PCT_PER_SIDE;
import {
  cachedCandles,
  fetchBalance,
  fetchCandles,
  fetchPrice,
  limitBuyQuote,
  limitSellBase,
  marketBuyQuote,
  marketSellBase,
  toCanonicalSymbol,
} from "./exchanges";
import { protectiveLevels } from "./exits";
import { buyMessage, notify, pendingOrderMessage, sellMessage } from "./notify";
import { DEFAULT_CONFIG, type Candle, type Env, type ExchangeAccount } from "./types";

interface BotRef {
  id: number;
  name: string;
}

export interface ManualTradeInput {
  symbol: string;
  side: "buy" | "sell";
  quote_amount?: number;
  base_amount?: number;
  price?: number | null;
  order_type?: "market" | "limit";
  stop_loss?: number | null;
  take_profit?: number | null;
  reason?: string;
}

export interface ManualTradeResult {
  trade: Record<string, unknown>;
  mode: "demo" | "live";
  symbol: string;
  side: "buy" | "sell";
  amount: number;
  price: number;
  order_type: "market" | "limit";
  pending?: boolean;
  pnl?: number;
  net_pnl?: number;
  remaining?: number;
}

export async function executeManualTrade(
  env: Env,
  account: ExchangeAccount,
  input: ManualTradeInput,
): Promise<ManualTradeResult> {
  if (!account.is_active) throw new Error("Биржевой аккаунт отключён");
  const symbol = toCanonicalSymbol(input.symbol);
  if (!symbol.includes("/")) throw new Error("Неверный символ. Пример: BTC/USDT");
  const mode = await getTradingMode(env);
  const dryRun = mode.effective === "demo";
  const side = input.side;
  const reason = (input.reason?.trim() || (side === "buy" ? "Ручная покупка" : "Ручная продажа")).slice(
    0,
    500,
  );

  if (side === "buy") {
    const quoteAmount = Number(input.quote_amount);
    if (!Number.isFinite(quoteAmount) || quoteAmount < 5) {
      throw new Error("Минимальная сумма покупки — 5 USDT");
    }

    const requestedPrice = Number(input.price);
    const useLimit = input.order_type === "limit" && Number.isFinite(requestedPrice) && requestedPrice > 0;

    let price = useLimit ? requestedPrice : await fetchPrice(account.exchange, symbol);
    let amount = quoteAmount / price;
    let cost = quoteAmount;
    let fee = 0;
    let orderId = `dry-${crypto.randomUUID().slice(0, 8)}`;
    let status = "filled";

    if (dryRun) {
      // Same demo cost model as the bots: taker slippage on market orders and
      // 0.1 % commission on every side. Without this manual demo trades looked
      // fee-free and distorted the account statistics.
      if (!useLimit) price = price * (1 + DRY_RUN_SLIPPAGE_PCT / 100);
      amount = quoteAmount / price;
      fee = quoteAmount * (DRY_RUN_FEE_PCT / 100);
    }

    // Manual buys are protected too: without a stop/target we derive them from
    // the default strategy (ATR when candles are available, otherwise %).
    const levels = await manualProtectiveLevels(env, account, symbol, price, input);
    input = { ...input, stop_loss: levels.stop_loss, take_profit: levels.take_profit };

    // One open position per coin per account (ux_positions_open_symbol): a
    // manual buy must not collide with a bot's open position.
    const foreign = await env.DB.prepare(
      "SELECT id, bot_id FROM positions WHERE exchange_account_id = ? AND symbol = ? AND status = 'open' AND amount > 0 AND bot_id IS NOT NULL LIMIT 1",
    )
      .bind(account.id, symbol)
      .first<{ id: number; bot_id: number | null }>();
    if (foreign) {
      throw new Error(`Монета уже в открытой позиции бота #${foreign.bot_id ?? "?"} — сначала закройте её`);
    }

    if (!dryRun) {
      const balance = await fetchBalance(account, env);
      if (balance + 1e-9 < quoteAmount) {
        throw new Error(
          `Недостаточно средств: на балансе ${balance.toFixed(2)} USDT, нужно ${quoteAmount.toFixed(2)} USDT`,
        );
      }
      const order = useLimit
        ? await limitBuyQuote(account, env, symbol, quoteAmount, price)
        : await marketBuyQuote(account, env, symbol, quoteAmount);
      price = order.price || price;
      amount = order.amount || amount;
      cost = order.cost || quoteAmount;
      fee = order.fee || quoteAmount * (DRY_RUN_FEE_PCT / 100);
      orderId = order.id;
      if (useLimit && order.status && !["filled", "closed"].includes(order.status)) {
        status = "pending";
      }
    }

    const trade = await env.DB.prepare(
      `INSERT INTO trades (bot_id, exchange_account_id, symbol, side, amount, price, status, exchange, order_id, cost, fee, mode, reason, stop_loss, take_profit)
       VALUES (NULL, ?, ?, 'buy', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    )
      .bind(
        account.id,
        symbol,
        amount,
        price,
        status,
        account.exchange,
        orderId,
        cost,
        fee,
        dryRun ? "dry" : "live",
        reason,
        input.stop_loss ?? null,
        input.take_profit ?? null,
      )
      .first<Record<string, unknown>>();

    const entryTradeId = Number(trade?.id ?? 0) || null;

    if (status === "pending") {
      await logEvent(
        env,
        "info",
        `MANUAL LIMIT BUY ${symbol} ${amount.toFixed(6)} @ ${price} — ордер выставлен`,
      );
      await notify(
        env,
        "manual",
        pendingOrderMessage({ symbol, amount, price, cost, dryRun }),
      );
      return {
        trade: trade ?? {},
        mode: dryRun ? "demo" : "live",
        symbol,
        side,
        amount,
        price,
        order_type: "limit",
        pending: true,
      };
    }

    const existing = await env.DB.prepare(
      "SELECT id, amount, avg_price, entry_trade_id FROM positions WHERE exchange_account_id = ? AND symbol = ? AND bot_id IS NULL",
    )
      .bind(account.id, symbol)
      .first<{ id: number; amount: number; avg_price: number; entry_trade_id: number | null }>();

    if (existing && existing.amount > 0) {
      const newAmount = existing.amount + amount;
      const avg = (existing.amount * existing.avg_price + amount * price) / newAmount;
      await env.DB.prepare(
        "UPDATE positions SET amount = ?, avg_price = ?, stop_loss = COALESCE(?, stop_loss), take_profit = COALESCE(?, take_profit), entry_trade_id = COALESCE(entry_trade_id, ?), status = 'open', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      )
        .bind(newAmount, avg, input.stop_loss ?? null, input.take_profit ?? null, entryTradeId, existing.id)
        .run();
    } else if (existing) {
      // Reopen a closed row: the partial-exit state belongs to the old trade.
      await env.DB.prepare(
        "UPDATE positions SET amount = ?, avg_price = ?, stop_loss = ?, take_profit = ?, entry_trade_id = ?, partial_exit_done = 0, highest_price = NULL, status = 'open', opened_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      )
        .bind(amount, price, input.stop_loss ?? null, input.take_profit ?? null, entryTradeId, existing.id)
        .run();
    } else {
      await env.DB.prepare(
        "INSERT INTO positions (bot_id, exchange_account_id, symbol, amount, avg_price, stop_loss, take_profit, entry_trade_id, partial_exit_done, highest_price, status) VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 'open')",
      )
        .bind(account.id, symbol, amount, price, input.stop_loss ?? null, input.take_profit ?? null, entryTradeId)
        .run();
    }

    await logEvent(
      env,
      "info",
      `MANUAL BUY ${symbol} ${amount.toFixed(6)} @ ${price} (${dryRun ? "dry" : "live"})`,
    );
    await notify(
      env,
      "manual",
      buyMessage({
        botName: null,
        symbol,
        amount,
        price,
        cost,
        fee,
        stopLoss: input.stop_loss ?? null,
        takeProfit: input.take_profit ?? null,
        dryRun,
        tradeId: entryTradeId ?? 0,
        addedToPosition: Boolean(existing && existing.amount > 0),
      }),
    );

    return {
      trade: trade ?? {},
      mode: dryRun ? "demo" : "live",
      symbol,
      side,
      amount,
      price,
      order_type: useLimit ? "limit" : "market",
    };
  }

  const position = await env.DB.prepare(
    "SELECT id, amount, avg_price, stop_loss, take_profit, opened_at FROM positions WHERE exchange_account_id = ? AND symbol = ? AND bot_id IS NULL AND status = 'open' AND amount > 0",
  )
    .bind(account.id, symbol)
    .first<{ id: number; amount: number; avg_price: number; stop_loss: number | null; take_profit: number | null; opened_at: string | null }>();

  if (!position) throw new Error("Открытой позиции по этому символу нет");

  let amount = input.base_amount ? Number(input.base_amount) : position.amount;
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("Некорректное количество");
  amount = Math.min(amount, position.amount);

  let price = await fetchPrice(account.exchange, symbol);
  let fee = 0;
  let orderId = `dry-${crypto.randomUUID().slice(0, 8)}`;

  if (!dryRun) {
    const order = await marketSellBase(account, env, symbol, amount);
    price = order.price || price;
    amount = order.amount || amount;
    fee = order.fee || amount * price * (DRY_RUN_FEE_PCT / 100);
    orderId = order.id;
  } else {
    price = price * (1 - DRY_RUN_SLIPPAGE_PCT / 100);
    fee = amount * price * (DRY_RUN_FEE_PCT / 100);
  }
  const entry = await resolveEntryTrade(env, account.id, symbol, position.id, null);
  const entryShare = entry ? Math.min(1, amount / Math.max(entry.amount, amount)) : 1;
  const entryFee = (entry?.fee ?? 0) * entryShare;
  const grossPnl = (price - position.avg_price) * amount;
  const pnl = grossPnl - fee;
  const netPnl = pnl - entryFee;
  const trade = await env.DB.prepare(
    `INSERT INTO trades (bot_id, exchange_account_id, symbol, side, amount, price, status, exchange, order_id, cost, fee, mode, reason, pnl, entry_trade_id, entry_fee, net_pnl, closed_at)
     VALUES (NULL, ?, ?, 'sell', ?, ?, 'filled', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP) RETURNING *`,
  )
    .bind(
      account.id,
      symbol,
      amount,
      price,
      account.exchange,
      orderId,
      amount * price,
      fee,
      dryRun ? "dry" : "live",
      reason,
      pnl,
      entry?.id ?? null,
      entryFee,
      netPnl,
    )
    .first<Record<string, unknown>>();

  const remaining = position.amount - amount;
  if (remaining <= 1e-12) {
    await env.DB.prepare(
      "UPDATE positions SET amount = 0, status = 'closed', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    )
      .bind(position.id)
      .run();
  } else {
    await env.DB.prepare(
      "UPDATE positions SET amount = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    )
      .bind(remaining, position.id)
      .run();
  }

  await logEvent(
    env,
    netPnl >= 0 ? "info" : "warning",
    `MANUAL SELL ${symbol} ${amount.toFixed(6)} @ ${price} PnL ${netPnl.toFixed(2)} (${dryRun ? "dry" : "live"})`,
  );
  await notify(
    env,
    "manual",
    sellMessage({
      botName: null,
      symbol,
      amount,
      entryPrice: position.avg_price,
      exitPrice: price,
      grossPnl,
      fees: fee + entryFee,
      netPnl,
      reason,
      dryRun,
      tradeId: Number(trade?.id ?? 0),
      openedAt: position.opened_at,
      manual: true,
    }),
  );

  return {
    trade: trade ?? {},
    mode: dryRun ? "demo" : "live",
    symbol,
    side,
    amount,
    price,
    order_type: "market",
    pnl,
    net_pnl: netPnl,
    remaining: Math.max(0, remaining),
  };
}

/**
 * Stop/target for a manual buy. The user's values win when valid; otherwise we
 * fall back to the default strategy (ATR-based when candles can be fetched,
 * percentage-based otherwise). Never returns empty levels.
 */
async function manualProtectiveLevels(
  env: Env,
  account: ExchangeAccount,
  symbol: string,
  price: number,
  input: ManualTradeInput,
): Promise<{ stop_loss: number; take_profit: number }> {
  const stop = Number(input.stop_loss);
  const target = Number(input.take_profit);
  const stopOk = Number.isFinite(stop) && stop > 0 && stop < price;
  const targetOk = Number.isFinite(target) && target > price;
  if (stopOk && targetOk) return { stop_loss: stop, take_profit: target };

  let candles: Candle[] = [];
  try {
    candles = await fetchCandles(env, account.exchange, symbol, "1h", 120);
  } catch {
    // No candles → percentage-based levels below.
  }
  const levels = await protectiveLevels(
    candles,
    DEFAULT_CONFIG,
    price,
    { stop_loss: stopOk ? stop : null, take_profit: targetOk ? target : null },
    env,
    symbol,
  );
  return { stop_loss: levels.stop_loss, take_profit: levels.take_profit };
}

/**
 * Close an open position at the market on the user's click. Books the sell
 * through the same path as the engine (entry link, fees, net PnL, Telegram).
 */
export async function closePositionManually(
  env: Env,
  positionId: number,
): Promise<{ trade_id: number; symbol: string; amount: number; price: number; pnl: number; net_pnl: number; mode: "demo" | "live" }> {
  const position = await env.DB.prepare(
    `SELECT p.id, p.symbol, p.amount, p.avg_price, p.exchange_account_id, p.bot_id, p.stop_loss, p.take_profit, p.entry_trade_id
     FROM positions p WHERE p.id = ? AND p.status = 'open' AND p.amount > 0`,
  )
    .bind(positionId)
    .first<{
      id: number;
      symbol: string;
      amount: number;
      avg_price: number;
      exchange_account_id: number;
      bot_id: number | null;
      stop_loss: number | null;
      take_profit: number | null;
      entry_trade_id: number | null;
    }>();
  if (!position) throw new Error("Открытая позиция не найдена");

  const account = await env.DB.prepare("SELECT * FROM exchanges WHERE id = ?")
    .bind(position.exchange_account_id)
    .first<ExchangeAccount>();
  if (!account) throw new Error("Биржевой аккаунт позиции не найден");

  // The position's own mode decides, not the current global setting: a paper
  // position must never turn into a real market sell just because the account
  // was switched to live. Fall back to the global mode for legacy rows that
  // have no entry trade.
  const mode = await getTradingMode(env);
  let dryRun = mode.effective === "demo";
  if (position.entry_trade_id && !mode.env_forced) {
    const entry = await env.DB.prepare("SELECT mode FROM trades WHERE id = ?")
      .bind(position.entry_trade_id)
      .first<{ mode: string | null }>();
    if (entry?.mode) dryRun = entry.mode !== "live";
  }
  // A manual position has no bot: the sell must keep bot_id NULL (bot 0 does not exist).
  const bot: BotRef = { id: position.bot_id ?? 0, name: position.bot_id ? `Бот #${position.bot_id}` : "Вручную" };
  const botIdForTrade = position.bot_id ?? null;

  // The position row is what executeSell closes; it needs the id, symbol, amount and entry.
  const before = await env.DB.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM trades").first<{ id: number }>();

  // A manual click must not die just because both market-data venues are in a
  // short pause: fall back to the latest cached candle close (works for demo
  // and still lets live orders execute — the exchange order price overrides).
  let fillPrice: number | undefined;
  try {
    fillPrice = await fetchPrice(account.exchange, position.symbol);
  } catch (cause) {
    for (const timeframe of ["1h", "15m", "4h", "1d"]) {
      const bars = await cachedCandles(env, position.symbol, timeframe, 2).catch(() => null);
      const close = bars?.[bars.length - 1]?.close;
      if (close && close > 0) {
        fillPrice = close;
        break;
      }
    }
    if (!fillPrice) throw cause;
  }
  await executeSell(env, bot, account, position, "Закрыта вручную", dryRun, fillPrice, botIdForTrade);
  const sell = await env.DB.prepare(
    "SELECT id, price, amount, pnl, net_pnl FROM trades WHERE side = 'sell' AND id > ? AND symbol = ? AND exchange_account_id = ? ORDER BY id DESC LIMIT 1",
  )
    .bind(before?.id ?? 0, position.symbol, account.id)
    .first<{ id: number; price: number; amount: number; pnl: number; net_pnl: number }>();
  if (!sell) throw new Error("Продажа не записана");

  return {
    trade_id: sell.id,
    symbol: position.symbol,
    amount: sell.amount,
    price: sell.price,
    pnl: Number(sell.pnl ?? 0),
    net_pnl: Number(sell.net_pnl ?? sell.pnl ?? 0),
    mode: dryRun ? "demo" : "live",
  };
}
