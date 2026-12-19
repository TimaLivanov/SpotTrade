import type { Env, StrategyConfig, TradeSignal } from "./types";
import { fetchBalance } from "./exchanges";
import type { ExchangeAccount } from "./types";
import { tradingEnabled } from "./db";

export interface RiskDecision {
  approved: boolean;
  reason: string;
  quoteAmount: number;
  balance: number;
  dryRun: boolean;
}

export async function evaluateRisk(
  env: Env,
  account: ExchangeAccount,
  config: StrategyConfig,
  signal: TradeSignal,
  dryRunOverride?: boolean,
  botId?: number | null,
  /** AdaptiveTrend: BTC-regime multiplier applied to the size (1 = full). */
  sizeFactor = 1,
): Promise<RiskDecision> {
  const dryRun =
    dryRunOverride ?? (config.execution.mode !== "live" || env.DRY_RUN !== "false");
  const risk = config.risk;

  if (!(await tradingEnabled(env))) {
    return { approved: false, reason: "Торговля выключена (kill switch)", quoteAmount: 0, balance: 0, dryRun };
  }

  if (signal.confidence < risk.minConfidence) {
    return {
      approved: false,
      reason: `Уверенность ${signal.confidence} ниже минимума ${risk.minConfidence}`,
      quoteAmount: 0,
      balance: 0,
      dryRun,
    };
  }

  // Optional cap on simultaneous positions — per bot, so one busy bot cannot
  // starve the others (they share one exchange account). Positions opened by
  // hand (bot_id NULL) count against the account as a whole. 0 disables it.
  if (risk.maxOpenTrades > 0) {
    const open = botId
      ? await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM positions WHERE bot_id = ? AND status = 'open' AND amount > 0",
        )
          .bind(botId)
          .first<{ n: number }>()
      : await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM positions WHERE exchange_account_id = ? AND bot_id IS NULL AND status = 'open' AND amount > 0",
        )
          .bind(account.id)
          .first<{ n: number }>();
    if ((open?.n ?? 0) >= risk.maxOpenTrades) {
      return {
        approved: false,
        reason: `Достигнут лимит открытых позиций бота (${open?.n ?? 0}/${risk.maxOpenTrades})`,
        quoteAmount: 0,
        balance: 0,
        dryRun,
      };
    }
  }

  let balance: number;
  if (dryRun) {
    const pnl = await env.DB.prepare(
      "SELECT COALESCE(SUM(pnl), 0) AS total FROM trades WHERE exchange_account_id = ? AND pnl IS NOT NULL",
    )
      .bind(account.id)
      .first<{ total: number }>();
    balance = Math.max(0, risk.dryRunBalance + Number(pnl?.total || 0));
  } else {
    try {
      balance = await fetchBalance(account, env);
    } catch (error) {
      return {
        approved: false,
        reason: `Не удалось получить баланс: ${error instanceof Error ? error.message : "ошибка"}`,
        quoteAmount: 0,
        balance: 0,
        dryRun,
      };
    }
  }

  if (balance <= 0) {
    return { approved: false, reason: "Нулевой баланс", quoteAmount: 0, balance, dryRun };
  }

  const loss = await env.DB.prepare(
    "SELECT COALESCE(SUM(pnl), 0) AS total FROM trades WHERE exchange_account_id = ? AND pnl < 0 AND date(created_at) = date('now')",
  )
    .bind(account.id)
    .first<{ total: number }>();
  const dailyLoss = Math.abs(Number(loss?.total || 0));
  const lossLimit = (balance * risk.dailyLossLimitPct) / 100;
  if (dailyLoss >= lossLimit) {
    return {
      approved: false,
      reason: `Дневной лимит убытка достигнут (${dailyLoss.toFixed(2)} ≥ ${lossLimit.toFixed(2)})`,
      quoteAmount: 0,
      balance,
      dryRun,
    };
  }

  const stopDistance = signal.stop_loss ? Math.abs(signal.entry - signal.stop_loss) : signal.entry * 0.02;
  if (stopDistance <= 0) {
    return { approved: false, reason: "Некорректный стоп-лосс", quoteAmount: 0, balance, dryRun };
  }

  // Open positions already lock part of the deposit. In dry-run the balance is
  // virtual and nothing is actually deducted, so without this the bot bought
  // 10 × 20 % = 200 % of a 1000 USDT deposit. Live free balance already excludes
  // spent USDT, so the lock is applied only to the virtual balance.
  let available = balance;
  if (dryRun) {
    const openCostRow = await env.DB.prepare(
      "SELECT COALESCE(SUM(amount * avg_price), 0) AS cost FROM positions WHERE exchange_account_id = ? AND status = 'open' AND amount > 0",
    )
      .bind(account.id)
      .first<{ cost: number }>();
    available = Math.max(0, balance - Number(openCostRow?.cost || 0));
  }

  const riskAmount = (balance * risk.riskPerTradePct) / 100;
  const qtyByRisk = riskAmount / stopDistance;
  const costByRisk = qtyByRisk * signal.entry;
  const maxCost = (balance * risk.maxPositionQuotePct) / 100;
  const factor = Number.isFinite(sizeFactor) ? Math.max(0, Math.min(1, sizeFactor)) : 1;
  const quoteAmount = Math.min(costByRisk, maxCost, available) * factor;

  if (quoteAmount < 5) {
    const noFree = dryRun && available < 5 && available < Math.min(costByRisk, maxCost);
    return {
      approved: false,
      reason: noFree
        ? `Недостаточно свободного баланса: открыто позиций на ${(balance - available).toFixed(2)} из ${balance.toFixed(2)} ${risk.quote}`
        : `Слишком маленький размер сделки (${quoteAmount.toFixed(2)} ${risk.quote})${factor < 1 ? ` после режима BTC ×${factor}` : ""}`,
      quoteAmount: 0,
      balance,
      dryRun,
    };
  }

  return {
    approved: true,
    reason: `Риск ${riskAmount.toFixed(2)} ${risk.quote}, размер ${quoteAmount.toFixed(2)} ${risk.quote}${factor < 1 ? ` (режим BTC ×${factor})` : ""}`,
    quoteAmount: round(quoteAmount, 2),
    balance,
    dryRun,
  };
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
