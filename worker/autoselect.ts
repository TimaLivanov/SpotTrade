/**
 * Automatic coin selection for bots.
 *
 * Once a day (after the daily close) every bot with `auto_select` re-picks the
 * coins it trades: the most liquid spot pairs are ranked by relative strength
 * against BTC over the strategy's strength window, the bot keeps up to N coins
 * that are at least as strong as BTC, and a coin already in the bot is dropped
 * only when it falls out of the top N by a margin (hysteresis) or turns weaker
 * than BTC. Coins with an open position are never dropped — they stay until the
 * next review. Every replacement is logged and sent to Telegram.
 *
 * The review is read-only for the market: it uses the shared daily candle cache
 * (`candle_cache`, TTL 1 day), so a cold pool costs one request per coin and a
 * warm one costs none. The pool is capped so one review always fits the
 * per-invocation subrequest budget.
 */
import { getSetting, logEvent } from "./db";
import { resolveBotConfig } from "./engine";
import {
  allSourcesPaused,
  fetchCandles,
  subrequestBudgetLeft,
  toCanonicalSymbol,
  tradablePairs,
  type Ticker,
} from "./exchanges";
import {
  applyStyle,
  classifyCoinStyle,
  isAdaptiveEngine,
  normalizeCoinStyle,
  saveCoinProfiles,
  styleLabel,
  type CoinProfileRow,
  type StyleReading,
} from "./profiles";
import { relativeStrength } from "./indicators";
import { notify } from "./notify";
import { DAILY_TIMEFRAME, timeframeMs } from "./timeframes";
import { isTradableBase } from "./universe";
import type { BotRow, Env, ExchangeAccount, StrategyConfig } from "./types";

/** Selectable sizes of the auto-selected composition. */
export const AUTO_SELECT_COUNTS = [10, 20] as const;
export const AUTO_SELECT_DEFAULT_COUNT = 20;
/** Most liquid pairs considered as candidates (by 24h turnover). */
const POOL_TOP = 30;
/** Hard cap on coins evaluated per review: keeps a cold cache inside the budget. */
const POOL_CAP = 36;
/** A held coin is dropped only when it ranks below N + this margin. */
const HYSTERESIS = 3;
/** Benchmark for relative strength; never a candidate itself. */
export const BENCHMARK = "BTC/USDT";
/** Strength window for strategies that have none of their own. */
const DEFAULT_WINDOW_DAYS = 15;
const DAILY_LIMIT = 90;
/** Requests a cold review may need: pairs list + tickers + BTC + the whole pool. */
export const REVIEW_BUDGET = POOL_CAP + 4;
/**
 * Minimum budget a review needs to start. Daily candles are cached as they
 * are fetched, so a review can span several ticks when the cycle has already
 * spent most of this invocation's 50 requests — it resumes from cache.
 */
export const AUTO_SELECT_MIN_BUDGET = 6;

export interface AutoSelectChange {
  symbol: string;
  rs: number | null;
  reason: string;
}

export interface AutoSelectResult {
  at: string;
  window_days: number;
  rs_min: number;
  count: number;
  /** Coins evaluated (with or without data). */
  pool: number;
  /** Coins that got a strength reading. */
  ranked: number;
  symbols: string[];
  /** The kept coins with their strength reading and rank (what the UI lists). */
  composition: AutoSelectChange[];
  added: AutoSelectChange[];
  removed: AutoSelectChange[];
  held: AutoSelectChange[];
  note: string | null;
}

/** A review either produced a result or was skipped for a stated reason. */
export type AutoSelectOutcome = { result: AutoSelectResult; skipped?: undefined } | { result?: undefined; skipped: string };

export function normalizeCount(value: unknown): number {
  const n = Number(value);
  return (AUTO_SELECT_COUNTS as readonly number[]).includes(n) ? n : AUTO_SELECT_DEFAULT_COUNT;
}

