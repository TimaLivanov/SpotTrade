import { toCanonicalSymbol } from "./exchanges";
import type { Candle } from "./types";

/**
 * Correlated-entry protection shared by ALL bots on one exchange account.
 *
 * Two layers:
 *  1. Static sector groups of well-known correlated coins (majors, L1, L2,
 *     memes, DeFi, AI, exchange tokens, payments, gaming) — deterministic and
 *     always available, even when candles are missing.
 *  2. Dynamic price correlation from the 1h candles already loaded by the
 *     trading cycle: Pearson correlation of hourly returns over the last 72
 *     bars; r >= CORRELATION_THRESHOLD (0.70) counts as correlated. This
 *     catches coins outside the static list (new listings, renamed tickers).
 *
 * Same base asset is always correlated (one coin = one position per account).
 */

export const CORRELATION_THRESHOLD = 0.7;
export const CORRELATION_LOOKBACK_BARS = 72;
export const CORRELATION_MIN_BARS = 24;

export const CORRELATION_GROUPS: Record<string, string[]> = {
  majors: ["BTC", "ETH"],
  l1: [
    "SOL", "AVAX", "ADA", "DOT", "NEAR", "ATOM", "TON", "SUI", "APT", "SEI", "TRX",
    "ALGO", "EOS", "FTM", "S", "INJ", "KAS", "ICP", "HBAR", "VET", "FIL", "STX", "TIA",
    "ROSE", "KAVA", "CELO", "ONE", "QTUM", "WAVES", "ZIL", "IOTA", "NEO", "ONT",
  ],
  l2: ["MATIC", "POL", "ARB", "OP", "IMX", "STRK", "MANTA", "METIS", "ZK", "BLAST", "LINEA", "SCR", "TAIKO"],
  meme: [
    "DOGE", "SHIB", "PEPE", "WIF", "BONK", "FLOKI", "ORDI", "MEME", "TRUMP", "BRETT",
    "POPCAT", "MEW", "TURBO", "BOME", "SLERF", "PNUT", "NEIRO", "DOGS", "NOT", "CATI",
    "HMSTR", "1000SATS", "SATS", "RATS",
  ],
  defi: [
    "UNI", "AAVE", "LINK", "MKR", "LDO", "CRV", "SUSHI", "COMP", "SNX", "RUNE", "CAKE",
    "PENDLE", "JUP", "RAY", "DYDX", "1INCH", "BAL", "YFI", "GMX", "GNS", "ENA", "ETHFI",
    "EIGEN", "ONDO", "W",
  ],
  ai: [
    "FET", "RENDER", "TAO", "WLD", "ARKM", "AGIX", "OCEAN", "NMR", "GRT", "THETA",
    "VIRTUAL", "AIXBT", "GRIFFAIN", "COOKIE", "ARC",
  ],
  exchange: ["BNB", "OKB", "CRO", "KCS", "GT", "BGB", "LEO", "FTT"],
  payments: ["XRP", "XLM", "LTC", "BCH", "ETC", "BSV", "DGB"],
  privacy: ["XMR", "ZEC", "DASH", "SCRT"],
  gaming: ["AXS", "SAND", "MANA", "GALA", "ENJ", "APE", "GMT", "PIXEL", "GODS", "YGG", "ILV", "MAGIC"],
};

const BASE_TO_GROUP = new Map<string, string>();
for (const [group, coins] of Object.entries(CORRELATION_GROUPS)) {
  for (const coin of coins) {
    if (!BASE_TO_GROUP.has(coin)) BASE_TO_GROUP.set(coin, group);
  }
}

/** Base asset of a symbol ("BTC/USDT", "btcusdt", "BTC-USDT" → "BTC"). */
export function baseAsset(symbol: string): string {
  const canonical = toCanonicalSymbol(String(symbol || ""));
  return (canonical.split("/")[0] || canonical).toUpperCase();
}

/** Static correlation group; unknown coins get their own group "coin:<BASE>". */
export function correlationGroup(symbol: string): string {
  const base = baseAsset(symbol);
  return BASE_TO_GROUP.get(base) ?? `coin:${base}`;
}

/** True when the group is a real sector group (not a single unknown coin). */
export function isKnownGroup(group: string): boolean {
  return !group.startsWith("coin:");
}

/**
 * Pearson correlation of 1h returns on aligned bar timestamps.
 * Returns null when there is not enough overlapping history.
 */
export function priceCorrelation(a: Candle[], b: Candle[], bars = CORRELATION_LOOKBACK_BARS): number | null {
  if (!a?.length || !b?.length) return null;
  const bByTs = new Map<number, number>();
  for (const c of b) bByTs.set(c.ts, c.close);
  const pairs: Array<[number, number]> = [];
  for (const c of a.slice(-bars)) {
    const bc = bByTs.get(c.ts);
    if (bc != null && c.close > 0 && bc > 0) pairs.push([c.close, bc]);
  }
  if (pairs.length < CORRELATION_MIN_BARS) return null;
  const ra: number[] = [];
  const rb: number[] = [];
  for (let i = 1; i < pairs.length; i += 1) {
    ra.push((pairs[i][0] - pairs[i - 1][0]) / pairs[i - 1][0]);
    rb.push((pairs[i][1] - pairs[i - 1][1]) / pairs[i - 1][1]);
  }
  const n = ra.length;
  if (n < CORRELATION_MIN_BARS - 1) return null;
  const meanA = ra.reduce((s, v) => s + v, 0) / n;
  const meanB = rb.reduce((s, v) => s + v, 0) / n;
  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < n; i += 1) {
    const da = ra[i] - meanA;
    const db = rb[i] - meanB;
    cov += da * db;
    varA += da * da;
    varB += db * db;
  }
  if (varA <= 0 || varB <= 0) return null;
  return cov / Math.sqrt(varA * varB);
}

export interface CorrelationMatch {
  correlated: boolean;
  /** Human-readable reason: static group name or "r=0.84". */
  detail: string;
}

/**
 * Are two symbols correlated? Same base asset, same static sector group, or
 * dynamic 1h-return correlation >= threshold (when candles are available).
 */
export function checkCorrelation(
  symbolA: string,
  symbolB: string,
  candlesA?: Candle[] | null,
  candlesB?: Candle[] | null,
  threshold = CORRELATION_THRESHOLD,
): CorrelationMatch {
  const baseA = baseAsset(symbolA);
  const baseB = baseAsset(symbolB);
  if (baseA === baseB) return { correlated: true, detail: `та же монета ${baseA}` };
  const groupA = correlationGroup(symbolA);
  const groupB = correlationGroup(symbolB);
  if (groupA === groupB && isKnownGroup(groupA)) {
    return { correlated: true, detail: `группа ${groupA}` };
  }
  if (candlesA?.length && candlesB?.length) {
    const r = priceCorrelation(candlesA, candlesB);
    if (r != null && r >= threshold) {
      return { correlated: true, detail: `корр. r=${r.toFixed(2)}` };
    }
  }
  return { correlated: false, detail: "" };
}
