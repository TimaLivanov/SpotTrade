import type { Candle, Env, StrategyConfig, TradeSignal } from "./types";
import { fetchBalance, toCanonicalSymbol } from "./exchanges";
import type { ExchangeAccount } from "./types";
import { tradingEnabled } from "./db";
import { ROUND_TRIP_COST_PCT } from "./costs";
import { baseAsset, checkCorrelation, correlationGroup, isKnownGroup } from "./correlation";

export interface RiskDecision {
  approved: boolean;
  reason: string;
  quoteAmount: number;
  balance: number;
  dryRun: boolean;
}

/**
 * Account-level risk state, resolved once per bot per cycle. Recomputing the
 * equity curve for every symbol would repeat the same query dozens of times.
 */
export interface RiskContext {
  balance: number;
  /** Current drawdown from the equity peak, %. */
  drawdownPct: number;
  /** Closed trades in a row with a negative net result. */
  consecutiveLosses: number;
  /** Net result of the last 20 closed trades, quote currency. */
  recentNet: number;
  /** Closed trades used for the calculation. */
  trades: number;
  /** Cached news risk (0…1); only lowers risk, never raises it. */
  newsRisk: number;
  /** Combined multiplier applied to the position size. */
  multiplier: number;
  /** Human-readable reasons for the multiplier. */
  notes: string[];
}

