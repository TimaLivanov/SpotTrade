import { decryptSecret, hmacSha256Base64, hmacSha256Hex } from "./crypto";
import type { Candle, Env, ExchangeAccount } from "./types";

export const EXCHANGES = ["binance", "bybit", "okx"] as const;
export type ExchangeId = (typeof EXCHANGES)[number];

/**
 * Public market data (candles, tickers, prices, instrument list) is read from
 * these venues, in order. OKX has no geo-block for Cloudflare egress IPs, but
 * it rate-limits the SHARED IP (50011) whenever other workers on it are busy —
 * then Bybit, which is reachable but geo-restricts a few pairs, takes over.
 * Binance is geo-blocked outright and is not in the chain at all.
 *
 * Every source failure is remembered for a short cooldown so the rest of a
 * 25-pair engine cycle fails fast to the next source instead of paying for the
 * same refusal 25 times (the free plan allows ~50 requests per invocation).
 *
 * This is DATA only. Orders, balances and signing still go to the account's
 * own exchange.
 */
export const DATA_SOURCES = ["okx", "bybit", "mexc"] as const;
export type DataSource = (typeof DATA_SOURCES)[number];
/** The venue data is read from first. */
export const MARKET_DATA_EXCHANGE: DataSource = DATA_SOURCES[0];

const SOURCE_COOLDOWN_MS: Record<string, number> = {
  okx: 30_000, // rate limit on the shared IP: skip OKX for the rest of the cycle
  bybit: 10 * 60_000, // geo-block page: skip Bybit for 10 minutes
  mexc: 60_000, // brief WAF hiccups: skip MEXC for a minute
};
const sourceCooldown = new Map<string, { until: number; reason: string }>();

/**
 * Fail-fast errors (no request was made) carry this marker so they are never
 * mistaken for a fresh refusal and never extend a pause. Before this marker
 * existed the "50011" in the fail-fast text re-armed the OKX pause on every
 * symbol, so one rate-limit hit blinded the whole cycle.
 */
const COOLDOWN_MARK = "в паузе";

export function isCooldownError(message: string): boolean {
  return message.includes(COOLDOWN_MARK);
}

function sourceAvailable(source: string): boolean {
  return (sourceCooldown.get(source)?.until ?? 0) <= Date.now();
}

function pauseSource(source: string, ms: number, reason: string): void {
  sourceCooldown.set(source, { until: Date.now() + ms, reason });
  // Remember what actually triggered it: the engine logs this once per cycle
  // so a recurring pause can be traced to the exact response that caused it.
  lastPauseTrigger = { source, reason, detail: pauseTriggerDetail, at: Date.now() };
}
let pauseTriggerDetail = "";
let lastPauseTrigger: { source: string; reason: string; detail: string; at: number } | null = null;

/** What armed the most recent pause (for the event log). */
export function pauseTrigger(): { source: string; reason: string; detail: string; at: number } | null {
  return lastPauseTrigger;
}

function noteSourceFailure(source: string, message: string): void {
  if (isCooldownError(message)) return; // nothing was asked, nothing to learn
  pauseTriggerDetail = message.slice(0, 300);
  if (/50011|Too Many Requests|429/.test(message)) {
    pauseSource("okx", SOURCE_COOLDOWN_MS.okx, "лимит запросов OKX (50011)");
    return;
  }
  // A real geo-block page (CloudFront error document / explicit country text)
  // is per-IP and persistent: the whole venue is useless from here for a while.
  // An empty kline list is per-pair and is NOT a reason to shun the venue.
  if (/restricted location|block access from your country|403 ERROR|CloudFront/i.test(message)) {
    pauseSource(source, SOURCE_COOLDOWN_MS[source] ?? 60_000, "гео-блок или недоступность");
    return;
  }
  // Any other HTML body is a WAF challenge or a maintenance page: it clears on
  // its own, so a short pause is enough. Ten minutes here left every bot blind
  // while the venue was answering normally.
  if (/HTML вместо JSON|\[HTML\]/i.test(message)) {
    pauseSource(source, 2 * 60_000, "временная HTML-страница вместо JSON");
    return;
  }
  // A bare 403 with a JSON body is Bybit's WAF bouncing the shared Cloudflare
  // IP for a moment — not a geo-block. A short pause lets it clear.
  if (/HTTP 403/.test(message)) {
    pauseSource(source, 60_000, "временный отказ (403)");
  }
}

function fmtMs(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  return seconds >= 90 ? `${Math.ceil(seconds / 60)} мин` : `${seconds} с`;
}

/** Human message when every venue is paused, else null. The engine uses it to stop asking. */
export function allSourcesPaused(): string | null {
  const now = Date.now();
  const paused = DATA_SOURCES.map((s) => ({ s, cd: sourceCooldown.get(s) })).filter(
    (x): x is { s: string; cd: { until: number; reason: string } } => Boolean(x.cd && x.cd.until > now),
  );
  if (paused.length < DATA_SOURCES.length) return null;
  return `Источники данных в паузе (${paused
    .map((x) => `${x.s}: ${x.cd.reason}, ещё ${fmtMs(x.cd.until - now)}`)
    .join("; ")}). Опрос пропущен до восстановления.`;
}

/** Diagnostics for /api/v1/health/sources: which venues are in cooldown and why. */
export function dataSourceState(): Record<string, { available: boolean; cooldown_ms_left: number; reason: string | null }> {
  const now = Date.now();
  return Object.fromEntries(
    DATA_SOURCES.map((s) => {
      const cd = sourceCooldown.get(s);
      const left = cd ? Math.max(0, cd.until - now) : 0;
      return [s, { available: left === 0, cooldown_ms_left: left, reason: left > 0 ? cd?.reason ?? null : null }];
    }),
  );
}

/**
 * Try each data source in turn and return the first success together with the
 * venue that produced it. Paused venues are skipped with a note; when every
 * venue fails the message lists them all, e.g.
 * "okx: 50011: … | bybit: в паузе ещё 8 мин (гео-блок или недоступность)".
 *
 * `noteFailures` is off for the pair catalog (tradablePairs): that request is
 * not market data, and a single HTML page from a WAF must not blind every
 * candle fetch for ten minutes. Candle and price calls still arm the pauses.
 */