/** Liquid, independently tradable spot coins sorted by 24h turnover. */
export async function liquidCoins(
  exchange: string,
  quote = "USDT",
): Promise<{ source: string; pairs_total: number; tickers: Ticker[]; pairs: Set<string> }> {
  const { source, pairs, pairs_total, tickers } = await tradablePairs(exchange, quote);
  const liquid = tickers
    .filter((t) => pairs.has(t.symbol) && t.price > 0 && t.volumeQuote24h > 0 && isTradableBase(t.base))
    .sort((a, b) => b.volumeQuote24h - a.volumeQuote24h);
  return { source, pairs_total, tickers: liquid, pairs };
}

async function fallbackLiquidCoins(env: Env, count: number, current: string[]): Promise<{ pairs: Set<string>; tickers: Ticker[]; source: string } | null> {
  try {
    const raw = await getSetting(env.DB, "market_pulse", "");
    if (!raw) return null;
    const stored = JSON.parse(raw);
    const data = stored?.data;
    const leaders = Array.isArray(data?.leaders) ? data.leaders : [];
    const symbols = [...new Set([...current, ...leaders.map((l: any) => String(l.symbol)).filter((s: string) => s.includes("/"))])]
      .filter((s) => isTradableBase(s.split("/")[0]))
      .slice(0, Math.max(count, 36));
    if (!symbols.length) return null;
    const pairs = new Set(symbols);
    const tickers: Ticker[] = symbols.map((symbol) => {
      const leader = leaders.find((l: any) => l.symbol === symbol);
      return { symbol, base: symbol.split("/")[0], quote: "USDT", price: Number(leader?.price || 0), change24h: Number(leader?.change24h || 0), high24h: 0, low24h: 0, volumeQuote24h: Number(leader?.volume24h || 0) };
    });
    return { pairs, tickers, source: "stored-pulse-fallback" };
  } catch {
    return null;
  }
}

function parseSymbols(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((s) => toCanonicalSymbol(String(s))).filter((s) => s.includes("/")) : [];
  } catch {
    return [];
  }
}

function strengthParams(config: StrategyConfig): { windowDays: number; rsMin: number } {
  if (isAdaptiveEngine(config)) {
    // A style bot reads the strength window from its own style template.
    const effective = config.kind === "style" && config.style ? applyStyle(config, config.style) : config;
    const p = effective.indicators.adaptive;
    return {
      windowDays: p.rsDays > 0 ? Math.round(p.rsDays) : DEFAULT_WINDOW_DAYS,
      rsMin: p.rsMin > 0 ? p.rsMin : 1,
    };
  }
  return { windowDays: DEFAULT_WINDOW_DAYS, rsMin: 1 };
}

/**
 * Re-pick the bot's coins. The bot's composition is left exactly as it was when
 * the review is skipped (data sources paused, BTC history missing, budget gone).
 */
