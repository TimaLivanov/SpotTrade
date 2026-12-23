/**
 * Free, reputable news background for the AI entry filter.
 *
 * Replaces the old `enhanced_exits.ts` dead code, which asked Groq to "analyze
 * the situation" without giving it any actual news (pure hallucination) and
 * called the model per trade. This module is deliberately cache-first:
 *
 *   • six free RSS feeds — central banks (Fed, ECB) and established crypto
 *     outlets (CoinDesk, Cointelegraph, Decrypt, The Block) — are fetched at
 *     most once per 15 minutes and stored in settings (D1);
 *   • one batched Groq summary of the stored headlines is produced at most
 *     once per hour, with a small max_tokens cap; on failure the last good
 *     summary is kept;
 *   • trading checks read the cached digest from D1 — zero extra requests per
 *     signal, so the 50-request/cycle budget and Groq token spend stay flat.
 *
 * The digest is context, not a price oracle: the model only classifies the
 * supplied headlines and never sees a trading decision.
 */
import { groqChat, parseJsonObject } from "./ai";
import { getSetting, setSetting } from "./db";
import { noteSubrequests, subrequestBudgetLeft } from "./exchanges";
import type { Env } from "./types";

export interface NewsFeed {
  name: string;
  url: string;
}

/** Free, official / established sources only: no social rumors or paid feeds. */
export const NEWS_FEEDS: NewsFeed[] = [
  { name: "Fed", url: "https://www.federalreserve.gov/feeds/press_all.xml" },
  { name: "ECB", url: "https://www.ecb.europa.eu/rss/press.html" },
  { name: "CoinDesk", url: "https://www.coindesk.com/arc/outboundfeeds/rss/" },
  { name: "Cointelegraph", url: "https://cointelegraph.com/rss" },
  { name: "Decrypt", url: "https://decrypt.co/feed" },
  { name: "The Block", url: "https://www.theblock.co/rss.xml" },
];

export interface NewsItem {
  id: string;
  title: string;
  source: string;
  link: string;
  published_at: number;
}

export type NewsSentiment = "positive" | "neutral" | "negative";
export type NewsImpact = "high" | "medium" | "low";
export type NewsDirection = "bullish" | "bearish" | "neutral";

export interface NewsEvent {
  id: string;
  title: string;
  /** Russian translation of the headline produced by the digest model. */
  title_ru?: string;
  source: string;
  published_at: number;
  impact: NewsImpact;
  direction: NewsDirection;
  assets: string[];
  /** One-sentence explanation of what the event affects (no price forecast). */
  effect?: string;
}

export interface NewsAnalysis {
  at: number;
  sentiment: NewsSentiment;
  /** 0 = calm background, 1 = severe negative/event risk. */
  risk: number;
  summary: string;
  events: NewsEvent[];
  model: string;
  /** Bumped when the prompt schema changes (3 adds `title_ru`). */
  version?: number;
}

export interface NewsState {
  fetched_at: number;
  attempted_at: number;
  items: NewsItem[];
  analysis: NewsAnalysis | null;
  last_error?: string;
  analysis_error?: string;
  analysis_failed_at?: number;
}

/** Digest handed to the entry AI prompt / API; small enough not to bloat tokens. */
export interface NewsDigest {
  at: number;
  sentiment: NewsSentiment;
  risk: number;
  summary: string;
  events: NewsEvent[];
}

const STATE_KEY = "news_state_v1";
const ANALYSIS_VERSION = 4;
const FEED_TTL_MS = 15 * 60_000;
const ANALYSIS_TTL_MS = 60 * 60_000;
const ANALYSIS_RETRY_MS = 5 * 60_000;
const DIGEST_MAX_AGE_MS = 6 * 60 * 60_000;
const RETENTION_MS = 72 * 60 * 60_000;
const MAX_ITEMS = 80;
const MAX_PROMPT_ITEMS = 15;
const FEED_TIMEOUT_MS = 8_000;

function emptyState(): NewsState {
  return { fetched_at: 0, attempted_at: 0, items: [], analysis: null };
}