async function fromDataSource<T>(
  what: string,
  attempt: (source: string) => Promise<T>,
  noteFailures = true,
): Promise<{ source: string; value: T }> {
  const failures: string[] = [];
  const now = Date.now();
  for (const source of DATA_SOURCES) {
    const cd = sourceCooldown.get(source);
    if (cd && cd.until > now) {
      failures.push(`${source}: в паузе ещё ${fmtMs(cd.until - now)} (${cd.reason})`);
      continue;
    }
    try {
      return { source, value: await attempt(source) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (noteFailures) noteSourceFailure(source, message);
      failures.push(`${source}: ${message}`);
    }
  }
  const paused = allSourcesPaused();
  throw new Error(`${what}: ${paused ?? failures.join(" | ")}`.slice(0, 1200));
}

const TIMEFRAMES: Record<string, Record<string, string>> = {
  bybit: { "1m": "1", "5m": "5", "15m": "15", "1h": "60", "4h": "240", "1d": "D" },
  binance: { "1m": "1m", "5m": "5m", "15m": "15m", "1h": "1h", "4h": "4h", "1d": "1d" },
  mexc: { "1m": "1m", "5m": "5m", "15m": "15m", "1h": "60m", "4h": "4h", "1d": "1d" },
  okx: { "1m": "1m", "5m": "5m", "15m": "15m", "1h": "1H", "4h": "4H", "1d": "1D" },
};

const TIMEFRAME_MS: Record<string, number> = {
  "1m": 60_000,
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "4h": 4 * 60 * 60_000,
  "1d": 24 * 60 * 60_000,
};

const SYMBOL_ALIASES: Record<string, string> = {
  TRON: "TRX",
  BITCOIN: "BTC",
  ETHEREUM: "ETH",
  SOLANA: "SOL",
  RIPPLE: "XRP",
  DOGECOIN: "DOGE",
  CARDANO: "ADA",
  AVALANCHE: "AVAX",
  CHAINLINK: "LINK",
  POLKADOT: "DOT",
  LITECOIN: "LTC",
  SHIBAINU: "SHIB",
  SHIBA: "SHIB",
  BINANCECOIN: "BNB",
  STELLAR: "XLM",
  MONERO: "XMR",
  NEARPROTOCOL: "NEAR",
  COSMOS: "ATOM",
  UNISWAP: "UNI",
  APTOS: "APT",
  ARBITRUM: "ARB",
  OPTIMISM: "OP",
  TONCOIN: "TON",
  FETCHAI: "FET",
};

/** Makes "trx-usdt", "TRXUSDT" and "TRON/USDT" all resolve to the same ticker. */
export function toCanonicalSymbol(symbol: string): string {
  const clean = symbol.toUpperCase().replace(/\s+/g, "").replace(/[-_]/g, "/");
  let pair = clean;
  if (!clean.includes("/")) {
    const match = clean.match(/^([A-Z0-9]{2,12})(USDT|USDC|BUSD|BTC|ETH|USD)$/);
    pair = match ? `${match[1]}/${match[2]}` : clean;
  }
  const [base, quote] = pair.split("/");
  if (!base || !quote) return pair;
  return `${SYMBOL_ALIASES[base] || base}/${quote}`;
}

export function toExchangeSymbol(exchange: string, symbol: string): string {
  const [base, quote] = toCanonicalSymbol(symbol).split("/");
  if (!base) return symbol.toUpperCase();
  if (exchange === "okx") return `${base}-${quote || "USDT"}`;
  return `${base}${quote || "USDT"}`;
}

export function baseUrl(exchange: string, testnet: boolean): string {
  if (exchange === "bybit") return testnet ? "https://api-testnet.bybit.com" : "https://api.bybit.com";
  if (exchange === "binance") return testnet ? "https://testnet.binance.vision" : "https://api.binance.com";
  if (exchange === "okx") return "https://www.okx.com";
  throw new Error(`Unsupported exchange ${exchange}`);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Space out external requests: OKX allows ~20 market-data calls per 2 seconds per
// IP, and Cloudflare's egress IPs are shared, so bursts beyond ~5 req/s get 50011.
const MIN_REQUEST_GAP_MS = 200;
let lastRequestAt = 0;

/**
 * OKX call, fail-fast while OKX is cooling down (see noteSourceFailure). The
 * cooldown is set by fromDataSource; here we only avoid spending a request we
 * already know will be refused.
 */
async function fetchOkx(url: string, timeoutMs: number, ignoreCooldown = false): Promise<any> {
  if (!ignoreCooldown && !sourceAvailable("okx")) {
    const cd = sourceCooldown.get("okx");
    throw new Error(
      `OKX в паузе ещё ${fmtMs((cd?.until ?? 0) - Date.now())} (${cd?.reason ?? "лимит запросов"}) — берём данные из другого источника`,
    );
  }
  const data = await fetchJson(url, undefined, timeoutMs);
  if (data?.code === "50011") {
    // The OKX limit is a 2-second window on a SHARED egress IP, so a single
    // 1.5 s wait usually clears it. Pausing the venue for 30 s on the first
    // refusal used to blind the whole cycle — one symbol killed the other 34.
    await sleep(1500);
    const retry = await fetchJson(url, undefined, timeoutMs);
    if (retry?.code === "50011") throw new Error(`50011: ${retry.msg}`);
    return retry;
  }
  return data;
}

export async function fetchJson(url: string, init?: RequestInit, timeoutMs = 20000): Promise<any> {
  const wait = lastRequestAt + MIN_REQUEST_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  subrequestCount += 1;
  tally(url);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      const source = exchangeOf(url);
      if (/^\s*</.test(text)) {
        throw new Error(`${source} вернул HTML вместо JSON (гео-блок или недоступность)`);
      }
      throw new Error(`Некорректный ответ ${source}: ${text.slice(0, 400)}`);
    }
    if (!response.ok) {
      const source = exchangeOf(url);
      const body = exchangeError(source, data);
      // Keep the response shape in the message so the cooldown logic can tell a
      // WAF HTML page (short pause) from a JSON refusal (per-request).
      const shape = /^\s*</.test(text) ? "HTML" : data ? "JSON" : "empty";
      throw new Error(`${body || `HTTP ${response.status}`}${body ? "" : ` [${shape}]`}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function exchangeOf(url: string): string {
  if (url.includes("bybit") || url.includes("bytick")) return "bybit";
  if (url.includes("okx")) return "okx";
  if (url.includes("mexc")) return "mexc";
  return "binance";
}

function exchangeError(exchange: string, data: any): string {
  if (!data) return "";
  if (exchange === "bybit") return data.retMsg && data.retCode !== 0 ? `${data.retCode}: ${data.retMsg}` : "";
  if (exchange === "okx") return data.msg ? `${data.code}: ${data.msg}` : "";
  return data.msg ? `${data.code}: ${data.msg}` : "";
}

export interface Ticker {
  symbol: string;
  base: string;
  quote: string;
  price: number;
  change24h: number;
  high24h: number;
  low24h: number;
  volumeQuote24h: number;
}

export interface Credentials {
  apiKey: string;
  apiSecret: string;
  passphrase: string;
}

function decryptLegacyOrEmpty(value: unknown, env: Env): Promise<string> {
  const text = typeof value === "string" ? value : "";
  if (!text) return Promise.resolve("");
  // Rows created by older builds stored the ciphertext in the legacy column.
  if (text.includes(".")) {
    return decryptSecret(text, env.ENCRYPTION_KEY).catch(() => text);
  }
  return Promise.resolve(text);
}

export async function credentialsOf(account: ExchangeAccount, env: Env): Promise<Credentials> {
  const anyAccount = account as any;
  return {
    apiKey: account.api_key_enc
      ? await decryptSecret(account.api_key_enc, env.ENCRYPTION_KEY)
      : await decryptLegacyOrEmpty(anyAccount.api_key, env),
    apiSecret: account.api_secret_enc
      ? await decryptSecret(account.api_secret_enc, env.ENCRYPTION_KEY)
      : await decryptLegacyOrEmpty(anyAccount.api_secret, env),
    passphrase: account.passphrase_enc
      ? await decryptSecret(account.passphrase_enc, env.ENCRYPTION_KEY)
      : await decryptLegacyOrEmpty(anyAccount.passphrase, env),
  };
}

// --- Public market data -----------------------------------------------------

async function fetchCandlesFrom(
  exchange: string,
  symbol: string,
  timeframe: string,
  limit: number,
): Promise<Candle[]> {
  const market = toExchangeSymbol(exchange, symbol);
  if (exchange === "bybit") {
    const interval = TIMEFRAMES.bybit[timeframe] || "60";
    let lastError: unknown = new Error("Bybit market data unavailable");
    // api.bybit.com can be geo-blocked from some Cloudflare locations; bytick is an official alias.
    // A failure of the ALIAS alone says nothing about the venue: only an error
    // that survived both hosts is allowed to reach the cooldown logic.
    let primaryError: unknown = null;
    for (const host of ["https://api.bybit.com", "https://api.bytick.com"]) {
      try {
        const url = `${host}/v5/market/kline?category=spot&symbol=${market}&interval=${interval}&limit=${limit}`;
        const data = await fetchJson(url, undefined, 8000);
        if (data.retCode !== 0) throw new Error(`${data.retCode}: ${data.retMsg}`);
        const rows = (data.result?.list || []).slice().reverse();
        // Geo-restricted pairs come back as retCode 0 with an empty list; treat
        // that as a failure, never as "no candles".
        if (!rows.length) throw new Error("Bybit: пустой ответ (пара недоступна в этом регионе)");
        return rows.map((r: string[]) => ({
          ts: Number(r[0]),
          open: Number(r[1]),
          high: Number(r[2]),
          low: Number(r[3]),
          close: Number(r[4]),
          volume: Number(r[5]),
        }));
      } catch (error) {
        if (host === "https://api.bybit.com") primaryError = error;
        lastError = error;
      }
    }
    // Report the primary host's error: it is the one that describes the venue.
    throw primaryError ?? lastError;
  }
  if (exchange === "binance") {
    const interval = TIMEFRAMES.binance[timeframe] || "1h";
    const url = `https://api.binance.com/api/v3/klines?symbol=${market}&interval=${interval}&limit=${limit}`;
    const data = await fetchJson(url, undefined, 8000);
    if (!Array.isArray(data)) throw new Error(exchangeError("binance", data) || "Invalid klines");
    return data.map((r: any[]) => ({
      ts: Number(r[0]),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5]),
    }));
  }
  if (exchange === "okx") {
    const bar = TIMEFRAMES.okx[timeframe] || "1H";
    const url = `https://www.okx.com/api/v5/market/candles?instId=${market}&bar=${bar}&limit=${Math.min(limit, 300)}`;
    const data = await fetchOkx(url, 8000);
    if (data.code !== "0") throw new Error(`${data.code}: ${data.msg}`);
    const rows = (data.data || []).slice().reverse();
    return rows.map((r: string[]) => ({
      ts: Number(r[0]),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5]),
    }));
  }
  throw new Error(`Unsupported exchange ${exchange}`);
}

/**
 * History for a backtest: `limit` bars ending now, paged backwards through the
 * venue's own cursor (OKX `after`, Bybit `end`). Each page is one request, so
 * the caller must stay inside the per-invocation subrequest budget — 2280
 * hourly bars are 8 pages on OKX (300 per page). Pages are returned oldest
 * first; a short page means the venue has no more history for this pair.
 */
export async function fetchCandleHistory(
  exchange: string,
  symbol: string,
  timeframe: string,
  limit: number,
  maxRequests = 8,
): Promise<Candle[]> {
  const canonical = toCanonicalSymbol(symbol);
  const market = toExchangeSymbol(exchange, canonical);
  const barMs = TIMEFRAME_MS[timeframe] ?? 60 * 60_000;
  const seen = new Map<number, Candle>();
  let cursor: number | null = null; // fetch bars strictly older than this ts
  let requests = 0;
  let lastError = "";
  // Per-attempt trace: what each page asked for and what came back. Travels
  // with the bars so a short history can be explained instead of guessed at.
  const trace: string[] = [`start limit=${limit} max=${maxRequests}`];
  while (seen.size < limit && requests < maxRequests) {
    if (subrequestBudgetLeft() < 1) {
      trace.push(`stop: budget (${subrequestsUsed()} used)`);
      break;
    }
    const pageCap =
      exchange === "bybit" || exchange === "binance" ? 1000 : exchange === "mexc" ? 500 : 300;
    const pageSize = Math.min(pageCap, limit - seen.size);
    let rows: Candle[];
    try {
      rows = await fetchHistoryPage(exchange, market, timeframe, pageSize, cursor);
      trace.push(`p${requests + 1} after=${cursor ?? "-"} ok rows=${rows.length}`);
    } catch (cause) {
      lastError = cause instanceof Error ? cause.message : String(cause);
      trace.push(`p${requests + 1} after=${cursor ?? "-"} err=${lastError.slice(0, 60)}`);
      // A rate-limit hit on the shared IP is transient: pause and ask for the
      // same page again, up to three times with growing gaps — including on the
      // very first page, otherwise one 50011 drops the whole load to the
      // fallback venue. When it still refuses we hand back what we have — the
      // caller stores the partial result and tops it up on the next call.
      if (/50011|Too Many Requests|429/.test(lastError) && requests < maxRequests - 1) {
        let recovered = false;
        for (const gap of [2000, 4000, 6000]) {
          await sleep(gap);
          try {
            rows = await fetchHistoryPage(exchange, market, timeframe, pageSize, cursor);
            lastError = "";
            recovered = true;
            trace.push(`  retry ok rows=${rows.length}`);
            break;
          } catch (second) {
            lastError = second instanceof Error ? second.message : String(second);
            trace.push(`  retry err=${lastError.slice(0, 60)}`);
            if (!/50011|Too Many Requests|429/.test(lastError)) break;
          }
        }
        if (!recovered) break;
      } else {
        break;
      }
    }
    requests += 1;
    if (!rows.length) {
      trace.push(`stop: empty page`);
      break;
    }
    let oldest = Number.POSITIVE_INFINITY;
    for (const c of rows) {
      if (!Number.isFinite(c.ts) || !(c.close > 0)) continue;
      seen.set(c.ts, c);
      if (c.ts < oldest) oldest = c.ts;
    }
    // Stop only when the cursor stops moving. A short page is NOT the end on
    // OKX: history-candles omits bars with no trades, so a 300-bar window can
    // come back with 298 rows and the next page still has months behind it.
    if (!Number.isFinite(oldest) || (cursor !== null && oldest >= cursor)) {
      trace.push(`stop: cursor stuck (oldest=${oldest} cursor=${cursor})`);
      break;
    }
    cursor = oldest;
  }
  trace.push(`exit: seen=${seen.size} requests=${requests} limit=${limit} max=${maxRequests}`);
  // Nothing at all and the venue refused: surface the reason instead of an
  // empty list, so the caller can tell "no such pair" from "rate-limited".
  if (!seen.size && lastError) throw new Error(lastError);
  const sorted = [...seen.values()].sort((a, b) => a.ts - b.ts) as Candle[] & {
    stopReason?: string;
    trace?: string[];
    source?: string;
  };
  // The reason the walk stopped early travels with the bars so the caller can
  // show it ("okx: 50011 …") instead of silently returning a short history.
  sorted.stopReason = lastError;
  sorted.trace = trace;
  sorted.source = exchange;
  return sorted;
}