export async function autoSelectCoins(
  env: Env,
  bot: BotRow,
  account: ExchangeAccount,
  config: StrategyConfig,
  openSymbols: Set<string>,
  forbidden: Set<string> = new Set(),
): Promise<AutoSelectOutcome> {
  const { windowDays, rsMin } = strengthParams(config);
  const count = normalizeCount(bot.auto_select_count);
  const current = parseSymbols(bot.symbols);
  // A disjoint bot must not pick coins another running bot holds, so it looks
  // deeper than the default top-30 pool to still find `count` candidates.
  const poolCap = forbidden.size ? Math.max(POOL_CAP, count + forbidden.size + 4) : POOL_CAP;
  const paused = allSourcesPaused();
  if (paused) return { skipped: `источники данных на паузе (${paused})` };
  if (subrequestBudgetLeft() < AUTO_SELECT_MIN_BUDGET) {
    return { skipped: `мало запросов в этом цикле (${subrequestBudgetLeft()} из ${AUTO_SELECT_MIN_BUDGET})` };
  }

  const { pairs, tickers } = await liquidCoins(account.exchange);
  // Current coins are always evaluated (they may need to go); the most liquid
  // candidates fill the rest of the pool up to the cap. A current coin the venue
  // no longer lists is not fetched — it is dropped by the pair check below.
  const pool: string[] = [];
  for (const s of current) {
    if (!pairs.has(s) || pool.includes(s)) continue;
    // A forbidden coin without an open position is dropped before reading its
    // history: the review does not need it and every miss costs a request.
    if (forbidden.has(s) && !openSymbols.has(s)) continue;
    pool.push(s);
  }
  for (const t of tickers) {
    if (pool.length >= poolCap) break;
    if (t.symbol === BENCHMARK || forbidden.has(t.symbol) || pool.includes(t.symbol)) continue;
    pool.push(t.symbol);
  }

  const dayStart = Math.floor(Date.now() / timeframeMs(DAILY_TIMEFRAME)) * timeframeMs(DAILY_TIMEFRAME);
  const closedCloses = (candles: { ts: number; close: number }[]): number[] =>
    candles.filter((c) => c.ts < dayStart).map((c) => c.close);

  let btcCloses: number[] = [];
  try {
    btcCloses = closedCloses(await fetchCandles(env, account.exchange, BENCHMARK, DAILY_TIMEFRAME, DAILY_LIMIT));
  } catch (error) {
    return { skipped: `нет дневных свечей BTC (${error instanceof Error ? error.message : error})` };
  }
  if (btcCloses.length <= windowDays) {
    return { skipped: `мало дневных свечей BTC (${btcCloses.length} ≤ ${windowDays})` };
  }

  const rs = new Map<string, number | null>();
  const styles = new Map<string, StyleReading>();
  // 30-day return feeds the same coin-trend rule as market_filter.ts: a coin
  // that is falling over 30 days is not a dip, so the review must not put it
  // into the bot just for the runtime filter to reject every setup.
  const ret30 = new Map<string, number | null>();
  const minRet30 = config.marketFilter?.enabled === false ? 0 : Number(config.marketFilter?.minCoinReturn30dPct ?? 0);
  for (const symbol of pool) {
    if (subrequestBudgetLeft() < 1) {
      return { skipped: `исчерпан бюджет запросов (${rs.size} из ${pool.length} монет оценено)` };
    }
    try {
      const closes = closedCloses(await fetchCandles(env, account.exchange, symbol, DAILY_TIMEFRAME, DAILY_LIMIT));
      rs.set(symbol, closes.length > windowDays ? relativeStrength(closes, btcCloses, windowDays) : null);
      if (closes.length >= 31) {
        const now = closes[closes.length - 1];
        const past = closes[closes.length - 31];
        ret30.set(symbol, past > 0 ? ((now - past) / past) * 100 : null);
      }
      if (closes.length >= 16) styles.set(symbol, classifyCoinStyle(closes));
    } catch {
      rs.set(symbol, null);
    }
  }
  // Profiles are refreshed for every coin that had daily history, so the
  // profile bot (kind "profile") and style bots share one daily classification.
  await saveCoinProfiles(
    env,
    [...styles.entries()].map(([symbol, s]) => ({ symbol, ...s }) as CoinProfileRow),
  );
  const requiredStyle = config.kind === "style" ? normalizeCoinStyle(config.style) : null;

  const ranked = [...rs.entries()]
    .filter((e): e is [string, number] => e[1] !== null && Number.isFinite(e[1]))
    .sort((a, b) => b[1] - a[1]);
  const rank = new Map(ranked.map(([s], i) => [s, i + 1] as const));
  const target = ranked
    .filter(([s]) => !forbidden.has(s) && (rs.get(s) ?? 0) >= rsMin)
    .filter(([s]) => {
      if (!(minRet30 < 0)) return true;
      const r = ret30.get(s);
      return r === undefined || r === null || r >= minRet30;
    })
    .filter(([s]) => !requiredStyle || styles.get(s)?.style === requiredStyle)
    .filter(([s]) => config.kind !== "profile" || styles.get(s)?.style !== "avoid")
    .slice(0, count)
    .map(([s]) => s);

  // No reading at all means the venue gave no daily data (a 30-second OKX pause
  // hit mid-review, empty pages). Writing the empty result over a working
  // composition would leave the bot with nothing to trade until the next day,
  // so keep the old list and let the next tick try again.
  if (!ranked.length) {
    return { skipped: `нет дневных данных по пулу (${pool.length} монет) — состав не изменён` };
  }

  const heldSet = new Set(openSymbols);
  const keptSet = new Set<string>();
  const removed: AutoSelectChange[] = [];
  const held: AutoSelectChange[] = [];
  const added: AutoSelectChange[] = [];
  const fmt = (v: number) => `${v.toFixed(2)}×`;

  // Open positions always stay until they are closed, even if the coin is
  // forbidden now (another bot, weaker than BTC): selling a winner only to
  // satisfy the list is worse. They may temporarily push the list over `count`.
  for (const symbol of heldSet) {
    if (keptSet.has(symbol)) continue;
    keptSet.add(symbol);
    held.push({ symbol, rs: rs.get(symbol) ?? null, reason: "открытая позиция" });
  }

  // Current coins that pass every filter are candidates to stay, provided they
  // are not far outside the target rank (hysteresis). Invalid ones are dropped
  // with the exact reason.
  const eligibleCurrent = new Set<string>();
  for (const symbol of current) {
    if (heldSet.has(symbol)) continue;
    const value = rs.get(symbol) ?? null;
    const r = rank.get(symbol);
    if (forbidden.has(symbol)) {
      removed.push({ symbol, rs: null, reason: "монета уже у другого бота (непересекающийся список)" });
      continue;
    }
    if (requiredStyle && styles.get(symbol)?.style !== requiredStyle) {
      const found = styles.get(symbol)?.style;
      removed.push({
        symbol,
        rs: value,
        reason: found ? `стиль «${styleLabel(found)}» ≠ «${styleLabel(requiredStyle)}»` : "нет стиля монеты",
      });
      continue;
    }
    if (config.kind === "profile" && styles.get(symbol)?.style === "avoid") {
      removed.push({ symbol, rs: value, reason: "профиль монеты: «Не торговать» (падение)" });
      continue;
    }
    if (symbol === BENCHMARK) {
      removed.push({ symbol, rs: value, reason: "эталон — BTC не может быть сильнее самого себя" });
      continue;
    }
    if (!pairs.has(symbol)) {
      removed.push({ symbol, rs: null, reason: "нет такой пары на бирже" });
      continue;
    }
    if (value === null) {
      removed.push({ symbol, rs: null, reason: "нет дневных данных" });
      continue;
    }
    if (value < rsMin) {
      removed.push({ symbol, rs: value, reason: `не сильнее BTC за ${windowDays} дн. (${fmt(value)})` });
      continue;
    }
    {
      const r30 = ret30.get(symbol);
      if (minRet30 < 0 && r30 !== undefined && r30 !== null && r30 < minRet30) {
        removed.push({ symbol, rs: value, reason: `падает за 30 дн. (${r30.toFixed(1)}% < ${minRet30}%)` });
        continue;
      }
    }
    if (r !== undefined && r > count + HYSTERESIS) {
      removed.push({ symbol, rs: value, reason: `ранг ${r} — вне топ-${count + HYSTERESIS}` });
      continue;
    }
    eligibleCurrent.add(symbol);
  }

  // Fill the remaining slots up to exactly `count` from the strongest eligible
  // candidates (the target top-up plus current coins inside hysteresis).
  const candidatePool = new Set<string>([...target, ...eligibleCurrent]);
  const rankedPool = [...candidatePool].filter((s) => !keptSet.has(s)).sort(
    (a, b) => (rank.get(a) ?? 10_000) - (rank.get(b) ?? 10_000),
  );
  for (const symbol of rankedPool) {
    if (keptSet.size >= count) break;
    keptSet.add(symbol);
    if (current.includes(symbol)) continue;
    const coinStyle = config.kind === "profile" ? styles.get(symbol)?.style : requiredStyle;
    added.push({
      symbol,
      rs: rs.get(symbol) ?? null,
      reason: `ранг ${rank.get(symbol)} по силе за ${windowDays} дн.${coinStyle ? ` · стиль «${styleLabel(coinStyle)}»` : ""}`,
    });
  }
  // Current coins that passed the filters but fell outside the capped list.
  for (const symbol of current) {
    if (keptSet.has(symbol) || removed.some((c) => c.symbol === symbol)) continue;
    removed.push({
      symbol,
      rs: rs.get(symbol) ?? null,
      reason: `ранг ${rank.get(symbol) ?? "—"} — вне топ-${count}`,
    });
  }
  const kept = [...keptSet];
  // Strongest first; coins without a reading (held with no data) go last.
  kept.sort((a, b) => (rank.get(a) ?? 10_000) - (rank.get(b) ?? 10_000));
  const composition: AutoSelectChange[] = kept.map((symbol) => ({
    symbol,
    rs: rs.get(symbol) ?? null,
    reason: heldSet.has(symbol) ? "удержана: открытая позиция" : rank.has(symbol) ? `ранг ${rank.get(symbol)} из ${ranked.length}` : "нет дневных данных",
  }));

  const sameSet = kept.length === current.length && kept.every((s) => current.includes(s));
  const result: AutoSelectResult = {
    at: new Date().toISOString(),
    window_days: windowDays,
    rs_min: rsMin,
    count,
    pool: pool.length,
    ranked: ranked.length,
    symbols: kept,
    composition,
    added,
    removed,
    held,
    note: added.length || removed.length ? null : sameSet ? "Состав не изменился" : "Порядок обновлён",
  };

  await env.DB.prepare(
    "UPDATE bots SET symbols = ?, auto_select_at = ?, auto_select_result = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
  )
    .bind(JSON.stringify(kept), result.at, JSON.stringify(result), bot.id)
    .run();

  if (added.length || removed.length) {
    const plus = added.map((c) => `${c.symbol} (${fmt(c.rs ?? 0)})`);
    const minus = removed.map((c) => `${c.symbol}${c.rs !== null ? ` (${fmt(c.rs)})` : ""} — ${c.reason}`);
    await logEvent(
      env,
      "info",
      `Автоподбор (${windowDays} дн., пул ${pool.length}): +${plus.join(", ") || "—"}; −${minus.join(", ") || "—"}; состав ${kept.length}`,
      bot.id,
    );
    await notify(env, "autoselect", autoSelectMessage(result, bot.name), bot.id);
  } else {
    await logEvent(
      env,
      "info",
      `Автоподбор (${windowDays} дн., пул ${pool.length}): ${sameSet ? "состав не изменился" : "порядок обновлён"}, ${kept.length} монет`,
      bot.id,
    );
  }
  return { result };
}