export async function buildRiskContext(
  env: Env,
  account: ExchangeAccount,
  config: StrategyConfig,
  dryRun: boolean,
  newsRisk = 0,
): Promise<RiskContext> {
  const risk = config.risk;
  let balance: number;
  if (dryRun) {
    const pnl = await env.DB.prepare(
      "SELECT COALESCE(SUM(COALESCE(net_pnl, pnl)), 0) AS total FROM trades WHERE exchange_account_id = ? AND side = 'sell' AND COALESCE(net_pnl, pnl) IS NOT NULL",
    )
      .bind(account.id)
      .first<{ total: number }>();
    balance = Math.max(0, risk.dryRunBalance + Number(pnl?.total || 0));
  } else {
    balance = await fetchBalance(account, env);
  }

  const { results: rows } = await env.DB.prepare(
    "SELECT COALESCE(net_pnl, pnl, 0) AS net FROM trades WHERE exchange_account_id = ? AND side = 'sell' AND COALESCE(net_pnl, pnl) IS NOT NULL ORDER BY id DESC LIMIT 200",
  )
    .bind(account.id)
    .all<{ net: number }>();
  const nets = rows.map((r) => Number(r.net) || 0).reverse();

  const totalNet = nets.reduce((sum, value) => sum + value, 0);
  const startEquity = balance - totalNet;
  let equity = startEquity;
  let peak = startEquity;
  for (const net of nets) {
    equity += net;
    if (equity > peak) peak = equity;
  }
  const drawdownPct = peak > 0 ? Math.max(0, ((peak - balance) / peak) * 100) : 0;

  let consecutiveLosses = 0;
  for (let i = nets.length - 1; i >= 0; i -= 1) {
    if (nets[i] < 0) consecutiveLosses += 1;
    else break;
  }
  const recentNet = nets.slice(-20).reduce((sum, value) => sum + value, 0);

  const notes: string[] = [];
  let multiplier = 1;
  if (drawdownPct >= 8) {
    multiplier *= 0.4;
    notes.push(`просадка ${drawdownPct.toFixed(1)} %`);
  } else if (drawdownPct >= 5) {
    multiplier *= 0.6;
    notes.push(`просадка ${drawdownPct.toFixed(1)} %`);
  } else if (drawdownPct >= 3) {
    multiplier *= 0.8;
    notes.push(`просадка ${drawdownPct.toFixed(1)} %`);
  }
  if (consecutiveLosses >= 3) {
    multiplier *= 0.6;
    notes.push(`${consecutiveLosses} убытка подряд`);
  } else if (consecutiveLosses >= 2) {
    multiplier *= 0.8;
    notes.push(`${consecutiveLosses} убытка подряд`);
  }
  if (newsRisk >= 0.7) {
    multiplier *= 0.5;
    notes.push(`новостной риск ${newsRisk.toFixed(2)}`);
  } else if (newsRisk >= 0.5) {
    multiplier *= 0.75;
    notes.push(`новостной риск ${newsRisk.toFixed(2)}`);
  }
  // Only a confirmed, calm equity curve earns a small boost. The cap keeps a
  // lucky streak from turning into an oversized position.
  if (drawdownPct < 1 && consecutiveLosses === 0 && recentNet > 0 && nets.length >= 20) {
    multiplier *= 1.1;
    notes.push("рост без просадки");
  }
  const maxMultiplier = Math.max(1, Number(risk.maxRiskMultiplier) || 1.2);
  // A tiny fraction of an already small base risk is wasted on fees and noise:
  // in a deep drawdown it is better to skip the setup than to trade $10.
  multiplier = Math.min(maxMultiplier, Math.max(0.5, multiplier));

  return {
    balance,
    drawdownPct,
    consecutiveLosses,
    recentNet,
    trades: nets.length,
    newsRisk,
    multiplier,
    notes,
  };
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
  /** Cached news risk 0…1: high values only reduce the position. */
  newsRisk = 0,
  /** Precomputed account risk state (once per bot per cycle). */
  riskContext?: RiskContext | null,
  /** Cycle's candle map (exchange|symbol|1h) for dynamic price correlation. */
  market?: Map<string, Candle[]> | null,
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

  // Cross-bot correlated-entry protection on the shared exchange account:
  //  1) one base coin — limit across ALL bots (maxPositionsPerCoin, default 1);
  //  2) one correlated group (static sector group or dynamic 1h correlation
  //     r >= 0.70) — limit across ALL bots (maxCorrelatedPositions, default 2).
  // Engine's accountOpenSymbols guard is only an exact-symbol pre-filter and
  // does not know about groups or other quote currencies; this gate does.
  const coinLimit = Math.max(1, Number(risk.maxPositionsPerCoin ?? 1));
  const groupLimit = Math.max(0, Number(risk.maxCorrelatedPositions ?? 2));
  if (coinLimit > 0 || groupLimit > 0) {
    const { results: openRows } = await env.DB.prepare(
      "SELECT symbol, bot_id FROM positions WHERE exchange_account_id = ? AND status = 'open' AND amount > 0",
    )
      .bind(account.id)
      .all<{ symbol: string; bot_id: number | null }>();
    const openPositions = openRows || [];
    if (openPositions.length) {
      const newBase = baseAsset(signal.symbol);
      const sameCoin = openPositions.filter((p) => baseAsset(p.symbol) === newBase);
      if (coinLimit > 0 && sameCoin.length >= coinLimit) {
        return {
          approved: false,
          reason: `Лимит на монету ${newBase}: уже открыто ${sameCoin.length}/${coinLimit} по всем ботам (${sameCoin
            .map((p) => p.symbol)
            .join(", ")})`,
          quoteAmount: 0,
          balance: 0,
          dryRun,
        };
      }
      if (groupLimit > 0) {
        const lookupCandles = (symbol: string): Candle[] | null => {
          if (!market) return null;
          const canonical = toCanonicalSymbol(symbol);
          return (
            market.get(`${account.exchange}|${canonical}|1h`) ??
            market.get(`${account.exchange}|${symbol}|1h`) ??
            null
          );
        };
        const newCandles = lookupCandles(signal.symbol);
        const correlated: Array<{ symbol: string; detail: string }> = [];
        for (const p of openPositions) {
          if (baseAsset(p.symbol) === newBase) continue;
          const match = checkCorrelation(signal.symbol, p.symbol, newCandles, lookupCandles(p.symbol));
          if (match.correlated) correlated.push({ symbol: p.symbol, detail: match.detail });
        }
        if (correlated.length >= groupLimit) {
          const group = correlationGroup(signal.symbol);
          const label = isKnownGroup(group) ? `группа «${group}»` : "коррелированные монеты";
          return {
            approved: false,
            reason:
              `Корреляционный лимит (${label}): уже открыто ${correlated.length}/${groupLimit} по всем ботам — ` +
              correlated
                .slice(0, 5)
                .map((c) => `${c.symbol} (${c.detail})`)
                .join(", "),
            quoteAmount: 0,
            balance: 0,
            dryRun,
          };
        }
      }
    }
  }

  let balance: number;
  if (riskContext) {
    balance = riskContext.balance;
  } else if (dryRun) {
    const pnl = await env.DB.prepare(
      "SELECT COALESCE(SUM(COALESCE(net_pnl, pnl)), 0) AS total FROM trades WHERE exchange_account_id = ? AND side = 'sell' AND COALESCE(net_pnl, pnl) IS NOT NULL",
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
    "SELECT COALESCE(SUM(COALESCE(net_pnl, pnl)), 0) AS total FROM trades WHERE exchange_account_id = ? AND COALESCE(net_pnl, pnl) < 0 AND date(created_at) = date('now')",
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

  // Cost-aware gate: a target that is barely wider than the round-trip fee has
  // no edge after commission. The multiplier is configurable; 0 disables it.
  const minEdgeMult = Number(risk.minEdgeFeeMult ?? 5);
  const target = Number(signal.take_profit);
  let targetMovePct = target > 0 ? ((target - signal.entry) / signal.entry) * 100 : 0;
  // AdaptiveTrend with fixedTarget=false has no fixed target: the first
  // profit level is the partial exit at +partialTakeAtrMult×ATR (when
  // doubleExit is enabled). Use it for the cost gate as well.
  if (!(targetMovePct > 0) && config.kind === "adaptive") {
    const atr4h = Number((signal.features as { atr4h?: number } | undefined)?.atr4h);
    const de = config.exit.doubleExit;
    if (de?.enabled !== false && atr4h > 0) {
      const mult = Number(de.partialTakeAtrMult) > 0 ? Number(de.partialTakeAtrMult) : 1;
      targetMovePct = ((mult * atr4h) / signal.entry) * 100;
    }
  }
  if (minEdgeMult > 0 && targetMovePct > 0) {
    // Full round-trip cost (fees + slippage on both sides), not just fees:
    // a target that barely covers commissions still loses after execution.
    const minEdgePct = ROUND_TRIP_COST_PCT * minEdgeMult;
    if (targetMovePct < minEdgePct) {
      return {
        approved: false,
        reason: `Цель ${targetMovePct.toFixed(2)}% ниже минимума ${minEdgePct.toFixed(2)}% (комиссии и проскальзывание ×${minEdgeMult})`,
        quoteAmount: 0,
        balance,
        dryRun,
      };
    }
  }

  const ctx = riskContext ?? (await buildRiskContext(env, account, config, dryRun, newsRisk).catch(() => null));

  // Open positions already lock part of the deposit. Count them once for both
  // modes: slots and free balance are derived from the account, not per bot.
  // openRisk mirrors the stop-loss exposure of the open book so a cluster of
  // correlated positions cannot stack unbounded risk on the shared account.
  const openRow = await env.DB.prepare(
    "SELECT COALESCE(SUM(amount * avg_price), 0) AS cost, " +
      "COALESCE(SUM(CASE WHEN stop_loss > 0 AND stop_loss < avg_price THEN amount * (avg_price - stop_loss) ELSE amount * avg_price * 0.02 END), 0) AS risk " +
      "FROM positions WHERE exchange_account_id = ? AND status = 'open' AND amount > 0",
  )
    .bind(account.id)
    .first<{ cost: number; risk: number }>();
  const openCost = Number(openRow?.cost || 0);
  const openRisk = Number(openRow?.risk || 0);

  // Dry-run balance is virtual equity (nothing is deducted on buy), so free
  // balance = equity - locked. Live fetchBalance returns free quote currency;
  // equity adds the cost of the coins already held.
  let equity = balance;
  let available = balance;
  if (dryRun) {
    available = Math.max(0, balance - openCost);
  } else {
    equity = balance + openCost;
    available = balance;
  }

  // The hard stop costs fees and slippage on the way out too: size from the
  // stop distance plus the round-trip cost so a stop-out is at most 1R net.
  const costRate = ROUND_TRIP_COST_PCT / 100;
  const riskPerUnit = stopDistance + signal.entry * costRate;
  const riskAmount = (equity * risk.riskPerTradePct) / 100;
  const qtyByRisk = riskAmount / riskPerUnit;
  const costByRisk = qtyByRisk * signal.entry;
  const maxCost = (equity * risk.maxPositionQuotePct) / 100;

  const regimeFactor = Number.isFinite(sizeFactor) ? Math.max(0, Math.min(1, sizeFactor)) : 1;
  if (regimeFactor <= 0) {
    return {
      approved: false,
      reason: "Режим BTC запрещает новые входы (множитель размера 0)",
      quoteAmount: 0,
      balance: equity,
      dryRun,
    };
  }
  // Dynamic risk: drawdown / losing streak / news lower the size; extreme
  // volatility (wide stop vs price) adds another discount. Nothing here can
  // exceed the configured base risk, except the small confirmed-growth boost.
  const dynamicEnabled = risk.dynamicRisk !== false;
  const dynamicFactor = dynamicEnabled && ctx ? ctx.multiplier : 1;
  const volatilityPct = (stopDistance / signal.entry) * 100;
  const volFactor = volatilityPct > 8 ? 0.6 : volatilityPct > 5 ? 0.8 : 1;
  const factor = regimeFactor * dynamicFactor * volFactor;
  // No refusal on a small multiplier: the minimum-size check below already
  // skips positions that are too tiny, while a hard 0.5 floor deadlocked the
  // bot after a drawdown (drawdown 0.5 × wide-stop 0.8 = 0.4 < 0.5 blocked
  // every entry, so equity could never recover).

  // Target size is independent of the free balance: a signal is either funded
  // in full or skipped, never shrunk to the leftover cash.
  const base = Math.min(costByRisk, maxCost) * factor;
  const minQuote = Math.max(
    Number(risk.minPositionQuote ?? 25),
    maxCost * (Number(risk.minPositionSharePct ?? 25) / 100),
  );
  const reasonParts: string[] = [];
  if (regimeFactor < 1) reasonParts.push(`режим BTC ×${regimeFactor.toFixed(2)}`);
  if (dynamicFactor !== 1) {
    reasonParts.push(
      `динамика ×${dynamicFactor.toFixed(2)}${ctx?.notes.length ? `: ${ctx.notes.join(", ")}` : ""}`,
    );
  }
  if (volFactor < 1) reasonParts.push(`волатильность ×${volFactor} (стоп ${volatilityPct.toFixed(1)}%)`);

  if (base < minQuote) {
    return {
      approved: false,
      reason: `Слишком маленький размер сделки (${base.toFixed(2)} < ${minQuote.toFixed(2)} ${risk.quote})${reasonParts.length ? ` после ${reasonParts.join("; ")}` : ""}`,
      quoteAmount: 0,
      balance: equity,
      dryRun,
    };
  }
  // A small cash shortfall (e.g. free 196 vs target 200 on a 20 % cap) used
  // to reject an otherwise valid signal. Allow a modest shrink (up to 15 %)
  // while staying above the minimum position size; larger gaps still skip.
  let sized = base;
  if (available < base) {
    if (available >= minQuote && available >= base * 0.85) {
      sized = available;
    } else {
      return {
        approved: false,
        reason: `Недостаточно свободного баланса: нужно ${base.toFixed(2)}, свободно ${available.toFixed(2)} из ${equity.toFixed(2)} ${risk.quote}`,
        quoteAmount: 0,
        balance: equity,
        dryRun,
      };
    }
  }

  // Portfolio heat / exposure caps: applied before the order so correlated
  // positions on the same exchange account cannot stack to 100 % of equity.
  // 0 = disabled, and only strategies that opt in (clone configs) are limited.
  const newRisk = base * (stopDistance / signal.entry + costRate);
  const maxTotalRiskPct = Number(risk.maxTotalRiskPct ?? 0);
  if (maxTotalRiskPct > 0) {
    const riskLimit = (equity * maxTotalRiskPct) / 100;
    if (openRisk + newRisk > riskLimit + 1e-9) {
      return {
        approved: false,
        reason: `Портфельный лимит риска: открытый ${openRisk.toFixed(2)} + новый ${newRisk.toFixed(2)} > ${riskLimit.toFixed(2)} ${risk.quote} (${maxTotalRiskPct}% капитала)`,
        quoteAmount: 0,
        balance: equity,
        dryRun,
      };
    }
  }
  const maxTotalExposurePct = Number(risk.maxTotalExposurePct ?? 0);
  if (maxTotalExposurePct > 0) {
    const exposureLimit = (equity * maxTotalExposurePct) / 100;
    if (openCost + sized > exposureLimit + 1e-9) {
      return {
        approved: false,
        reason: `Портфельный лимит экспозиции: открыто ${openCost.toFixed(2)} + новый ${base.toFixed(2)} > ${exposureLimit.toFixed(2)} ${risk.quote} (${maxTotalExposurePct}% капитала)`,
        quoteAmount: 0,
        balance: equity,
        dryRun,
      };
    }
  }

  const quoteAmount = sized;
  return {
    approved: true,
    reason: `Риск ${(riskAmount * factor).toFixed(2)} ${risk.quote}, размер ${quoteAmount.toFixed(2)} ${risk.quote}${reasonParts.length ? ` (${reasonParts.join("; ")})` : ""}`,
    quoteAmount: round(quoteAmount, 2),
    balance: equity,
    dryRun,
  };
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