async function loadNewsState(env: Env): Promise<NewsState> {
  try {
    const raw = await getSetting(env.DB, STATE_KEY, "");
    if (!raw) return emptyState();
    const parsed = JSON.parse(raw) as Partial<NewsState>;
    return {
      fetched_at: Number(parsed.fetched_at) || 0,
      attempted_at: Number(parsed.attempted_at) || 0,
      items: Array.isArray(parsed.items) ? parsed.items.slice(0, MAX_ITEMS) : [],
      analysis: parsed.analysis && typeof parsed.analysis === "object" ? (parsed.analysis as NewsAnalysis) : null,
      last_error: typeof parsed.last_error === "string" ? parsed.last_error : undefined,
      analysis_error: typeof parsed.analysis_error === "string" ? parsed.analysis_error : undefined,
      analysis_failed_at: Number(parsed.analysis_failed_at) || undefined,
    };
  } catch {
    return emptyState();
  }
}

async function saveNewsState(env: Env, state: NewsState): Promise<void> {
  await setSetting(env.DB, STATE_KEY, JSON.stringify(state));
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  hellip: "…",
};

function cleanText(raw: string): string {
  let text = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  text = text.replace(/<[^>]*>/g, " ");
  text = text.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (whole, code: string) => {
    if (code.startsWith("#x") || code.startsWith("#X")) {
      const n = Number.parseInt(code.slice(2), 16);
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    if (code.startsWith("#")) {
      const n = Number.parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
  return text.replace(/\s+/g, " ").trim();
}

function tagValue(block: string, tag: string): string {
  const match = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return match ? cleanText(match[1]) : "";
}

function hashText(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function parseFeed(xml: string, source: string, now: number): NewsItem[] {
  const blocks = xml.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi) ?? [];
  const out: NewsItem[] = [];
  for (const block of blocks.slice(0, 25)) {
    const title = tagValue(block, "title").slice(0, 220);
    if (!title) continue;
    let link = tagValue(block, "link");
    if (!link) {
      const href = block.match(/<link[^>]*href=["']([^"']+)["']/i)?.[1] ?? "";
      link = cleanText(href);
    }
    const rawDate = tagValue(block, "pubDate") || tagValue(block, "published") || tagValue(block, "updated");
    const parsedDate = Date.parse(rawDate);
    const publishedAt = Number.isFinite(parsedDate) ? Math.min(parsedDate, now) : now;
    if (now - publishedAt > RETENTION_MS) continue;
    out.push({
      id: hashText(`${source}|${title}`),
      title,
      source,
      link: link.slice(0, 300),
      published_at: publishedAt,
    });
  }
  return out;
}

async function fetchFeed(feed: NewsFeed, now: number): Promise<NewsItem[]> {
  if (subrequestBudgetLeft() < 1) return [];
  noteSubrequests(1);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FEED_TIMEOUT_MS);
  try {
    const response = await fetch(feed.url, {
      headers: {
        Accept: "application/rss+xml, application/xml, text/xml, */*",
        "User-Agent": "SpotTraderAI/1.0 (news digest; +https://spot-trader.geniy-2012.workers.dev)",
      },
      signal: controller.signal,
    });
    if (!response.ok) return [];
    return parseFeed(await response.text(), feed.name, now);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function mergeItems(existing: NewsItem[], fresh: NewsItem[], now: number): NewsItem[] {
  const byId = new Map<string, NewsItem>();
  const byLink = new Set<string>();
  for (const item of [...fresh, ...existing]) {
    if (!item || typeof item.title !== "string" || !item.title) continue;
    if (now - Number(item.published_at || 0) > RETENTION_MS) continue;
    const linkKey = item.link ? item.link.replace(/[?#].*$/, "").replace(/\/+$/, "") : "";
    if (linkKey && byLink.has(linkKey)) continue;
    if (byId.has(item.id)) continue;
    if (linkKey) byLink.add(linkKey);
    byId.set(item.id, item);
  }
  return [...byId.values()].sort((a, b) => b.published_at - a.published_at).slice(0, MAX_ITEMS);
}

function analysisDue(state: NewsState, now: number): boolean {
  if (!state.items.length) return false;
  if (state.analysis_failed_at && now - state.analysis_failed_at < ANALYSIS_RETRY_MS) return false;
  const newest = state.items[0]?.published_at ?? 0;
  if (state.analysis) {
    // One-off re-analysis after a schema change (adds per-event `effect`).
    if ((state.analysis.version ?? 1) < ANALYSIS_VERSION) return true;
    if (now - state.analysis.at < ANALYSIS_TTL_MS) return false;
    // Only spend a Groq call when there are headlines newer than the last summary.
    return newest > state.analysis.at;
  }
  return !state.analysis_failed_at || now - state.analysis_failed_at >= ANALYSIS_RETRY_MS;
}

async function analyzeNews(
  env: Env,
  state: NewsState,
  now: number,
): Promise<void> {
  if (subrequestBudgetLeft() < 2) return;
  const recent = state.items
    .filter((item) => now - item.published_at <= 24 * 60 * 60_000)
    .slice(0, MAX_PROMPT_ITEMS);
  if (!recent.length) return;
  const lines = recent
    .map((item, i) => {
      const hours = Math.max(0, Math.round((now - item.published_at) / 360_000) / 10);
      return `[${i}] (${item.source}, ${hours} ч назад) ${item.title.slice(0, 180)}`;
    })
    .join("\n");
  const model = env.GROQ_MODEL || "openai/gpt-oss-120b";
  try {
    const content = await groqChat(
      env,
      [
        {
          role: "system",
          content:
            "Ты новостной аналитик крипторынка. Тебе дан список заголовков с источниками и временем. " +
            "Не выдумывай факты, которых нет в заголовках; не давай прогнозов цены; не путай слухи с фактами. " +
            "Оцени только общий тон фона для крипторынка и выдели до 5 самых значимых событий. " +
            "Верни СТРОГО JSON без текста вокруг:\n" +
            '{"sentiment":"positive|neutral|negative","risk":0.0,"summary":"1-2 предложения на русском",' +
            '"events":[{"id":0,"title_ru":"перевод заголовка на русском","impact":"high|medium|low","direction":"bullish|bearish|neutral","assets":["BTC"],"effect":"1 предложение: на что влияет новость и для кого это риск или поддержка; без прогноза цены"}]}\n' +
            "risk 0..1: 0 — спокойный фон, 1 — сильный негатив/крупное событие. " +
            "impact: high только для действительно крупных событий (регулятор, крупный взлом, ставка ЦБ), иначе medium/low. " +
            "assets — тикеры монет (BTC, ETH...) или [\"MARKET\"], если событие общерыночное. " +
            "КРИТИЧНО: поле title_ru должно быть ПЕРЕВОДОМ заголовка на русский язык (кириллица), а не копией английского текста. " +
            "Даже если в заголовке есть названия компаний, агентств и тикеры (SEC, CFTC, OCC, GENIUS Act, Bitcoin, $47K), переведи все остальные слова; имена и аббревиатуры можно оставить латиницей. " +
            "Пример: title «Bitcoin trades near $47K as US inflation fuels rate hike expectations» → title_ru «Биткоин торгуется около $47 тыс. на фоне ожиданий повышения ставки из-за инфляции в США». " +
            "title_ru не может совпадать с исходным английским заголовком. " +
            "effect — коротко и по-русски, только по сути заголовка: например «санкции против биржи — риск ликвидности для всего рынка», «ставка ФРС — давление на рисковые активы», «партнёрство — локальный позитив для монеты». Не выдумывай цифры и не предсказывай цену. " +
            "Если заголовки нейтральные — sentiment=neutral, risk<=0.3, events=[].",
        },
        { role: "user", content: `Заголовки за последние 24 часа:\n${lines}` },
      ],
      { json: true, temperature: 0.1, maxTokens: 900 },
    );
    const parsed = parseJsonObject<any>(content);
    if (!parsed) throw new Error("ИИ вернул ответ без JSON");
    const sentiment: NewsSentiment = ["positive", "neutral", "negative"].includes(parsed.sentiment)
      ? parsed.sentiment
      : "neutral";
    const risk = Math.max(0, Math.min(1, Number(parsed.risk) || 0));
    const summary = cleanText(String(parsed.summary || "")).slice(0, 320);
    const events: NewsEvent[] = [];
    if (Array.isArray(parsed.events)) {
      for (const raw of parsed.events.slice(0, 6)) {
        const index = Number(raw?.id);
        if (!Number.isInteger(index) || index < 0 || index >= recent.length) continue;
        const item = recent[index];
        if (events.some((e) => e.id === item.id)) continue;
        const impact: NewsImpact = ["high", "medium", "low"].includes(raw?.impact) ? raw.impact : "low";
        const direction: NewsDirection = ["bullish", "bearish", "neutral"].includes(raw?.direction)
          ? raw.direction
          : "neutral";
        const assets = Array.isArray(raw?.assets)
          ? raw.assets
              .map((a: unknown) => String(a).toUpperCase().replace(/[^A-Z0-9]/g, ""))
              .filter(Boolean)
              .slice(0, 5)
          : [];
        const titleRu = cleanText(String(raw?.title_ru || "")).slice(0, 220);
        events.push({
          id: item.id,
          title: item.title,
          ...(titleRu ? { title_ru: titleRu } : {}),
          source: item.source,
          published_at: item.published_at,
          impact,
          direction,
          assets,
          effect: cleanText(String(raw?.effect || "")).slice(0, 240),
        });
      }
    }
    state.analysis = { at: now, sentiment, risk, summary, events, model, version: ANALYSIS_VERSION };
    state.analysis_error = undefined;
    state.analysis_failed_at = undefined;
  } catch (error) {
    state.analysis_error = (error instanceof Error ? error.message : String(error)).slice(0, 300);
    state.analysis_failed_at = now;
  }
}

/**
 * Refresh the cached feed and (if due) the batched AI summary. Called from the
 * cron after the market cycle; cheap no-op when everything is fresh. Never
 * throws into the caller's cycle: failures are stored on the state.
 */
export async function refreshNewsIfDue(env: Env, now = Date.now(), force = false): Promise<NewsState> {
  let state = await loadNewsState(env);
  const lastAttempt = Math.max(state.fetched_at, state.attempted_at);
  const fetchDue = force || now - lastAttempt >= FEED_TTL_MS;
  let changed = false;

  if (fetchDue) {
    // Leave room for the Groq summary call too; if the cycle already spent the
    // budget, try again next minute (state is untouched, so it stays due).
    if (subrequestBudgetLeft() < NEWS_FEEDS.length + 2) return state;
    const results = await Promise.all(NEWS_FEEDS.map((feed) => fetchFeed(feed, now)));
    const fresh = results.flat();
    state.attempted_at = now;
    changed = true;
    if (fresh.length) {
      state.items = mergeItems(state.items, fresh, now);
      state.fetched_at = now;
      state.last_error = undefined;
    } else {
      state.last_error = "ни один новостной источник не ответил";
    }
    // Drop expired headlines even when a feed failed.
    state.items = state.items.filter((item) => now - item.published_at <= RETENTION_MS);
  }

  if (analysisDue(state, now)) {
    await analyzeNews(env, state, now);
    changed = true;
  }

  if (changed) await saveNewsState(env, state);
  return state;
}

/** Cached digest for the AI prompt/trading context; null when absent or stale. */
export async function getNewsDigest(env: Env): Promise<NewsDigest | null> {
  const state = await loadNewsState(env);
  const analysis = state.analysis;
  if (!analysis) return null;
  if (Date.now() - analysis.at > DIGEST_MAX_AGE_MS) return null;
  return {
    at: analysis.at,
    sentiment: analysis.sentiment,
    risk: analysis.risk,
    summary: analysis.summary,
    events: analysis.events.filter((e) => e.impact !== "low").slice(0, 4),
  };
}

/** Public snapshot for the authenticated /api/v1/news endpoint. */
export async function newsSnapshot(env: Env): Promise<{
  state: NewsState;
  digest: NewsDigest | null;
}> {
  const state = await loadNewsState(env);
  return { state, digest: await getNewsDigest(env) };
}