export function autoSelectMessage(r: AutoSelectResult, botName: string): string {
  const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const fmt = (v: number | null) => (v === null ? "—" : `${v.toFixed(2)}×`);
  const line = (c: AutoSelectChange) => `${esc(c.symbol)} ${fmt(c.rs)} — ${esc(c.reason)}`;
  const parts: string[] = [
    `🔄 <b>Автоподбор монет</b>`,
    `🤖 Бот: <b>${esc(botName)}</b>`,
    `Окно силы: ${r.window_days} дн. · пул ${r.pool} монет · цель ${r.count}`,
  ];
  if (r.added.length) parts.push(`➕ <b>Добавлены (${r.added.length})</b>\n${r.added.map(line).join("\n")}`);
  if (r.removed.length) parts.push(`➖ <b>Убраны (${r.removed.length})</b>\n${r.removed.map(line).join("\n")}`);
  if (r.held.length) parts.push(`📌 Удержаны (открытая позиция): ${r.held.map((c) => esc(c.symbol)).join(", ")}`);
  parts.push(`Состав: ${r.symbols.length} монет`);
  return parts.join("\n");
}

/** Review one bot by id (API trigger). */
export async function runAutoSelectForBot(env: Env, botId: number): Promise<AutoSelectOutcome> {
  const bot = await env.DB.prepare("SELECT * FROM bots WHERE id = ?").bind(botId).first<BotRow>();
  if (!bot) throw new Error("Бот не найден");
  const account = await env.DB.prepare("SELECT * FROM exchanges WHERE id = ?")
    .bind(bot.exchange_account_id)
    .first<ExchangeAccount>();
  if (!account) throw new Error("Биржевой аккаунт не найден");
  const config = await resolveBotConfig(env, bot);
  const { results } = await env.DB.prepare(
    "SELECT DISTINCT symbol FROM positions WHERE bot_id = ? AND status = 'open' AND amount > 0",
  )
    .bind(botId)
    .all<{ symbol: string }>();
  const open = new Set(results.map((r) => toCanonicalSymbol(r.symbol)));
  const forbidden = new Set<string>();
  if (Number(bot.auto_select_disjoint ?? 0) === 1) {
    const { results: peers } = await env.DB.prepare(
      "SELECT symbols FROM bots WHERE id != ? AND status = 'running'",
    )
      .bind(botId)
      .all<{ symbols: string | null }>();
    for (const peer of peers) for (const s of parseSymbols(peer.symbols)) forbidden.add(s);
    const { results: peerPositions } = await env.DB.prepare(
      "SELECT DISTINCT symbol FROM positions WHERE status = 'open' AND amount > 0 AND bot_id IS NOT NULL AND bot_id != ?",
    )
      .bind(botId)
      .all<{ symbol: string }>();
    for (const row of peerPositions) forbidden.add(toCanonicalSymbol(row.symbol));
  }
  return autoSelectCoins(env, bot, account, config, open, forbidden);
}

