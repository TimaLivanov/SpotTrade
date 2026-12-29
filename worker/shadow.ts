import { ROUND_TRIP_FEE_PCT } from "./costs";
import { fetchCandles, subrequestBudgetLeft, toCanonicalSymbol } from "./exchanges";
import type { Candle, Env } from "./types";

/**
 * Shadow trades: every signal the bot rejected (AI hold/sell, risk filter,
 * execution skip, chase guard) becomes a virtual spot position with the
 * signal's own entry, stop-loss and take-profit. It costs zero exchange
 * requests and shows whether rejected setups would have made or lost money.
 *
 * Evaluation uses the 1h candles the trading cycle already fetched for the
 * bots (no extra external requests): the first touch of TP/SL after the
 * signal closes the virtual trade (same-bar TP+SL counts as SL — conservative),
 * otherwise it is closed at market after SHADOW_TIMEOUT_HOURS. PnL is net of
 * the round-trip taker fee; pnl_usdt is per 100 USDT of virtual notional.
 */

export const SHADOW_NOTIONAL_QUOTE = 100;
export const SHADOW_TIMEOUT_HOURS = 48;
const BAR_MS = 3_600_000;
/** A signal created deeper than this into a bar does not use that bar's high/low. */
const PARTIAL_BAR_GRACE_MS = 300_000;

export interface ShadowSyncResult {
  opened: number;
  updated: number;
  closed: number;
}