async function fetchHistoryPage(
  exchange: string,
  market: string,
  timeframe: string,
  pageSize: number,
  cursor: number | null,
): Promise<Candle[]> {
  if (exchange === "okx") {
    const bar = TIMEFRAMES.okx[timeframe] || "1H";
    const after = cursor ? `&after=${cursor}` : "";
    // history-candles pages back for months and still includes the newest
    // bars; plain market/candles stops after ~1440 bars (60 days on 1h).
    const url = `https://www.okx.com/api/v5/market/history-candles?instId=${market}&bar=${bar}&limit=${pageSize}${after}`;
    // History paging is a deliberate, user-started walk through the venue; it
    // must not be cut short by the live engine's 30 s rate-limit pause, which
    // would leave every backtest stuck at the same bar.
    const data = await fetchOkx(url, 8000, true);
    if (data.code !== "0") throw new Error(`${data.code}: ${data.msg}`);
    return (data.data || []).map((r: string[]) => ({
      ts: Number(r[0]),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5]),
    }));
  }
  if (exchange === "mexc") {
    // MEXC speaks the Binance klines shape (max 500 bars per call) and covers
    // many pairs Bybit does not list; it is a history-only fallback for the
    // backtester (the live engine's DATA_SOURCES stay okx/bybit).
    const interval = TIMEFRAMES.mexc[timeframe] || "60m";
    // MEXC ignores endTime unless startTime is supplied too, so pass a window
    // sized for the requested page (it otherwise re-sends the newest 500).
    const barMs = TIMEFRAME_MS[timeframe] ?? 60 * 60_000;
    const limitN = Math.min(pageSize, 500);
    const end = cursor ? cursor - 1 : null;
    const range = end ? `&endTime=${end}&startTime=${end - limitN * barMs}` : "";
    const url = `https://api.mexc.com/api/v3/klines?symbol=${market}&interval=${interval}&limit=${limitN}${range}`;
    const data = await fetchJson(url, undefined, 8000);
    if (!Array.isArray(data)) {
      throw new Error(exchangeError("mexc", data) || "MEXC: нет данных");
    }
    if (!data.length) return [];
    return data.map((r: any[]) => ({
      ts: Number(r[0]),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5]),
    }));
  }
  if (exchange === "binance") {
    const interval = TIMEFRAMES.binance[timeframe] || "1h";
    // endTime is inclusive: step strictly behind the oldest bar we already have.
    const end = cursor ? `&endTime=${cursor - 1}` : "";
    // data-api.binance.vision is Binance's public market-data mirror: it serves
    // the same klines from Cloudflare locations where api.binance.com is
    // geo-blocked (HTTP 451 / HTML).
    let lastError: unknown = null;
    for (const host of ["https://api.binance.com", "https://data-api.binance.vision"]) {
      const url = `${host}/api/v3/klines?symbol=${market}&interval=${interval}&limit=${Math.min(pageSize, 1000)}${end}`;
      try {
        const data = await fetchJson(url, undefined, 8000);
        if (!Array.isArray(data)) {
          const message = exchangeError("binance", data) || "Binance: пустой ответ";
          // A business error (bad symbol) is the same on the mirror host.
          if (/^-\d+:/.test(message)) throw Object.assign(new Error(message), { fatal: true });
          throw new Error(message);
        }
        if (!data.length) return [];
        return data.map((r: any[]) => ({
          ts: Number(r[0]),
          open: Number(r[1]),
          high: Number(r[2]),
          low: Number(r[3]),
          close: Number(r[4]),
          volume: Number(r[5]),
        }));
      } catch (cause) {
        lastError = cause;
        if ((cause as { fatal?: boolean })?.fatal) break;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Binance: нет данных");
  }
  if (exchange === "bybit") {
    const interval = TIMEFRAMES.bybit[timeframe] || "60";
    const end = cursor ? `&end=${cursor}` : "";
    // api.bytick.com is Bybit's alternate market-data host; the main API can
    // be geo-blocked from some Cloudflare locations.
    let lastError: unknown = null;
    for (const host of ["https://api.bybit.com", "https://api.bytick.com"]) {
      const url = `${host}/v5/market/kline?category=spot&symbol=${market}&interval=${interval}&limit=${Math.min(pageSize, 1000)}${end}`;
      try {
        const data = await fetchJson(url, undefined, 8000);
        if (data.retCode !== 0) {
          const message = `${data.retCode}: ${data.retMsg}`;
          // Params/symbol errors are the same on the alternate host.
          if (data.retCode !== 10006 && !/rate limit/i.test(String(data.retMsg))) {
            throw Object.assign(new Error(message), { fatal: true });
          }
          throw new Error(message);
        }
        const rows = (data.result?.list || []).map((r: string[]) => ({
          ts: Number(r[0]),
          open: Number(r[1]),
          high: Number(r[2]),
          low: Number(r[3]),
          close: Number(r[4]),
          volume: Number(r[5]),
        }));
        // Empty list with retCode 0 = the pair is not listed on Bybit spot,
        // not a venue failure: let the caller try the next history venue.
        return rows;
      } catch (cause) {
        lastError = cause;
        if ((cause as { fatal?: boolean })?.fatal) break;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Bybit: нет данных");
  }
  throw new Error(`Unsupported exchange ${exchange}`);
}

export async function fetchCandles(
  env: Env | null,
  _exchange: string,
  symbol: string,
  timeframe = "1h",
  limit = 200,
  reserve = 0,
): Promise<Candle[]> {
  const canonical = toCanonicalSymbol(symbol);
  // Shared short-lived cache: several bots usually watch the same pairs, and the
  // cron cycle must stay well under Cloudflare's per-invocation subrequest cap.
  // The key ignores `limit` and the venue so the engine (250 bars) and the
  // chart (300 bars) share one entry; we always pull the widest window and
  // slice on the way out.
  const key = `${canonical}|${timeframe}`;
  const ttl = candleTtlMs(timeframe);
  const fetchLimit = Math.max(limit, 300);
  const cached = candleCache.get(key);
  if (cached && Date.now() - cached.at < ttl) {
    return cached.data.slice(-limit);
  }
  // Memory is per-invocation on Workers: the next cron run starts empty. D1
  // carries the last fetch across runs so a 1h pair is fetched once per TTL
  // window, not once per cycle.
  const stored = env ? await loadStoredCandles(env, key) : null;
  if (stored?.unavailable) {
    // A pair the venues refused recently: skip the request for a few minutes
    // instead of paying for the same refusal on every cycle.
    if (Date.now() - stored.at < NEG_TTL_MS) throw new Error(stored.unavailable);
  } else if (stored && stored.data.length && Date.now() - stored.at < ttl) {
    candleCache.set(key, { at: stored.at, data: stored.data });
    return stored.data.slice(-limit);
  }
  // The cache is free, the venue is not: when the 50-request budget of this
  // invocation is spent, cached bars are still served and only a real miss
  // fails. Checking the budget before the cache (as the engine used to do) made
  // BTC's daily bars "disappear" simply because they were queued last.
  if (subrequestBudgetLeft() - reserve < 1) {
    const fallback = cached ?? (stored && stored.data.length ? stored : null);
    if (fallback && Date.now() - fallback.at < STALE_CANDLES_MS) return fallback.data.slice(-limit);
    throw new Error(
      reserve > 0
        ? "обновление отложено: резерв бюджета на ботов и позиции"
        : "исчерпан лимит внешних запросов Cloudflare на этот цикл",
    );
  }
  try {
    const { source, value } = await fromDataSource(
      `Не удалось получить данные по ${canonical} (${timeframe})`,
      (s) => fetchCandlesFrom(s, canonical, timeframe, fetchLimit),
    );
    if (!value.length) throw new Error(`${source}: нет свечей`);
    const entry = { at: Date.now(), data: value };
    candleCache.set(key, entry);
    if (env) await storeCandles(env, key, source, entry);
    if (candleCache.size > 400) {
      const oldest = [...candleCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 100);
      for (const [k] of oldest) candleCache.delete(k);
    }
    return value.slice(-limit);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Serve stale data rather than failing the whole cycle when every venue hiccups.
    const fallback = cached ?? (stored && stored.data.length ? stored : null);
    if (fallback && Date.now() - fallback.at < STALE_CANDLES_MS) return fallback.data.slice(-limit);
    // Remember a pair that has NO usable data at all (neither venue lists it, or
    // both refuse it) for a few minutes. Global pauses and the budget are not
    // pair properties, so they are never cached.
    if (env && !isCooldownError(message) && !/исчерпан лимит/.test(message)) {
      await storeCandles(env, key, `${NEG_PREFIX}${message.slice(0, 180)}`, { at: Date.now(), data: [] });
    }
    // A venue pause is not a typo in the pair: don't suggest checking the ticker.
    if (isCooldownError(message)) throw new Error(message.slice(0, 400));
    throw new Error(`${message}. Проверьте тикер — например, TRX вместо TRON.`.slice(0, 400));
  }
}

/**
 * Bars the cache can serve with no network request at all.
 *
 * A paused venue (OKX 50011 on the shared IP, Bybit geo-block) used to blind
 * the whole cycle: every symbol was marked "no data" before the cache was even
 * consulted. The engine now asks this first, so a pause only costs the symbols
 * whose cache is empty instead of every coin of every bot.
 */
export async function cachedCandles(
  env: Env | null,
  symbol: string,
  timeframe = "1h",
  limit = 200,
): Promise<Candle[] | null> {
  const canonical = toCanonicalSymbol(symbol);
  const key = `${canonical}|${timeframe}`;
  const ttl = candleTtlMs(timeframe);
  const mem = candleCache.get(key);
  if (mem && Date.now() - mem.at < ttl) return mem.data.slice(-limit);
  const stored = env ? await loadStoredCandles(env, key) : null;
  if (stored && stored.data.length && Date.now() - stored.at < ttl) {
    candleCache.set(key, { at: stored.at, data: stored.data });
    return stored.data.slice(-limit);
  }
  // During a pause a few-minutes-old bar still beats a blind cycle; the entry
  // rules themselves require a bar closed within the last 15 minutes.
  const stale = mem ?? (stored && stored.data.length ? stored : null);
  if (stale && Date.now() - stale.at < STALE_CANDLES_MS) return stale.data.slice(-limit);
  return null;
}

interface CandleCacheEntry {
  at: number;
  data: Candle[];
}const candleCache = new Map<string, CandleCacheEntry>();
/** Stored candles older than this are never served, even as a fallback. */
const STALE_CANDLES_MS = 2 * 60 * 60_000;
/** How long a pair keeps failing without a request ("unavailable:<reason>" rows). */
const NEG_TTL_MS = 5 * 60_000;
const NEG_PREFIX = "unavailable:";

interface StoredCandles {
  at: number;
  data: Candle[];
  /** Present when the row is a remembered failure rather than candles. */
  unavailable?: string;
}

async function loadStoredCandles(env: Env, key: string): Promise<StoredCandles | null> {
  try {
    const row = await env.DB.prepare("SELECT source, candles, fetched_at FROM candle_cache WHERE key = ?")
      .bind(key)
      .first<{ source: string; candles: string; fetched_at: number }>();
    if (!row) return null;
    const at = Number(row.fetched_at) || 0;
    if (!at) return null;
    if (String(row.source || "").startsWith(NEG_PREFIX)) {
      return { at, data: [], unavailable: String(row.source).slice(NEG_PREFIX.length) };
    }
    const data = JSON.parse(row.candles) as Candle[];
    if (!Array.isArray(data) || !data.length) return null;
    return { at, data };
  } catch {
    return null; // table missing / bad row — fall through to the network
  }
}

async function storeCandles(env: Env, key: string, source: string, entry: CandleCacheEntry): Promise<void> {
  try {
    await env.DB.prepare(
      "INSERT INTO candle_cache (key, source, candles, fetched_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET source = excluded.source, candles = excluded.candles, fetched_at = excluded.fetched_at",
    )
      .bind(key, source, JSON.stringify(entry.data), entry.at)
      .run();
    // Keep the table bounded: drop rows nobody has refreshed for a day.
    if (Math.random() < 0.02) {
      await env.DB.prepare("DELETE FROM candle_cache WHERE fetched_at < ?").bind(Date.now() - 24 * 60 * 60_000).run();
    }
  } catch {
    // A cache write failure must never break the cycle.
  }
}

/** Candles are refreshed a bit before the bar closes so indicators stay current. */
function candleTtlMs(timeframe: string): number {
  switch (timeframe) {
    case "1m":
      return 20_000;
    case "5m":
      return 60_000;
    case "15m":
      return 120_000;
    case "1h":
      // 2 min, not 30: exits are checked on these bars and spot has no
      // resting exchange stop. With a 30-min TTL a stop could be seen up to
      // half an hour late. 2 min keeps 20 symbols ≈ 20 requests in a cycle —
      // well inside the 50-subrequest budget (and shared by both bots).
      return 2 * 60_000;
    case "4h":
      return 10 * 60_000;
    case "1d":
      // Daily bars change at most once per day; 6h keeps the rs/regime
      // filters fresh enough without re-fetching every half hour.
      return 6 * 60 * 60_000;
    default:
      return 4 * 60_000; // 1h
  }
}

// --- Subrequest budget ------------------------------------------------------
// Cloudflare Workers (free plan) allow 50 external requests per invocation.
// We keep a per-invocation counter so the engine can stop gracefully instead
// of crashing with "Too many subrequests".

const SUBREQUEST_LIMIT = 50;
const SUBREQUEST_RESERVE = 6; // keep room for Telegram + exchange orders
let subrequestCount = 0;
/** Per-source request tally for the current invocation (diagnostics). */
const sourceTally = new Map<string, number>();

export function resetSubrequestBudget(): void {
  subrequestCount = 0;
  sourceTally.clear();
}

export function subrequestBudgetLeft(): number {
  return SUBREQUEST_LIMIT - SUBREQUEST_RESERVE - subrequestCount;
}

export function noteSubrequests(n = 1): void {
  subrequestCount += n;
}

export function subrequestsUsed(): number {
  return subrequestCount;
}

export function subrequestReport(): Record<string, number> {
  return Object.fromEntries(sourceTally);
}

function tally(url: string): void {
  const source = exchangeOf(url);
  sourceTally.set(source, (sourceTally.get(source) ?? 0) + 1);
}

async function fetchPriceFrom(exchange: string, symbol: string): Promise<number> {
  const market = toExchangeSymbol(exchange, symbol);
  if (exchange === "bybit") {
    let lastError: unknown = new Error(`No price for ${symbol}`);
    for (const host of ["https://api.bybit.com", "https://api.bytick.com"]) {
      try {
        const data = await fetchJson(
          `${host}/v5/market/tickers?category=spot&symbol=${market}`,
          undefined,
          8000,
        );
        const price = Number(data.result?.list?.[0]?.lastPrice);
        if (!price) throw new Error(`No price for ${symbol}`);
        return price;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }
  if (exchange === "binance") {
    const data = await fetchJson(
      `https://api.binance.com/api/v3/ticker/price?symbol=${market}`,
      undefined,
      8000,
    );
    const price = Number(data.price);
    if (!price) throw new Error(`No price for ${symbol}`);
    return price;
  }
  if (exchange === "okx") {
    const data = await fetchOkx(`https://www.okx.com/api/v5/market/ticker?instId=${market}`, 8000);
    const price = Number(data.data?.[0]?.last);
    if (!price) throw new Error(`No price for ${symbol}`);
    return price;
  }
  if (exchange === "mexc") {
    // Binance-compatible single-symbol price endpoint.
    const data = await fetchJson(
      `https://api.mexc.com/api/v3/ticker/price?symbol=${market}`,
      undefined,
      8000,
    );
    const price = Number(data.price);
    if (!price) throw new Error(`No price for ${symbol}`);
    return price;
  }
  throw new Error(`Unsupported exchange ${exchange}`);
}

export async function fetchPrice(_exchange: string, symbol: string): Promise<number> {
  const canonical = toCanonicalSymbol(symbol);
  const { value } = await fromDataSource(`Не удалось получить цену ${canonical}`, (s) => fetchPriceFrom(s, canonical));
  return value;
}

// --- Market screener data --------------------------------------------------

const BYBIT_HOSTS = ["https://api.bybit.com", "https://api.bytick.com"];

interface TickerCache {
  at: number;
  exchange: string;
  quote: string;
  data: Ticker[];
}
let tickerCache: TickerCache | null = null;

function bybitRowToTicker(row: any, quote: string): Ticker | null {
  const raw = String(row?.symbol || "");
  if (!raw.endsWith(quote)) return null;
  const base = raw.slice(0, -quote.length);
  if (!base || !/^[A-Z0-9]{2,15}$/.test(base)) return null;
  const price = Number(row?.lastPrice);
  if (!price || !Number.isFinite(price)) return null;
  return {
    symbol: `${base}/${quote}`,
    base,
    quote,
    price,
    change24h: Number(row?.price24hPcnt || 0) * 100,
    high24h: Number(row?.highPrice24h || 0),
    low24h: Number(row?.lowPrice24h || 0),
    volumeQuote24h: Number(row?.turnover24h || 0),
  };
}

async function fetchTickersFromExchange(exchange: string, quote: string, limit: number): Promise<Ticker[]> {
  if (exchange === "bybit") {
    let lastError: unknown = new Error("Bybit tickers unavailable");
    let primaryError: unknown = null;
    for (const host of BYBIT_HOSTS) {
      try {
        const data = await fetchJson(
          `${host}/v5/market/tickers?category=spot`,
          undefined,
          9000,
        );
        if (data.retCode !== 0) throw new Error(`${data.retCode}: ${data.retMsg}`);
        const rows: Ticker[] = (data.result?.list || [])
          .map((row: any) => bybitRowToTicker(row, quote))
          .filter((row: Ticker | null): row is Ticker => Boolean(row));
        if (!rows.length) throw new Error("Bybit вернул пустой список пар");
        return rows
          .sort((a, b) => b.volumeQuote24h - a.volumeQuote24h)
          .slice(0, limit);
      } catch (error) {
        if (host === BYBIT_HOSTS[0]) primaryError = error;
        lastError = error;
      }
    }
    throw primaryError ?? lastError;
  }

  if (exchange === "okx") {
    const data = await fetchOkx("https://www.okx.com/api/v5/market/tickers?instType=SPOT", 9000);
    if (data.code !== "0") throw new Error(`${data.code}: ${data.msg}`);
    const rows: Ticker[] = (data.data || [])
      .map((row: any) => {
        const instId = String(row?.instId || "");
        if (!instId.endsWith(`-${quote}`)) return null;
        const base = instId.slice(0, -(`-${quote}`).length);
        const price = Number(row?.last);
        if (!base || !price || !Number.isFinite(price)) return null;
        const open = Number(row?.open24h || 0);
        return {
          symbol: `${base}/${quote}`,
          base,
          quote,
          price,
          change24h: open ? ((price - open) / open) * 100 : 0,
          high24h: Number(row?.high24h || 0),
          low24h: Number(row?.low24h || 0),
          volumeQuote24h: Number(row?.volCcy24h || 0),
        } as Ticker;
      })
      .filter((row: Ticker | null): row is Ticker => Boolean(row));
    if (!rows.length) throw new Error("OKX вернул пустой список пар");
    return rows.sort((a, b) => b.volumeQuote24h - a.volumeQuote24h).slice(0, limit);
  }

  if (exchange === "binance") {
    const data = await fetchJson("https://api.binance.com/api/v3/ticker/24hr", undefined, 9000);
    if (!Array.isArray(data)) throw new Error(exchangeError("binance", data) || "Binance tickers unavailable");
    const rows: Ticker[] = data
      .map((row: any) => {
        const raw = String(row?.symbol || "");
        if (!raw.endsWith(quote)) return null;
        const base = raw.slice(0, -quote.length);
        const price = Number(row?.lastPrice);
        if (!base || !price || !Number.isFinite(price)) return null;
        return {
          symbol: `${base}/${quote}`,
          base,
          quote,
          price,
          change24h: Number(row?.priceChangePercent || 0),
          high24h: Number(row?.highPrice || 0),
          low24h: Number(row?.lowPrice || 0),
          volumeQuote24h: Number(row?.quoteVolume || 0),
        } as Ticker;
      })
      .filter((row: Ticker | null): row is Ticker => Boolean(row));
    if (!rows.length) throw new Error("Binance вернул пустой список пар");
    return rows.sort((a, b) => b.volumeQuote24h - a.volumeQuote24h).slice(0, limit);
  }
  if (exchange === "mexc") {
    // Binance-compatible 24h stats; symbol list is large (~1300 USDT pairs)
    // and pairs Bybit does not list (HYPE, PUMP, …) trade here.
    const data = await fetchJson(
      `https://api.mexc.com/api/v3/ticker/24hr`,
      undefined,
      9000,
    );
    if (!Array.isArray(data)) throw new Error(exchangeError("mexc", data) || "MEXC tickers unavailable");
    const rows: Ticker[] = data
      .map((row: any) => {
        const raw = String(row?.symbol || "");
        if (!raw.endsWith(quote)) return null;
        const base = raw.slice(0, -quote.length);
        const price = Number(row?.lastPrice);
        if (!base || !price || !Number.isFinite(price)) return null;
        return {
          symbol: `${base}/${quote}`,
          base,
          quote,
          price,
          change24h: Number(row?.priceChangePercent || 0) * 100,
          high24h: Number(row?.highPrice || 0),
          low24h: Number(row?.lowPrice || 0),
          volumeQuote24h: Number(row?.quoteVolume || 0),
        } as Ticker;
      })
      .filter((row: Ticker | null): row is Ticker => Boolean(row));
    if (!rows.length) throw new Error("MEXC вернул пустой список пар");
    return rows.sort((a, b) => b.volumeQuote24h - a.volumeQuote24h).slice(0, limit);
  }

  throw new Error(`Unsupported exchange ${exchange}`);
}

/** Live list of spot pairs with price, 24h change and quote volume (from OKX). */
export async function fetchTickers(
  exchange = "bybit",
  quote = "USDT",
  limit = 250,
  force = false,
  /** false for the pair catalog: a ticker failure there must not pause market data. */
  noteFailures = true,
): Promise<Ticker[]> {
  const normalizedQuote = quote.toUpperCase();
  const cached = tickerCache;
  if (
    !force &&
    cached &&
    cached.quote === normalizedQuote &&
    Date.now() - cached.at < 15_000
  ) {
    return cached.data.slice(0, limit);
  }

  try {
    // Always pull the full list so the shared cache can serve any limit
    // (validation needs every pair, the UI only needs the top N).
    const { source, value } = await fromDataSource(
      "Не удалось загрузить список монет",
      (s) => fetchTickersFromExchange(s, normalizedQuote, Math.max(limit, 2000)),
      noteFailures,
    );
    tickerCache = { at: Date.now(), exchange: source, quote: normalizedQuote, data: value };
    return value.slice(0, limit);
  } catch (error) {
    if (cached && cached.quote === normalizedQuote) return cached.data.slice(0, limit);
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(detail.slice(0, 300));
  }
}

/** Same as fetchTickers, also reporting which venue answered (okx | bybit). */
export async function fetchTickersWithSource(
  exchange: string,
  quote = "USDT",
  limit = 250,
): Promise<{ source: string; tickers: Ticker[] }> {
  const tickers = await fetchTickers(exchange, quote, limit);
  return { source: tickerCache?.exchange ?? MARKET_DATA_EXCHANGE, tickers };
}

// --- Tradable instruments ---------------------------------------------------
// "Which pairs may this bot trade?" is answered by the market-data venue (OKX):
// its spot instrument catalog. One source for pairs, candles and tickers, so a
// pair in the list is guaranteed to have data. Cached for 10 minutes because
// the catalog changes rarely.

interface InstrumentCache {
  at: number;
  exchange: string;
  quote: string;
  pairs: Set<string>;
}
let instrumentCache: InstrumentCache | null = null;
const INSTRUMENT_TTL_MS = 10 * 60_000;

const BASE_RE = /^[A-Z0-9]{2,15}$/;

async function fetchSpotInstruments(exchange: string, quote: string): Promise<Set<string>> {
  if (
    instrumentCache &&
    instrumentCache.exchange === exchange &&
    instrumentCache.quote === quote &&
    Date.now() - instrumentCache.at < INSTRUMENT_TTL_MS
  ) {
    return instrumentCache.pairs;
  }
  const pairs = new Set<string>();

  if (exchange === "bybit") {
    let lastError: unknown = new Error("Bybit instruments unavailable");
    let primaryError: unknown = null;
    let loaded = false;
    for (const host of BYBIT_HOSTS) {
      try {
        let cursor = "";
        for (let page = 0; page < 4; page += 1) {
          const url =
            `${host}/v5/market/instruments-info?category=spot&limit=1000` +
            (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");
          const data = await fetchJson(url, undefined, 9000);
          if (data.retCode !== 0) throw new Error(`${data.retCode}: ${data.retMsg}`);
          for (const row of data.result?.list || []) {
            if (String(row?.quoteCoin || "").toUpperCase() !== quote) continue;
            if (String(row?.status || "") !== "Trading") continue;
            const base = String(row?.baseCoin || "").toUpperCase();
            if (BASE_RE.test(base)) pairs.add(`${base}/${quote}`);
          }
          cursor = String(data.result?.nextPageCursor || "");
          if (!cursor) break;
        }
        loaded = true;
        break;
      } catch (error) {
        if (host === BYBIT_HOSTS[0]) primaryError = error;
        lastError = error;
        pairs.clear();
      }
    }
    if (!loaded) throw primaryError ?? lastError;
  } else if (exchange === "okx") {
    const data = await fetchOkx("https://www.okx.com/api/v5/public/instruments?instType=SPOT", 9000);
    if (data.code !== "0") throw new Error(`${data.code}: ${data.msg}`);
    for (const row of data.data || []) {
      if (String(row?.quoteCcy || "").toUpperCase() !== quote) continue;
      if (String(row?.state || "") !== "live") continue;
      const base = String(row?.baseCcy || "").toUpperCase();
      if (BASE_RE.test(base)) pairs.add(`${base}/${quote}`);
    }
  } else if (exchange === "mexc") {
    const data = await fetchJson("https://api.mexc.com/api/v3/exchangeInfo", undefined, 9000);
    if (!Array.isArray(data?.symbols)) throw new Error(exchangeError("mexc", data) || "MEXC instruments unavailable");
    for (const row of data.symbols) {
      if (String(row?.quoteAsset || "").toUpperCase() !== quote) continue;
      if (String(row?.status || "") !== "1") continue;
      if (row?.isSpotTradingAllowed === false) continue;
      const base = String(row?.baseAsset || "").toUpperCase();
      if (BASE_RE.test(base)) pairs.add(`${base}/${quote}`);
    }
  } else {
    throw new Error(`Unsupported data source ${exchange}`);
  }

  if (!pairs.size) throw new Error(`${exchange}: пустой список спот-инструментов`);
  instrumentCache = { at: Date.now(), exchange, quote, pairs };
  return pairs;
}

export interface TradablePairs {
  /** The venue the pairs belong to — the market-data venue (OKX). */
  source: string;
  /** Spot pairs listed for trading on that venue. */
  pairs: Set<string>;
  pairs_total: number;
  /** 24h stats for ranking (presets), from the same venue. */
  tickers: Ticker[];
  /** Which venue supplied the stats (same as source). */
  stats_source: string | null;
}

/**
 * The set of pairs the engine may trade: the data venue's spot instruments
 * (OKX, Bybit as fallback). One source for everything — pairs, candles,
 * tickers — so "exists" here means exactly "fetchCandles will succeed" and
 * "the preset coin has data". Cached for a minute; the instrument catalog
 * itself is cached for 10 minutes.
 */
let pairSetCache: { quote: string; at: number; value: TradablePairs } | null = null;

export async function tradablePairs(_exchange: string, quote = "USDT"): Promise<TradablePairs> {
  const normalizedQuote = quote.toUpperCase();
  if (pairSetCache && pairSetCache.quote === normalizedQuote && Date.now() - pairSetCache.at < 60_000) {
    return pairSetCache.value;
  }
  // Pairs and 24h stats come from the same venue so a listed pair always has
  // numbers; if the primary is throttled both fall to the secondary together.
  const { source, value: pairs } = await fromDataSource(
    "Не удалось загрузить список спот-пар",
    (s) => fetchSpotInstruments(s, normalizedQuote),
    false,
  );
  const tickers = await fetchTickers(source, normalizedQuote, 2000, false, false).catch(() => [] as Ticker[]);
  const value: TradablePairs = {
    source,
    pairs,
    pairs_total: pairs.size,
    tickers: tickers.filter((t) => pairs.has(t.symbol)),
    stats_source: tickers.length ? source : null,
  };
  pairSetCache = { quote: normalizedQuote, at: Date.now(), value };
  return value;
}

/** One live ticker with 24h stats. Falls back to a plain price when stats fail. */
export async function fetchTicker(exchange: string, symbol: string): Promise<Ticker> {
  const canonical = toCanonicalSymbol(symbol);
  const [base, quote = "USDT"] = canonical.split("/");
  const list = await fetchTickers(exchange, quote, 500);
  const found = list.find((item) => item.symbol === canonical);
  if (found) return found;
  const price = await fetchPrice(exchange, canonical);
  return {
    symbol: canonical,
    base,
    quote,
    price,
    change24h: 0,
    high24h: 0,
    low24h: 0,
    volumeQuote24h: 0,
  };
}

// --- Signed trading --------------------------------------------------------

export async function fetchBalance(account: ExchangeAccount, env: Env): Promise<number> {
  const creds = await credentialsOf(account, env);
  if (!creds.apiKey) throw new Error("API key is missing");
  const quote = "USDT";
  const base = baseUrl(account.exchange, !!account.is_testnet);

  if (account.exchange === "bybit") {
    const ts = Date.now().toString();
    const recv = "20000";
    const query = "accountType=UNIFIED";
    const sign = await hmacSha256Hex(creds.apiSecret, ts + creds.apiKey + recv + query);
    const data = await fetchJson(`${base}/v5/account/wallet-balance?${query}`, {
      headers: {
        "X-BAPI-API-KEY": creds.apiKey,
        "X-BAPI-TIMESTAMP": ts,
        "X-BAPI-RECV-WINDOW": recv,
        "X-BAPI-SIGN": sign,
      },
    });
    if (data.retCode !== 0) throw new Error(`${data.retCode}: ${data.retMsg}`);
    const coin = data.result?.list?.[0]?.coin?.find((c: any) => c.coin === quote);
    return Number(coin?.walletBalance ?? data.result?.list?.[0]?.totalEquity ?? 0);
  }

  if (account.exchange === "binance") {
    const ts = Date.now();
    const query = `timestamp=${ts}&recvWindow=20000`;
    const sign = await hmacSha256Hex(creds.apiSecret, query);
    const data = await fetchJson(`${base}/api/v3/account?${query}&signature=${sign}`, {
      headers: { "X-MBX-APIKEY": creds.apiKey },
    });
    const balance = (data.balances || []).find((b: any) => b.asset === quote);
    return Number(balance?.free ?? 0);
  }

  if (account.exchange === "okx") {
    const path = "/api/v5/account/balance?ccy=USDT";
    const ts = new Date().toISOString();
    const sign = await hmacSha256Base64(creds.apiSecret, ts + "GET" + path);
    const data = await fetchJson(`${base}${path}`, {
      headers: {
        "OK-ACCESS-KEY": creds.apiKey,
        "OK-ACCESS-SIGN": sign,
        "OK-ACCESS-TIMESTAMP": ts,
        "OK-ACCESS-PASSPHRASE": creds.passphrase,
        ...(account.is_testnet ? { "x-simulated-trading": "1" } : {}),
      },
    });
    if (data.code !== "0") throw new Error(`${data.code}: ${data.msg}`);
    const detail = data.data?.[0]?.details?.find((d: any) => d.ccy === quote);
    return Number(detail?.availBal ?? detail?.cashBal ?? 0);
  }

  if (account.exchange === "mexc") {
    // Binance-compatible signed account endpoint; USDT free balance.
    const query = `timestamp=${Date.now()}&recvWindow=20000`;
    const sign = await hmacSha256Hex(creds.apiSecret, query);
    const data = await fetchJson(`${base}/api/v3/account?${query}&signature=${sign}`, {
      headers: { "X-MEXC-APIKEY": creds.apiKey },
    });
    if (data.code) throw new Error(`${data.code}: ${data.msg}`);
    const coin = (data.balances || []).find((b: any) => b.asset === quote);
    return Number(coin?.free || 0);
  }

  throw new Error(`Unsupported exchange ${account.exchange}`);
}

export interface OrderResult {
  id: string;
  amount: number;
  price: number;
  cost: number;
  fee: number;
  raw: any;
  status?: string;
}

export async function marketBuyQuote(
  account: ExchangeAccount,
  env: Env,
  symbol: string,
  quoteAmount: number,
): Promise<OrderResult> {
  const creds = await credentialsOf(account, env);
  const market = toExchangeSymbol(account.exchange, symbol);
  const base = baseUrl(account.exchange, !!account.is_testnet);
  const price = await fetchPrice(account.exchange, symbol);

  if (account.exchange === "bybit") {
    const ts = Date.now().toString();
    const recv = "20000";
    const body = JSON.stringify({
      category: "spot",
      symbol: market,
      side: "Buy",
      orderType: "Market",
      qty: String(round(quoteAmount, 6)),
      marketUnit: "quoteCoin",
    });
    const sign = await hmacSha256Hex(creds.apiSecret, ts + creds.apiKey + recv + body);
    const data = await fetchJson(`${base}/v5/order/create`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-BAPI-API-KEY": creds.apiKey,
        "X-BAPI-TIMESTAMP": ts,
        "X-BAPI-RECV-WINDOW": recv,
        "X-BAPI-SIGN": sign,
      },
      body,
    });
    if (data.retCode !== 0) throw new Error(`${data.retCode}: ${data.retMsg}`);
    return { id: data.result?.orderId || "bybit", amount: quoteAmount / price, price, cost: quoteAmount, fee: 0, raw: data };
  }

  if (account.exchange === "binance") {
    const query = `symbol=${market}&side=BUY&type=MARKET&quoteOrderQty=${round(quoteAmount, 6)}&timestamp=${Date.now()}&recvWindow=20000`;
    const sign = await hmacSha256Hex(creds.apiSecret, query);
    const data = await fetchJson(`${base}/api/v3/order?${query}&signature=${sign}`, {
      method: "POST",
      headers: { "X-MBX-APIKEY": creds.apiKey },
    });
    const filled = Number(data.executedQty || 0);
    const cost = Number(data.cummulativeQuoteQty || quoteAmount);
    const fee = (data.fills || []).reduce(
      (acc: number, f: any) => acc + Number(f.commission || 0) * (f.commissionAsset === "USDT" ? 1 : Number(f.price || price)),
      0,
    );
    return { id: String(data.orderId), amount: filled || cost / price, price: filled ? cost / filled : price, cost, fee, raw: data };
  }

  if (account.exchange === "okx") {
    const path = "/api/v5/trade/order";
    const body = JSON.stringify({
      instId: market,
      tdMode: "cash",
      side: "buy",
      ordType: "market",
      tgtCcy: "quote_ccy",
      sz: String(round(quoteAmount, 6)),
    });
    const ts = new Date().toISOString();
    const sign = await hmacSha256Base64(creds.apiSecret, ts + "POST" + path + body);
    const data = await fetchJson(`${base}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "OK-ACCESS-KEY": creds.apiKey,
        "OK-ACCESS-SIGN": sign,
        "OK-ACCESS-TIMESTAMP": ts,
        "OK-ACCESS-PASSPHRASE": creds.passphrase,
        ...(account.is_testnet ? { "x-simulated-trading": "1" } : {}),
      },
      body,
    });
    if (data.code !== "0") throw new Error(`${data.code}: ${data.msg}`);
    return { id: data.data?.[0]?.ordId || "okx", amount: quoteAmount / price, price, cost: quoteAmount, fee: 0, raw: data };
  }

  if (account.exchange === "mexc") {
    // MEXC speaks the Binance v3 signed-order dialect; market buy by quote amount.
    const query = `symbol=${market}&side=BUY&type=MARKET&quoteOrderQty=${round(quoteAmount, 6)}&timestamp=${Date.now()}&recvWindow=20000`;
    const sign = await hmacSha256Hex(creds.apiSecret, query);
    const data = await fetchJson(`${base}/api/v3/order?${query}&signature=${sign}`, {
      method: "POST",
      headers: { "X-MEXC-APIKEY": creds.apiKey },
    });
    const filled = Number(data.executedQty || 0);
    const cost = Number(data.cummulativeQuoteQty || quoteAmount);
    return { id: String(data.orderId), amount: filled || cost / price, price: filled ? cost / filled : price, cost, fee: 0, raw: data };
  }

  throw new Error(`Unsupported exchange ${account.exchange}`);
}

interface BybitSpotFilter {
  at: number;
  tickSize: number;
  basePrecision: number;
  minOrderQty: number;
  minOrderAmt: number;
}

const bybitFilterCache = new Map<string, BybitSpotFilter>();
const BYBIT_FILTER_TTL_MS = 10 * 60_000;

function stepDecimals(step: number): number {
  if (!(step > 0)) return 0;
  const text = step.toFixed(12).replace(/0+$/, "").replace(/\.$/, "");
  const dot = text.indexOf(".");
  return dot === -1 ? 0 : text.length - dot - 1;
}

function floorToStep(value: number, step: number): number {
  if (!(step > 0)) return value;
  const decimals = stepDecimals(step);
  const factor = 10 ** decimals;
  const stepInt = Math.max(1, Math.round(step * factor));
  return (Math.floor((value * factor) / stepInt) * stepInt) / factor;
}

function ceilToStep(value: number, step: number): number {
  if (!(step > 0)) return value;
  const decimals = stepDecimals(step);
  const factor = 10 ** decimals;
  const stepInt = Math.max(1, Math.round(step * factor));
  return (Math.ceil((value * factor) / stepInt) * stepInt) / factor;
}

async function bybitSpotFilter(account: ExchangeAccount, market: string): Promise<BybitSpotFilter> {
  const key = `${market}:${account.is_testnet ? 1 : 0}`;
  const cached = bybitFilterCache.get(key);
  if (cached && Date.now() - cached.at < BYBIT_FILTER_TTL_MS) return cached;
  const base = baseUrl("bybit", !!account.is_testnet);
  const data = await fetchJson(`${base}/v5/market/instruments-info?category=spot&symbol=${market}`);
  if (data.retCode !== 0) throw new Error(`${data.retCode}: ${data.retMsg}`);
  const row = data.result?.list?.[0];
  if (!row) throw new Error(`Bybit: инструмент ${market} не найден`);
  const filter: BybitSpotFilter = {
    at: Date.now(),
    tickSize: Number(row.priceFilter?.tickSize || 0),
    basePrecision: Number(row.lotSizeFilter?.basePrecision || 0),
    minOrderQty: Number(row.lotSizeFilter?.minOrderQty || 0),
    minOrderAmt: Number(row.lotSizeFilter?.minOrderAmt || 0),
  };
  bybitFilterCache.set(key, filter);
  return filter;
}

/**
 * Maker-only entry for Bybit spot. A limit buy is placed at the current best
 * bid, polled briefly for a fill, then cancelled if it did not fill — an
 * unfilled entry is skipped rather than chased with a taker market order.
 * Returns null when no maker fill happened.
 */
export async function limitBuyBybit(
  account: ExchangeAccount,
  env: Env,
  symbol: string,
  quoteAmount: number,
): Promise<OrderResult | null> {
  if (account.exchange !== "bybit") return null;
  const creds = await credentialsOf(account, env);
  const market = toExchangeSymbol("bybit", symbol);
  const base = baseUrl("bybit", !!account.is_testnet);

  const [filter, ticker] = await Promise.all([
    bybitSpotFilter(account, market),
    fetchJson(`${base}/v5/market/tickers?category=spot&symbol=${market}`).catch(() => null),
  ]);
  const tick = ticker?.result?.list?.[0];
  const last = Number(tick?.lastPrice || 0);
  const bid = Number(tick?.bid1Price || 0) || last;
  if (!(bid > 0)) throw new Error(`Bybit: нет цены ${market}`);

  const limitPrice = floorToStep(Math.min(bid, last || bid), filter.tickSize || 0);
  if (!(limitPrice > 0)) throw new Error(`Bybit: некорректная цена лимита ${market}`);
  const decimals = stepDecimals(filter.basePrecision || 0);
  let qty = floorToStep(quoteAmount / limitPrice, filter.basePrecision || 0);
  if (filter.minOrderAmt > 0 && qty * limitPrice < filter.minOrderAmt) {
    qty = ceilToStep(Math.max(filter.minOrderAmt / limitPrice, filter.minOrderQty), filter.basePrecision || 0);
  }
  if (qty <= 0 || qty < filter.minOrderQty) return null;

  const ts = Date.now().toString();
  const recv = "20000";
  const body = JSON.stringify({
    category: "spot",
    symbol: market,
    side: "Buy",
    orderType: "Limit",
    qty: qty.toFixed(decimals),
    price: limitPrice.toFixed(stepDecimals(filter.tickSize || 0)),
    timeInForce: "GTC",
  });
  const sign = await hmacSha256Hex(creds.apiSecret, ts + creds.apiKey + recv + body);
  const created = await fetchJson(`${base}/v5/order/create`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-BAPI-API-KEY": creds.apiKey,
      "X-BAPI-TIMESTAMP": ts,
      "X-BAPI-RECV-WINDOW": recv,
      "X-BAPI-SIGN": sign,
    },
    body,
  });
  if (created.retCode !== 0) throw new Error(`${created.retCode}: ${created.retMsg}`);
  const orderId = String(created.result?.orderId || "");
  if (!orderId) throw new Error("Bybit: нет orderId лимитной заявки");

  const authHeaders = async (query: string) => {
    const t = Date.now().toString();
    const s = await hmacSha256Hex(creds.apiSecret, t + creds.apiKey + recv + query);
    return {
      "X-BAPI-API-KEY": creds.apiKey,
      "X-BAPI-TIMESTAMP": t,
      "X-BAPI-RECV-WINDOW": recv,
      "X-BAPI-SIGN": s,
    };
  };
  const query = `category=spot&symbol=${market}&orderId=${orderId}`;
  const cancel = async () => {
    try {
      const cancelBody = JSON.stringify({ category: "spot", symbol: market, orderId });
      const t = Date.now().toString();
      const s = await hmacSha256Hex(creds.apiSecret, t + creds.apiKey + recv + cancelBody);
      await fetchJson(`${base}/v5/order/cancel`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-BAPI-API-KEY": creds.apiKey,
          "X-BAPI-TIMESTAMP": t,
          "X-BAPI-RECV-WINDOW": recv,
          "X-BAPI-SIGN": s,
        },
        body: cancelBody,
      });
    } catch {
      // Best effort: a filled/expired order cannot be cancelled anyway.
    }
  };

  let row: any = null;
  for (const wait of [900, 1800]) {
    await sleep(wait);
    try {
      const data = await fetchJson(`${base}/v5/order/realtime?${query}`, { headers: await authHeaders(query) });
      if (data.retCode !== 0) continue;
      row = data.result?.list?.[0] || null;
      const status = String(row?.orderStatus || "");
      if (status === "Filled" || Number(row?.cumExecQty || 0) > 0 || status === "Cancelled" || status === "Rejected") break;
    } catch {
      // try one more poll
    }
  }

  const filledQty = Number(row?.cumExecQty || 0);
  const status = String(row?.orderStatus || "");
  if (!(filledQty > 0)) {
    if (status !== "Cancelled" && status !== "Rejected") await cancel();
    return null;
  }
  if (status !== "Filled") await cancel();

  const avgPrice = Number(row?.avgPrice || 0) || limitPrice;
  const cost = Number(row?.cumExecValue || 0) || filledQty * avgPrice;
  const reportedFee = Number(row?.cumExecFee || 0);
  // Bybit's order endpoint often omits the fee; record the standard maker rate
  // instead of zero so the demo/live statistics never flatter the result.
  const fee = reportedFee > 0 ? reportedFee : cost * 0.001;
  return {
    id: orderId,
    amount: filledQty,
    price: avgPrice,
    cost,
    fee,
    raw: row,
    status: status || "Filled",
  };
}

/**
 * Limit take-profit exit for Bybit spot: a sell limit is placed at the target
 * level, polled briefly for a fill and cancelled if it did not fill. Returns
 * null when no fill happened so the caller can fall back to a market sell.
 * A partial fill returns the filled base amount; the caller keeps the rest of
 * the position open (executeSell subtracts order.amount from position.amount).
 */
export async function limitSellBybit(
  account: ExchangeAccount,
  env: Env,
  symbol: string,
  baseAmount: number,
  limitPrice: number,
): Promise<OrderResult | null> {
  if (account.exchange !== "bybit") return null;
  if (!(baseAmount > 0) || !(limitPrice > 0)) return null;
  const creds = await credentialsOf(account, env);
  const market = toExchangeSymbol("bybit", symbol);
  const base = baseUrl("bybit", !!account.is_testnet);
  const filter = await bybitSpotFilter(account, market);

  // Limit sell at or above the target: never accept a worse price than asked.
  const price = ceilToStep(limitPrice, filter.tickSize || 0);
  if (!(price > 0)) return null;
  const decimals = stepDecimals(filter.basePrecision || 0);
  let qty = floorToStep(baseAmount, filter.basePrecision || 0);
  if (filter.minOrderAmt > 0 && qty * price < filter.minOrderAmt) {
    qty = ceilToStep(Math.max(filter.minOrderAmt / price, filter.minOrderQty), filter.basePrecision || 0);
  }
  if (qty <= 0 || qty < filter.minOrderQty || qty > baseAmount + 1e-12) return null;

  const ts = Date.now().toString();
  const recv = "20000";
  const body = JSON.stringify({
    category: "spot",
    symbol: market,
    side: "Sell",
    orderType: "Limit",
    qty: qty.toFixed(decimals),
    price: price.toFixed(stepDecimals(filter.tickSize || 0)),
    timeInForce: "GTC",
  });
  const sign = await hmacSha256Hex(creds.apiSecret, ts + creds.apiKey + recv + body);
  const created = await fetchJson(`${base}/v5/order/create`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-BAPI-API-KEY": creds.apiKey,
      "X-BAPI-TIMESTAMP": ts,
      "X-BAPI-RECV-WINDOW": recv,
      "X-BAPI-SIGN": sign,
    },
    body,
  });
  if (created.retCode !== 0) throw new Error(`${created.retCode}: ${created.retMsg}`);
  const orderId = String(created.result?.orderId || "");
  if (!orderId) throw new Error("Bybit: нет orderId лимитной заявки на продажу");

  const authHeaders = async (query: string) => {
    const t = Date.now().toString();
    const s = await hmacSha256Hex(creds.apiSecret, t + creds.apiKey + recv + query);
    return {
      "X-BAPI-API-KEY": creds.apiKey,
      "X-BAPI-TIMESTAMP": t,
      "X-BAPI-RECV-WINDOW": recv,
      "X-BAPI-SIGN": s,
    };
  };
  const query = `category=spot&symbol=${market}&orderId=${orderId}`;
  const cancel = async () => {
    try {
      const cancelBody = JSON.stringify({ category: "spot", symbol: market, orderId });
      const t = Date.now().toString();
      const s = await hmacSha256Hex(creds.apiSecret, t + creds.apiKey + recv + cancelBody);
      await fetchJson(`${base}/v5/order/cancel`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-BAPI-API-KEY": creds.apiKey,
          "X-BAPI-TIMESTAMP": t,
          "X-BAPI-RECV-WINDOW": recv,
          "X-BAPI-SIGN": s,
        },
        body: cancelBody,
      });
    } catch {
      // Best effort: a filled/expired order cannot be cancelled anyway.
    }
  };

  let row: any = null;
  for (const wait of [900, 1800]) {
    await sleep(wait);
    try {
      const data = await fetchJson(`${base}/v5/order/realtime?${query}`, { headers: await authHeaders(query) });
      if (data.retCode !== 0) continue;
      row = data.result?.list?.[0] || null;
      const status = String(row?.orderStatus || "");
      if (status === "Filled" || Number(row?.cumExecQty || 0) > 0 || status === "Cancelled" || status === "Rejected") break;
    } catch {
      // try one more poll
    }
  }

  const filledQty = Number(row?.cumExecQty || 0);
  const status = String(row?.orderStatus || "");
  if (!(filledQty > 0)) {
    if (status !== "Cancelled" && status !== "Rejected") await cancel();
    return null;
  }
  if (status !== "Filled") await cancel();

  const avgPrice = Number(row?.avgPrice || 0) || price;
  const cost = Number(row?.cumExecValue || 0) || filledQty * avgPrice;
  const reportedFee = Number(row?.cumExecFee || 0);
  // Bybit's order endpoint often omits the fee; assume the taker rate here
  // (a marketable limit) so the stats never claim zero commission.
  const fee = reportedFee > 0 ? reportedFee : cost * 0.001;
  return {
    id: orderId,
    amount: filledQty,
    price: avgPrice,
    cost,
    fee,
    raw: row,
    status: status || "Filled",
  };
}

export async function marketSellBase(
  account: ExchangeAccount,
  env: Env,
  symbol: string,
  baseAmount: number,
): Promise<OrderResult> {
  const creds = await credentialsOf(account, env);
  const market = toExchangeSymbol(account.exchange, symbol);
  const base = baseUrl(account.exchange, !!account.is_testnet);
  const price = await fetchPrice(account.exchange, symbol);

  if (account.exchange === "bybit") {
    const ts = Date.now().toString();
    const recv = "20000";
    const body = JSON.stringify({
      category: "spot",
      symbol: market,
      side: "Sell",
      orderType: "Market",
      qty: String(round(baseAmount, 8)),
    });
    const sign = await hmacSha256Hex(creds.apiSecret, ts + creds.apiKey + recv + body);
    const data = await fetchJson(`${base}/v5/order/create`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-BAPI-API-KEY": creds.apiKey,
        "X-BAPI-TIMESTAMP": ts,
        "X-BAPI-RECV-WINDOW": recv,
        "X-BAPI-SIGN": sign,
      },
      body,
    });
    if (data.retCode !== 0) throw new Error(`${data.retCode}: ${data.retMsg}`);
    return { id: data.result?.orderId || "bybit", amount: baseAmount, price, cost: baseAmount * price, fee: 0, raw: data };
  }

  if (account.exchange === "binance") {
    const query = `symbol=${market}&side=SELL&type=MARKET&quantity=${round(baseAmount, 8)}&timestamp=${Date.now()}&recvWindow=20000`;
    const sign = await hmacSha256Hex(creds.apiSecret, query);
    const data = await fetchJson(`${base}/api/v3/order?${query}&signature=${sign}`, {
      method: "POST",
      headers: { "X-MBX-APIKEY": creds.apiKey },
    });
    const filled = Number(data.executedQty || baseAmount);
    const cost = Number(data.cummulativeQuoteQty || baseAmount * price);
    return { id: String(data.orderId), amount: filled, price: filled ? cost / filled : price, cost, fee: 0, raw: data };
  }

  if (account.exchange === "okx") {
    const path = "/api/v5/trade/order";
    const body = JSON.stringify({
      instId: market,
      tdMode: "cash",
      side: "sell",
      ordType: "market",
      sz: String(round(baseAmount, 8)),
    });
    const ts = new Date().toISOString();
    const sign = await hmacSha256Base64(creds.apiSecret, ts + "POST" + path + body);
    const data = await fetchJson(`${base}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "OK-ACCESS-KEY": creds.apiKey,
        "OK-ACCESS-SIGN": sign,
        "OK-ACCESS-TIMESTAMP": ts,
        "OK-ACCESS-PASSPHRASE": creds.passphrase,
        ...(account.is_testnet ? { "x-simulated-trading": "1" } : {}),
      },
      body,
    });
    if (data.code !== "0") throw new Error(`${data.code}: ${data.msg}`);
    return { id: data.data?.[0]?.ordId || "okx", amount: baseAmount, price, cost: baseAmount * price, fee: 0, raw: data };
  }

  if (account.exchange === "mexc") {
    const query = `symbol=${market}&side=SELL&type=MARKET&quantity=${round(baseAmount, 8)}&timestamp=${Date.now()}&recvWindow=20000`;
    const sign = await hmacSha256Hex(creds.apiSecret, query);
    const data = await fetchJson(`${base}/api/v3/order?${query}&signature=${sign}`, {
      method: "POST",
      headers: { "X-MEXC-APIKEY": creds.apiKey },
    });
    const filled = Number(data.executedQty || baseAmount);
    const cost = Number(data.cummulativeQuoteQty || baseAmount * price);
    return { id: String(data.orderId), amount: filled, price: filled ? cost / filled : price, cost, fee: 0, raw: data };
  }

  throw new Error(`Unsupported exchange ${account.exchange}`);
}

export function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

// --- Limit orders ----------------------------------------------------------

export async function limitBuyQuote(
  account: ExchangeAccount,
  env: Env,
  symbol: string,
  quoteAmount: number,
  limitPrice: number,
): Promise<OrderResult> {
  if (!(limitPrice > 0)) throw new Error("Укажите корректную цену входа");
  const creds = await credentialsOf(account, env);
  const market = toExchangeSymbol(account.exchange, symbol);
  const base = baseUrl(account.exchange, !!account.is_testnet);
  const quantity = round(quoteAmount / limitPrice, 8);

  if (account.exchange === "bybit") {
    const ts = Date.now().toString();
    const recv = "20000";
    const body = JSON.stringify({
      category: "spot",
      symbol: market,
      side: "Buy",
      orderType: "Limit",
      qty: String(quantity),
      price: String(limitPrice),
      timeInForce: "GTC",
    });
    const sign = await hmacSha256Hex(creds.apiSecret, ts + creds.apiKey + recv + body);
    const data = await fetchJson(`${base}/v5/order/create`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-BAPI-API-KEY": creds.apiKey,
        "X-BAPI-TIMESTAMP": ts,
        "X-BAPI-RECV-WINDOW": recv,
        "X-BAPI-SIGN": sign,
      },
      body,
    });
    if (data.retCode !== 0) throw new Error(`${data.retCode}: ${data.retMsg}`);
    return {
      id: data.result?.orderId || "bybit",
      amount: quantity,
      price: limitPrice,
      cost: quoteAmount,
      fee: 0,
      raw: data,
      status: "pending",
    };
  }

  if (account.exchange === "binance") {
    const query = `symbol=${market}&side=BUY&type=LIMIT&timeInForce=GTC&quantity=${quantity}&price=${round(limitPrice, 8)}&timestamp=${Date.now()}&recvWindow=20000`;
    const sign = await hmacSha256Hex(creds.apiSecret, query);
    const data = await fetchJson(`${base}/api/v3/order?${query}&signature=${sign}`, {
      method: "POST",
      headers: { "X-MBX-APIKEY": creds.apiKey },
    });
    return {
      id: String(data.orderId),
      amount: quantity,
      price: limitPrice,
      cost: quoteAmount,
      fee: 0,
      raw: data,
      status: String(data.status || "pending").toLowerCase(),
    };
  }

  if (account.exchange === "okx") {
    const path = "/api/v5/trade/order";
    const body = JSON.stringify({
      instId: market,
      tdMode: "cash",
      side: "buy",
      ordType: "limit",
      sz: String(quantity),
      px: String(limitPrice),
    });
    const ts = new Date().toISOString();
    const sign = await hmacSha256Base64(creds.apiSecret, ts + "POST" + path + body);
    const data = await fetchJson(`${base}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "OK-ACCESS-KEY": creds.apiKey,
        "OK-ACCESS-SIGN": sign,
        "OK-ACCESS-TIMESTAMP": ts,
        "OK-ACCESS-PASSPHRASE": creds.passphrase,
        ...(account.is_testnet ? { "x-simulated-trading": "1" } : {}),
      },
      body,
    });
    if (data.code !== "0") throw new Error(`${data.code}: ${data.msg}`);
    return {
      id: data.data?.[0]?.ordId || "okx",
      amount: quantity,
      price: limitPrice,
      cost: quoteAmount,
      fee: 0,
      raw: data,
      status: "pending",
    };
  }

  throw new Error(`Unsupported exchange ${account.exchange}`);
}

export async function limitSellBase(
  account: ExchangeAccount,
  env: Env,
  symbol: string,
  baseAmount: number,
  limitPrice: number,
): Promise<OrderResult> {
  if (!(limitPrice > 0)) throw new Error("Укажите корректную цену выхода");
  const creds = await credentialsOf(account, env);
  const market = toExchangeSymbol(account.exchange, symbol);
  const base = baseUrl(account.exchange, !!account.is_testnet);

  if (account.exchange === "bybit") {
    const ts = Date.now().toString();
    const recv = "20000";
    const body = JSON.stringify({
      category: "spot",
      symbol: market,
      side: "Sell",
      orderType: "Limit",
      qty: String(round(baseAmount, 8)),
      price: String(limitPrice),
      timeInForce: "GTC",
    });
    const sign = await hmacSha256Hex(creds.apiSecret, ts + creds.apiKey + recv + body);
    const data = await fetchJson(`${base}/v5/order/create`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-BAPI-API-KEY": creds.apiKey,
        "X-BAPI-TIMESTAMP": ts,
        "X-BAPI-RECV-WINDOW": recv,
        "X-BAPI-SIGN": sign,
      },
      body,
    });
    if (data.retCode !== 0) throw new Error(`${data.retCode}: ${data.retMsg}`);
    return {
      id: data.result?.orderId || "bybit",
      amount: baseAmount,
      price: limitPrice,
      cost: baseAmount * limitPrice,
      fee: 0,
      raw: data,
      status: "pending",
    };
  }

  if (account.exchange === "binance") {
    const query = `symbol=${market}&side=SELL&type=LIMIT&timeInForce=GTC&quantity=${round(baseAmount, 8)}&price=${round(limitPrice, 8)}&timestamp=${Date.now()}&recvWindow=20000`;
    const sign = await hmacSha256Hex(creds.apiSecret, query);
    const data = await fetchJson(`${base}/api/v3/order?${query}&signature=${sign}`, {
      method: "POST",
      headers: { "X-MBX-APIKEY": creds.apiKey },
    });
    return {
      id: String(data.orderId),
      amount: baseAmount,
      price: limitPrice,
      cost: baseAmount * limitPrice,
      fee: 0,
      raw: data,
      status: String(data.status || "pending").toLowerCase(),
    };
  }

  if (account.exchange === "okx") {
    const path = "/api/v5/trade/order";
    const body = JSON.stringify({
      instId: market,
      tdMode: "cash",
      side: "sell",
      ordType: "limit",
      sz: String(round(baseAmount, 8)),
      px: String(limitPrice),
    });
    const ts = new Date().toISOString();
    const sign = await hmacSha256Base64(creds.apiSecret, ts + "POST" + path + body);
    const data = await fetchJson(`${base}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "OK-ACCESS-KEY": creds.apiKey,
        "OK-ACCESS-SIGN": sign,
        "OK-ACCESS-TIMESTAMP": ts,
        "OK-ACCESS-PASSPHRASE": creds.passphrase,
        ...(account.is_testnet ? { "x-simulated-trading": "1" } : {}),
      },
      body,
    });
    if (data.code !== "0") throw new Error(`${data.code}: ${data.msg}`);
    return {
      id: data.data?.[0]?.ordId || "okx",
      amount: baseAmount,
      price: limitPrice,
      cost: baseAmount * limitPrice,
      fee: 0,
      raw: data,
      status: "pending",
    };
  }

  throw new Error(`Unsupported exchange ${account.exchange}`);
}

