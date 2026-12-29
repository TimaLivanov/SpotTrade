import type { Env } from "./types";

/**
 * Execution journal for limit orders: entry fill rate, take-profit limit
 * fills/fallbacks and realized slippage. It is diagnostic only and never
 * throws into the trading cycle.
 */

export interface ExecutionRecord {
  bot_id?: number | null;
  exchange_account_id?: number | null;
  symbol: string;
  side: "buy" | "sell";
  purpose: "entry" | "take_profit" | "take_profit_fallback" | "exit";
  order_type: "limit" | "market";
  mode: "dry" | "live";
  status: "filled" | "partial" | "unfilled" | "fallback_market" | "error";
  requested_quote?: number | null;
  filled_quote?: number | null;
  limit_price?: number | null;
  fill_price?: number | null;
  fee?: number | null;
  order_id?: string | null;
  reason?: string | null;
}

function num(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

export async function recordExecution(env: Env, rec: ExecutionRecord): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO order_executions
         (bot_id, exchange_account_id, symbol, side, purpose, order_type, mode, status,
          requested_quote, filled_quote, limit_price, fill_price, fee, order_id, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        rec.bot_id ?? null,
        rec.exchange_account_id ?? null,
        rec.symbol,
        rec.side,
        rec.purpose,
        rec.order_type,
        rec.mode,
        rec.status,
        rec.requested_quote ?? null,
        rec.filled_quote ?? null,
        rec.limit_price ?? null,
        rec.fill_price ?? null,
        rec.fee ?? null,
        rec.order_id ?? null,
        rec.reason ? rec.reason.slice(0, 300) : null,
      )
      .run();
  } catch {
    // Diagnostics must never break an order or the trading cycle.
  }
}

export interface ExecutionGroup {
  mode: string;
  purpose: string;
  order_type: string;
  attempts: number;
  filled: number;
  partial: number;
  unfilled: number;
  errors: number;
  fill_rate: number | null;
  avg_slippage_pct: number | null;
  requested_quote: number;
  filled_quote: number;
}

export interface ExecutionStats {
  groups: ExecutionGroup[];
  /** Live limit entry fill rate (%; null until the first live limit entry). */
  live_entry_fill_rate: number | null;
  live_entry_attempts: number;
  /** Live take-profit limit fill rate and market fallbacks. */
  live_tp_limit_fill_rate: number | null;
  live_tp_limit_attempts: number;
  live_tp_fallbacks: number;
  /** Dry-run limit entries (demo model, 100 % fill). */
  dry_entry_attempts: number;
  recent: Array<Record<string, unknown>>;
}

export async function executionStats(env: Env): Promise<ExecutionStats> {
  try {
    const { results } = await env.DB.prepare(
      `SELECT mode, purpose, order_type, status, requested_quote, filled_quote,
              limit_price, fill_price
         FROM order_executions
        ORDER BY id DESC LIMIT 5000`,
    ).all<any>();
    const rows = results || [];
    const map = new Map<string, {
      mode: string;
      purpose: string;
      order_type: string;
      attempts: number;
      filled: number;
      partial: number;
      unfilled: number;
      errors: number;
      slipSum: number;
      slipN: number;
      requested: number;
      filledQuote: number;
    }>();
    for (const r of rows) {
      const key = `${r.mode}|${r.purpose}|${r.order_type}`;
      let g = map.get(key);
      if (!g) {
        g = {
          mode: String(r.mode || ""),
          purpose: String(r.purpose || ""),
          order_type: String(r.order_type || ""),
          attempts: 0,
          filled: 0,
          partial: 0,
          unfilled: 0,
          errors: 0,
          slipSum: 0,
          slipN: 0,
          requested: 0,
          filledQuote: 0,
        };
        map.set(key, g);
      }
      g.attempts += 1;
      if (r.status === "filled") g.filled += 1;
      else if (r.status === "partial") g.partial += 1;
      else if (r.status === "unfilled") g.unfilled += 1;
      else if (r.status === "error") g.errors += 1;
      g.requested += Number(r.requested_quote || 0);
      g.filledQuote += Number(r.filled_quote || 0);
      const limit = num(r.limit_price);
      const fill = num(r.fill_price);
      if (limit && fill && limit > 0) {
        const sideSign = r.side === "buy" ? -1 : 1;
        // Positive = worse than the limit for the bot (buy above / sell below).
        g.slipSum += sideSign * ((fill - limit) / limit) * 100;
        g.slipN += 1;
      }
    }
    const groups: ExecutionGroup[] = Array.from(map.values()).map((g) => {
      const ok = g.filled + g.partial;
      return {
        mode: g.mode,
        purpose: g.purpose,
        order_type: g.order_type,
        attempts: g.attempts,
        filled: g.filled,
        partial: g.partial,
        unfilled: g.unfilled,
        errors: g.errors,
        fill_rate: g.attempts ? Math.round((ok / g.attempts) * 1000) / 10 : null,
        avg_slippage_pct: g.slipN ? round2(g.slipSum / g.slipN) : null,
        requested_quote: round2(g.requested),
        filled_quote: round2(g.filledQuote),
      };
    });
    const find = (mode: string, purpose: string, orderType: string) =>
      groups.find((g) => g.mode === mode && g.purpose === purpose && g.order_type === orderType);
    const liveEntry = find("live", "entry", "limit");
    const liveTp = find("live", "take_profit", "limit");
    const liveTpFallback = find("live", "take_profit_fallback", "market");
    const dryEntry = find("dry", "entry", "limit");
    const { results: recentRows } = await env.DB.prepare(
      "SELECT * FROM order_executions ORDER BY id DESC LIMIT 50",
    ).all<any>();
    return {
      groups,
      live_entry_fill_rate: liveEntry?.fill_rate ?? null,
      live_entry_attempts: liveEntry?.attempts ?? 0,
      live_tp_limit_fill_rate: liveTp?.fill_rate ?? null,
      live_tp_limit_attempts: liveTp?.attempts ?? 0,
      live_tp_fallbacks: liveTpFallback?.attempts ?? 0,
      dry_entry_attempts: dryEntry?.attempts ?? 0,
      recent: recentRows || [],
    };
  } catch {
    return {
      groups: [],
      live_entry_fill_rate: null,
      live_entry_attempts: 0,
      live_tp_limit_fill_rate: null,
      live_tp_limit_attempts: 0,
      live_tp_fallbacks: 0,
      dry_entry_attempts: 0,
      recent: [],
    };
  }
}