/**
 * Daily cron: every running bot with auto-select on that was not reviewed today.
 * A bot is started only when the whole review fits the request budget, so with
 * a cold cache one bot is reviewed per invocation and the rest wait a minute.
 * `pending` > 0 means the caller must not mark the day as done.
 */
export async function runAutoSelectAll(env: Env): Promise<{ bots: number; changed: number; skipped: number; pending: number }> {
  const out = { bots: 0, changed: 0, skipped: 0, pending: 0 };
  const today = new Date().toISOString().slice(0, 10);
  const { results } = await env.DB.prepare(
    "SELECT id, name, auto_select_at FROM bots WHERE status = 'running' AND auto_select = 1 ORDER BY id",
  ).all<{ id: number; name: string; auto_select_at: string | null }>();
  const skippedNotes: string[] = [];
  for (const row of results) {
    if (row.auto_select_at && row.auto_select_at.slice(0, 10) === today) continue;
    out.bots += 1;
    if (subrequestBudgetLeft() < AUTO_SELECT_MIN_BUDGET) {
      out.pending += 1;
      continue;
    }
    try {
      const outcome = await runAutoSelectForBot(env, row.id);
      if (outcome.skipped !== undefined) {
        out.skipped += 1;
        out.pending += 1;
        skippedNotes.push(`«${row.name}»: ${outcome.skipped}`);
      } else if (outcome.result.added.length || outcome.result.removed.length) {
        out.changed += 1;
      }
    } catch (error) {
      out.skipped += 1;
      out.pending += 1;
      skippedNotes.push(`«${row.name}»: ${error instanceof Error ? error.message : error}`);
    }
  }
  if (skippedNotes.length) {
    await logEvent(env, "warning", `Автоподбор отложен: ${skippedNotes.join("; ")}`);
  }
  return out;
}