function parseDbTime(value: unknown): number {
  const text = String(value || "").trim();
  if (!text) return NaN;
  const iso = text.includes("T") ? text : text.replace(" ", "T") + "Z";
  return Date.parse(iso);
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * Open shadow trades for rejected signals that do not have one yet, then
 * mark-to-market or close every open shadow trade using the cycle's candles.
 */
export async function syncShadowTrades(env: Env, market: Map<string, Candle[]>): Promise<ShadowSyncResult> {
  const feePct = ROUND_TRIP_FEE_PCT;
  const inserted = await env.DB.prepare(
    `INSERT OR IGNORE INTO shadow_trades
       (signal_id, bot_id, strategy_id, symbol, side, entry, stop_loss, take_profit, status, reason,
        opened_at, expires_at, fee_pct)
     SELECT s.id, s.bot_id, s.strategy_id, s.symbol, COALESCE(s.side, 'buy'), s.entry, s.stop_loss, s.take_profit,
            'open', COALESCE(NULLIF(s.decision, ''), NULLIF(s.reason, ''), 'rejected'),
            COALESCE(s.created_at, CURRENT_TIMESTAMP),
            datetime(COALESCE(s.created_at, CURRENT_TIMESTAMP), '+${SHADOW_TIMEOUT_HOURS} hours'),
            ?
       FROM signals s
       LEFT JOIN shadow_trades st ON st.signal_id = s.id
      WHERE st.id IS NULL
        AND s.status = 'rejected'
        AND s.entry IS NOT NULL AND s.entry > 0
        AND s.stop_loss IS NOT NULL AND s.stop_loss > 0
        AND s.take_profit IS NOT NULL AND s.take_profit > 0
        AND s.created_at >= datetime('now', '-72 hours')
      ORDER BY s.id
      LIMIT 300`,
  )
    .bind(feePct)
    .run();
  const opened = Number(inserted.meta?.changes ?? 0);

  // 1h candles by canonical symbol, shared across bots.
  const bySymbol = new Map<string, Candle[]>();
  for (const [key, data] of market) {
    const parts = key.split("|");
    const symbol = parts[1];
    const timeframe = parts[2];
    if (timeframe !== "1h" || !symbol || !data?.length) continue;
    if (!bySymbol.has(symbol)) bySymbol.set(symbol, data);
  }

  const { results } = await env.DB.prepare(
    "SELECT * FROM shadow_trades WHERE status = 'open' ORDER BY id LIMIT 300",
  ).all<any>();
  let updated = 0;
  let closed = 0;
  const tried = new Set<string>();
  for (const row of results || []) {
    const symbol = toCanonicalSymbol(String(row.symbol));
    let candles = bySymbol.get(symbol) ?? bySymbol.get(String(row.symbol));
    if (!candles && !tried.has(symbol) && subrequestBudgetLeft() >= 12) {
      // Symbol left the running bots' lists (or the bot is stopped): fetch
      // cached 1h bars so the virtual position still reaches its SL/TP/timeout.
      tried.add(symbol);
      try {
        candles = await fetchCandles(env, "okx", symbol, "1h", 72);
        if (candles?.length) bySymbol.set(symbol, candles);
      } catch {
        candles = undefined;
      }
    }
    if (!candles || !candles.length) continue;
    const entry = Number(row.entry);
    if (!Number.isFinite(entry) || entry <= 0) continue;
    const sl = row.stop_loss != null ? Number(row.stop_loss) : null;
    const tp = row.take_profit != null ? Number(row.take_profit) : null;
    const openedMs = parseDbTime(row.opened_at ?? row.created_at);
    if (!Number.isFinite(openedMs)) continue;
    const expiresMs = Number.isFinite(parseDbTime(row.expires_at))
      ? parseDbTime(row.expires_at)
      : openedMs + SHADOW_TIMEOUT_HOURS * BAR_MS;
    const after = candles.filter((c) => c.ts + BAR_MS > openedMs);
    if (!after.length) continue;

    let mfe = 0;
    let mae = 0;
    const mark = (price: number) => {
      const pct = ((price - entry) / entry) * 100;
      if (pct > mfe) mfe = pct;
      if (pct < mae) mae = pct;
    };
    let exitPrice: number | null = null;
    let exitReason: string | null = null;
    for (const c of after) {
      // Entry bar: if the signal fired mid-bar, its earlier high/low happened
      // before the entry — only the close is used from that bar.
      const partial = c.ts < openedMs - PARTIAL_BAR_GRACE_MS;
      const hi = partial ? c.close : c.high;
      const lo = partial ? c.close : c.low;
      mark(hi);
      mark(lo);
      const hitTp = tp != null && hi >= tp;
      const hitSl = sl != null && lo <= sl;
      if (hitTp && hitSl) {
        exitReason = "sl";
        exitPrice = sl;
        break;
      }
      if (hitSl) {
        exitReason = "sl";
        exitPrice = sl;
        break;
      }
      if (hitTp) {
        exitReason = "tp";
        exitPrice = tp;
        break;
      }
    }
    const lastPrice = after[after.length - 1].close;
    if (!exitReason) {
      mark(lastPrice);
      if (Date.now() >= expiresMs) {
        exitReason = "timeout";
        exitPrice = lastPrice;
      }
    }
    const lastPnl = exitPrice != null ? ((exitPrice - entry) / entry) * 100 : ((lastPrice - entry) / entry) * 100;
    if (exitReason && exitPrice != null) {
      const net = round2(lastPnl - Number(row.fee_pct ?? feePct));
      await env.DB.prepare(
        `UPDATE shadow_trades
            SET status = 'closed', closed_at = CURRENT_TIMESTAMP, exit_price = ?, exit_reason = ?,
                pnl_pct = ?, net_pnl_pct = ?, pnl_usdt = ?,
                max_favorable_pct = ?, max_adverse_pct = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
      )
        .bind(
          exitPrice,
          exitReason,
          round2(lastPnl),
          net,
          round2((net / 100) * SHADOW_NOTIONAL_QUOTE),
          round2(mfe),
          round2(mae),
          row.id,
        )
        .run();
      closed += 1;
    } else {
      await env.DB.prepare(
        `UPDATE shadow_trades
            SET pnl_pct = ?, net_pnl_pct = ?, pnl_usdt = ?,
                max_favorable_pct = ?, max_adverse_pct = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
      )
        .bind(
          round2(lastPnl),
          round2(lastPnl - Number(row.fee_pct ?? feePct)),
          round2(((lastPnl - Number(row.fee_pct ?? feePct)) / 100) * SHADOW_NOTIONAL_QUOTE),
          round2(mfe),
          round2(mae),
          row.id,
        )
        .run();
      updated += 1;
    }
  }
  return { opened, updated, closed };
}

export interface ShadowTradeStats {
  total: number;
  open: number;
  closed: number;
  wins: number;
  losses: number;
  winrate: number | null;
  avg_pnl_pct: number | null;
  total_pnl_usdt: number | null;
  avg_win_pct: number | null;
  avg_loss_pct: number | null;
  profit_factor: number | null;
  tp: number;
  sl: number;
  timeout: number;
  open_avg_pnl_pct: number | null;
}

export async function shadowTradeStats(env: Env): Promise<ShadowTradeStats> {
  const { results } = await env.DB.prepare(
    "SELECT status, exit_reason, net_pnl_pct, pnl_usdt FROM shadow_trades",
  ).all<any>();
  const rows = results || [];
  const closedRows = rows.filter((r) => r.status === "closed");
  const openRows = rows.filter((r) => r.status === "open");
  const nets = closedRows.map((r) => Number(r.net_pnl_pct)).filter((v) => Number.isFinite(v));
  const wins = nets.filter((v) => v > 0);
  const losses = nets.filter((v) => v <= 0);
  const avg = (list: number[]) =>
    list.length ? Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 100) / 100 : null;
  const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
  const grossWin = sum(wins);
  const grossLoss = Math.abs(sum(losses));
  const openPnl = openRows
    .map((r) => (r.net_pnl_pct == null ? null : Number(r.net_pnl_pct)))
    .filter((v): v is number => v != null && Number.isFinite(v));
  const totalPnl = closedRows.reduce((acc, r) => acc + Number(r.pnl_usdt || 0), 0);
  const countReason = (name: string) => closedRows.filter((r) => r.exit_reason === name).length;
  return {
    total: rows.length,
    open: openRows.length,
    closed: closedRows.length,
    wins: wins.length,
    losses: losses.length,
    winrate: nets.length ? Math.round((wins.length / nets.length) * 1000) / 10 : null,
    avg_pnl_pct: avg(nets),
    total_pnl_usdt: closedRows.length ? Math.round(totalPnl * 100) / 100 : null,
    avg_win_pct: avg(wins),
    avg_loss_pct: avg(losses),
    profit_factor: grossLoss > 0 ? Math.round((grossWin / grossLoss) * 100) / 100 : null,
    tp: countReason("tp"),
    sl: countReason("sl"),
    timeout: countReason("timeout"),
    open_avg_pnl_pct: avg(openPnl),
  };
}

/** Recent closed shadow trades for the analyzeBot payload. */
export async function shadowTradeExamples(env: Env, limit = 10): Promise<Array<Record<string, unknown>>> {
  try {
    const { results } = await env.DB.prepare(
      `SELECT symbol, side, entry, stop_loss, take_profit, exit_price, exit_reason,
              pnl_pct, net_pnl_pct, pnl_usdt, max_favorable_pct, max_adverse_pct,
              reason, opened_at, closed_at
         FROM shadow_trades
        WHERE status = 'closed'
        ORDER BY closed_at DESC LIMIT ?`,
    )
      .bind(limit)
      .all<any>();
    return (results || []).map((r) => ({
      symbol: r.symbol,
      entry: r.entry == null ? null : Number(r.entry),
      stop_loss: r.stop_loss == null ? null : Number(r.stop_loss),
      take_profit: r.take_profit == null ? null : Number(r.take_profit),
      exit_price: r.exit_price == null ? null : Number(r.exit_price),
      exit_reason: r.exit_reason,
      pnl_pct: r.pnl_pct == null ? null : Number(r.pnl_pct),
      net_pnl_pct: r.net_pnl_pct == null ? null : Number(r.net_pnl_pct),
      pnl_usdt: r.pnl_usdt == null ? null : Number(r.pnl_usdt),
      max_favorable_pct: r.max_favorable_pct == null ? null : Number(r.max_favorable_pct),
      max_adverse_pct: r.max_adverse_pct == null ? null : Number(r.max_adverse_pct),
      reason: r.reason ? String(r.reason).slice(0, 160) : null,
      opened_at: r.opened_at,
      closed_at: r.closed_at,
    }));
  } catch {
    return [];
  }
}
