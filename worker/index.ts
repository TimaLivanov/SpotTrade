import { aiChat, aiConfirmSignal, aiMarketAnalysis, buildMarketContext, selfImproveInfo } from "./ai";
import { backtestSymbol, barsForDays, summarizeBacktest, type BacktestReport } from "./backtest";
import { checkPassword, createToken, isAuthorized } from "./auth";
import { decryptSecret, encryptSecret, maskSecret } from "./crypto";
import { adminChatId, getSetting, getTradingMode, logEvent, setSetting } from "./db";
import { MIN_BUDGET_PER_BOT, resolveBotConfig, runCycle } from "./engine";
import { marketPulse, normalizePulseWindow } from "./pulse";
import {
  allSourcesPaused,
  fetchBalance,
  fetchCandleHistory,
  fetchCandles,
  fetchJson,
  fetchTickers,
  fetchTicker,
  tradablePairs,
  dataSourceState,
  noteSubrequests,
  resetSubrequestBudget,
  subrequestBudgetLeft,
  subrequestReport,
  subrequestsUsed,
  toCanonicalSymbol,
} from "./exchanges";
import { evaluateEntry } from "./strategy";
import { loadCoinProfiles, normalizeCoinStyle } from "./profiles";
import { aggregateCandles, ENTRY_TIMEFRAME, higherTrend, TREND_TIMEFRAME } from "./timeframes";
import type { Bot, BotConfig, BotRow, Candle, D1Database, Env, ExchangeAccount, ExecutionOutcome, Position, StrategyConfig } from "./types";
import { DEFAULT_CONFIG, mergeConfig } from "./types";
import {
  activeLessonTexts,
  addLesson,
  botStats,
  deleteLesson,
  latestBotAnalysis,
  listLessons,
  listSuggestions,
  setSuggestionStatus,
  updateLesson,
  analyzeBot,
  createSuggestion,
  applyChanges,
  applyTunableValues,
  TUNABLE,
  recordVersion,
  ensureBaselineVersion,
  listVersions,
  getVersionParams,
  diffConfigs,
  describeChanges,
  MIN_CLOSED_TRADES,
  MIN_LOSING_TRADES,
  type LessonOwner,
} from "./lessons";
import { analyzeTrade, getTradeReview } from "./review";
import { autoSelectCoins, runAutoSelectAll, runAutoSelectForBot } from "./autoselect";
import { closePositionManually, executeManualTrade, type ManualTradeInput } from "./manual";
import { DRY_RUN_FEE_PCT, DRY_RUN_MAKER_FILL_PCT, DRY_RUN_SLIPPAGE_PCT } from "./execution";
import { NOTIFY_KINDS, NOTIFY_LABELS, notifySettings, setNotifySetting, type NotifyKind } from "./notify";
import {
  OPTIMIZE_DEFAULTS,
  OPTIMIZE_LIMITS,
  bestAttempt,
  createSession,
  listSessions,
  loadSession,
  proposeNext,
  publicSession,
  saveSession,
  scoreStats,
  targetMet,
  type OptimizeAttempt,
} from "./optimizer";
import {
  handleUpdate,
  sendGlmReviewReport,
  sendImprovementProposal,
  sendLearningProgress,
  sendLearningTrialResult,
  sendLearningTrialStarted,
  tgSendStrict,
} from "./telegram";
import { runGlmSignalReview, glmReviewStats } from "./glmReview";
import { shadowTradeStats } from "./shadow";
import { executionStats } from "./executionStats";
import { checkGlmBudget, glmBudgetState } from "./glmBudget";
import {
  applyImprovementSwitch,
  ImprovementError,
  listImprovements,
  listSwitches,
  rejectImprovement,
  rollbackSwitch,
  runAutoImprovements,
} from "./improvements";
import { parseSignal } from "./signal_parser";
import { isTradableBase } from "./universe";
import { newsSnapshot, refreshNewsIfDue } from "./news";
import { closedTradeSlices, learningOverview } from "./learning";
import { buildDailyReport, sendDailyReport } from "./dailyReport";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

/** Deep-merge b over a; arrays and scalars are replaced, objects are merged. */
function deepMergeConfig(a: unknown, b: unknown): Record<string, unknown> {
  if (a === null || b === null || Array.isArray(a) || Array.isArray(b) || typeof a !== "object" || typeof b !== "object") {
    return (b ?? a) as Record<string, unknown>;
  }
  const out: Record<string, unknown> = { ...(a as Record<string, unknown>) };
  for (const key of Object.keys(b as Record<string, unknown>)) {
    out[key] = deepMergeConfig((a as any)?.[key], (b as any)[key]);
  }
  return out;
}

function dbUtcMs(value: unknown): number | null {
  if (typeof value !== "string" || !value) return null;
  const text = value.trim();
  // D1 CURRENT_TIMESTAMP is UTC without a timezone marker ("YYYY-MM-DD HH:MM:SS").
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(" ", "T")}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function round2(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function error(message: string, status = 400): Response {
  return new Response(JSON.stringify({ success: false, error: message }), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}

/**
 * Public view of an exchange row: credentials are never returned, only a
 * masked hint of the API key for the UI.
 */
async function exchangePublicView(row: any, env: Env): Promise<any> {
  const { api_key, api_secret, passphrase, api_key_enc, api_secret_enc, passphrase_enc, ...rest } = row || {};
  let hint = "";
  const encrypted = api_key_enc || (typeof api_key === "string" && api_key.includes(".") ? api_key : "");
  if (encrypted) {
    try {
      hint = maskSecret(await decryptSecret(String(encrypted), env.ENCRYPTION_KEY));
    } catch {
      hint = "";
    }
  } else if (typeof api_key === "string" && api_key) {
    hint = maskSecret(api_key);
  }
  return { ...rest, api_key_hint: hint };
}

async function verifyAndStoreExchange(
  env: Env,
  row: any,
): Promise<{ verified: boolean; balance_quote: number | null; warning: string | null; row: any }> {
  const account = row as ExchangeAccount;
  let balance: number | null = null;
  let warning: string | null = null;
  try {
    balance = await fetchBalance(account, env);
  } catch (cause) {
    warning = cause instanceof Error ? cause.message : String(cause || "Не удалось проверить ключи");
  }
  const lastError = warning ? warning.slice(0, 300) : null;
  await env.DB.prepare(
    "UPDATE exchanges SET balance_quote = ?, last_error = ?, last_check = CURRENT_TIMESTAMP WHERE id = ?",
  )
    .bind(balance, lastError, account.id)
    .run()
    .catch(() => undefined);
  const fresh = await env.DB.prepare("SELECT * FROM exchanges WHERE id = ?")
    .bind(account.id)
    .first<any>()
    .catch(() => null);
  return { verified: !warning, balance_quote: balance, warning, row: fresh || { ...row, balance_quote: balance, last_error: lastError } };
}

function json(data: any, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}

/**
 * One call to the Telegram Bot API. `sendMessage` is not routed through here:
 * it lives in telegram.ts so engine notifications share the same formatting and
 * budget accounting. This is for the management calls (getMe, getWebhookInfo,
 * setWebhook).
 */
async function tgApi(env: Env, method: string, payload?: unknown): Promise<any> {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN не задан");
  noteSubrequests(1);
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: payload === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json" },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  return response.json().catch(() => ({}));
}

function parseSymbols(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (!request?.url) {
      return error("Invalid request: URL is missing", 400);
    }
    if (!env?.DB) {
      return error("Database connection not available", 500);
    }
    const url = new URL(request.url);
    const path = url?.pathname?.replace(/\/+$/, "") || "/";
    const method = request?.method;

    // Serve frontend for non-API requests (Telegram webhook paths are API)
    if (!path.startsWith("/api/") && path !== "/telegram/webhook" && path !== "/telegram-webhook") {
      // For development, redirect to localhost:3000
      if (process.env.NODE_ENV === "development") {
        const targetUrl = new URL(request.url);
        targetUrl.hostname = "localhost";
        targetUrl.port = "3000";
        
        return Response.redirect(targetUrl.toString(), 302);
      }
      
      // For production, serve a simple HTML page
      return new Response(`<!DOCTYPE html>
<html lang="ru">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Spot Trader AI</title>
    <style>
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            margin: 0;
            padding: 0;
            background: #f5f5f5;
        }
        .container {
            max-width: 1200px;
            margin: 0 auto;
            padding: 20px;
        }
        .header {
            background: white;
            padding: 20px;
            border-radius: 8px;
            box-shadow: 0 2px 4px rgba(0,0,0,0.1);
            margin-bottom: 20px;
        }
        .nav {
            background: white;
            padding: 10px 20px;
            border-radius: 8px;
            box-shadow: 0 2px 4px rgba(0,0,0,0.1);
            margin-bottom: 20px;
        }
        .nav a {
            margin-right: 20px;
            text-decoration: none;
            color: #333;
        }
        .nav a:hover {
            color: #007bff;
        }
        .content {
            background: white;
            padding: 20px;
            border-radius: 8px;
            box-shadow: 0 2px 4px rgba(0,0,0,0.1);
        }
        .card {
            background: #f8f9fa;
            padding: 15px;
            border-radius: 6px;
            margin-bottom: 15px;
        }
        .status {
            display: inline-block;
            padding: 4px 8px;
            border-radius: 4px;
            background: #4CAF50;
            color: white;
            font-size: 14px;
        }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <h1>Spot Trader AI</h1>
            <div class="status">Система работает</div>
        </div>
        
        <div class="nav">
            <a href="/strategies">Стратегии</a>
            <a href="/bots">Боты</a>
            <a href="/portfolio">Портфель</a>
            <a href="/signals">Сигналы</a>
            <a href="/settings">Настройки</a>
        </div>
        
        <div class="content">
            <h2>Добро пожаловать в Spot Trader AI</h2>
            <p>Интеллектуальная торговая система на основе ИИ для спот-рынков.</p>
            
            <div class="card">
                <h3>Статус системы</h3>
                <p>✅ База данных: подключена</p>
                <p>✅ Торговля: активна</p>
                <p>✅ Версия: 2.0</p>
            </div>
            
            <div class="card">
                <h3>Доступные стратегии</h3>
                <div id="strategies-list">
                    <!-- Стратегии будут загружены через JavaScript -->
                </div>
            </div>
            
            <div class="card">
                <h3>Активные боты</h3>
                <div id="bots-list">
                    <!-- Боты будут загружены через JavaScript -->
                </div>
            </div>
        </div>
    </div>
    
    <script>
        async function loadStrategies() {
            try {
                const response = await fetch('/api/v1/strategies');
                const strategies = await response.json();
                
                const container = document.getElementById('strategies-list');
                container.innerHTML = '';
                
                strategies.forEach(strategy => {
                    const div = document.createElement('div');
                    div.className = strategy.is_active ? 'active' : 'inactive';
                    div.innerHTML = \`
                        <h3>\${strategy.name}</h3>
                        <p><strong>ID:</strong> \${strategy.id}</p>
                        <p><strong>Тип:</strong> \${strategy.kind}</p>
                        <p><strong>Описание:</strong> \${strategy.description}</p>
                        <p><strong>Статус:</strong> \${strategy.is_active ? 'Активна' : 'Неактивна'}</p>
                    \`;
                    container.appendChild(div);
                });
            } catch (error) {
                console.error('Error loading strategies:', error);
                document.getElementById('strategies-list').innerHTML = '<p>Ошибка загрузки стратегий</p>';
            }
        }
        
        async function loadBots() {
            try {
                const response = await fetch('/api/v1/bots');
                const bots = await response.json();
                
                const container = document.getElementById('bots-list');
                container.innerHTML = '';
                
                bots.forEach(bot => {
                    const div = document.createElement('div');
                    div.className = bot.status;
                    div.innerHTML = \`
                        <h3>\${bot.name}</h3>
                        <p><strong>ID:</strong> \${bot.id}</p>
                        <p><strong>Статус:</strong> \${bot.status}</p>
                        <p><strong>Стратегия:</strong> \${bot.strategy_name}</p>
                        <p><strong>Биржа:</strong> \${bot.exchange_name}</p>
                        <p><strong>Режим:</strong> \${bot.mode}</p>
                    \`;
                    container.appendChild(div);
                });
            } catch (error) {
                console.error('Error loading bots:', error);
                document.getElementById('bots-list').innerHTML = '<p>Ошибка загрузки ботов</p>';
            }
        }
        
        loadStrategies();
        loadBots();
    </script>
</body>
</html>`, {
        status: 200,
        headers: { 
          'Content-Type': 'text/html',
          'Access-Control-Allow-Origin': '*'
        }
      });
    }

    if (method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    // Every HTTP request is its own invocation with its own subrequest budget;
    // the counter is module-level (the cron cycle resets it itself), so clear it
    // here or a manual coin review would inherit the previous request's usage.
    resetSubrequestBudget();

    try {
      // Compatibility routes for the restored 2026-12-07 snapshot.
      if (path === "/api/v1/trading-mode" && method === "GET") {
        const mode = await getTradingMode(env);
        return json({ mode, trading_enabled: mode !== "disabled", dry_run: mode === "dry_run" });
      }
      if (path === "/api/v1/trading-mode" && method === "PUT") {
        const body = await request.json().catch(() => ({})) as { mode?: string };
        await setSetting(env.DB, "execution_mode", body.mode || "dry");
        const mode = await getTradingMode(env);
        return json({ mode, trading_enabled: mode !== "disabled", dry_run: mode === "dry_run" });
      }
      if (path === "/api/v1/overview" && method === "GET") {
        const mode = await getTradingMode(env);
        const resetRow = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
          .bind("reset_trade_id")
          .first<{ value: string }>();
        const resetTradeId = Number(resetRow?.value || 0) || 0;
        const resetAtRow = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
          .bind("pnl_reset_at")
          .first<{ value: string }>();
        const bots = await env.DB.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN status='running' THEN 1 ELSE 0 END) AS running FROM bots").first<any>();
        const positions = await env.DB.prepare("SELECT COUNT(*) AS total FROM positions WHERE status='open' AND amount > 0").first<any>();
        const trades = await env.DB.prepare(
          "SELECT COUNT(*) AS total, SUM(CASE WHEN COALESCE(net_pnl, pnl) > 0 THEN 1 ELSE 0 END) AS wins, SUM(COALESCE(net_pnl, pnl, 0)) AS pnl, SUM(COALESCE(fee, 0) + COALESCE(entry_fee, 0)) AS fees FROM trades WHERE status!='open' AND COALESCE(net_pnl, pnl) IS NOT NULL AND id > ?",
        ).bind(resetTradeId).first<any>();
        const recentTrades = await env.DB.prepare("SELECT * FROM trades ORDER BY created_at DESC LIMIT 10").all<any>();
        const openPositions = await env.DB.prepare("SELECT * FROM positions WHERE status='open' AND amount > 0 ORDER BY id").all<any>();
        const topCoins = await env.DB.prepare(
          "SELECT symbol, SUM(COALESCE(net_pnl, pnl, 0)) AS net_pnl, COUNT(*) AS trades FROM trades WHERE COALESCE(net_pnl, pnl) IS NOT NULL AND id > ? GROUP BY symbol ORDER BY net_pnl DESC LIMIT 7",
        ).bind(resetTradeId).all<any>();
        const signalCount = await env.DB.prepare("SELECT COUNT(*) AS total FROM signals").first<{ total: number }>();
        const recentSignals = await env.DB.prepare(
          `SELECT s.*, b.name AS bot_name
             FROM signals s
             LEFT JOIN bots b ON s.bot_id = b.id
            ORDER BY s.created_at DESC, s.id DESC
            LIMIT 10`,
        ).all<any>();
        const coins = (topCoins.results || []) as any[];
        const profitable = coins.filter(c => Number(c.net_pnl) > 0);
        const losing = coins.filter(c => Number(c.net_pnl) < 0);
        const profitableTotal = profitable.reduce((sum,c) => sum + Number(c.net_pnl||0), 0);
        const losingTotal = losing.reduce((sum,c) => sum + Number(c.net_pnl||0), 0);
        return json({ trading_enabled: mode !== "disabled", dry_run: mode === "dry_run", bots: { total: Number(bots?.total || 0), running: Number(bots?.running || 0) }, positions: Number(positions?.total || 0), trades: { total: Number(trades?.total || 0), wins: Number(trades?.wins || 0), pnl: Number(trades?.pnl || 0), fees: Number(trades?.fees || 0) }, signals: Number(signalCount?.total || 0), recent_trades: recentTrades.results || [], recent_signals: recentSignals.results || [], open_positions: openPositions.results || [], top_profitable: profitable, top_losing: losing, profitable_total: profitableTotal, losing_total: losingTotal, trades_total: Number(trades?.total || 0), trades_wins: Number(trades?.wins || 0), pnl_reset: { trade_id: resetTradeId, at: resetAtRow?.value || "" } });
      }
      if (path === "/api/v1/stats/coins" && method === "GET") {
        // `since_reset` is on by default; the UI sends 0 to include everything.
        const sinceReset = url.searchParams.get("since_reset") !== "0";
        const mode = url.searchParams.get("mode");
        const resetRow = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
          .bind("reset_trade_id")
          .first<{ value: string }>();
        const resetTradeId = Number(resetRow?.value || 0) || 0;
        const clauses = ["t.status != 'open'", "t.pnl IS NOT NULL"];
        const binds: any[] = [];
        if (sinceReset) {
          clauses.push("t.id > ?");
          binds.push(resetTradeId);
        }
        if (mode === "demo" || mode === "live") {
          clauses.push("t.mode = ?");
          binds.push(mode === "demo" ? "dry" : "live");
        }
        const { results } = await env.DB.prepare(
          `SELECT t.symbol AS symbol,
                  COUNT(*) AS trades,
                  SUM(CASE WHEN COALESCE(t.net_pnl, t.pnl) > 0 THEN 1 ELSE 0 END) AS wins,
                  SUM(CASE WHEN COALESCE(t.net_pnl, t.pnl) < 0 THEN 1 ELSE 0 END) AS losses,
                  SUM(COALESCE(t.net_pnl, t.pnl, 0) + COALESCE(t.fee, 0) + COALESCE(t.entry_fee, e.fee, 0)) AS gross_pnl,
                  SUM(COALESCE(t.fee, 0) + COALESCE(t.entry_fee, e.fee, 0)) AS fees,
                  SUM(COALESCE(t.net_pnl, t.pnl, 0)) AS net_pnl,
                  SUM(COALESCE(e.cost, t.cost, t.price * t.amount, 0)) AS volume,
                  AVG(CASE WHEN COALESCE(e.cost, t.cost, 0) > 0 THEN (COALESCE(t.net_pnl, t.pnl, 0) / COALESCE(e.cost, t.cost)) * 100 END) AS avg_pnl_pct,
                  MAX(COALESCE(t.net_pnl, t.pnl, 0)) AS best,
                  MIN(COALESCE(t.net_pnl, t.pnl, 0)) AS worst,
                  MAX(COALESCE(t.closed_at, t.created_at)) AS last_trade_at
             FROM trades t
             LEFT JOIN trades e ON e.id = t.entry_trade_id
            WHERE ${clauses.join(" AND ")}
            GROUP BY t.symbol
            ORDER BY net_pnl DESC
            LIMIT 50`,
        )
          .bind(...binds)
          .all<any>();
        const coins = (results || []).map((c: any) => {
          const trades = Number(c.trades || 0);
          const wins = Number(c.wins || 0);
          const symbol = String(c.symbol || "");
          return {
            symbol,
            base: symbol.split("/")[0] || symbol,
            trades,
            wins,
            losses: Number(c.losses || 0),
            win_rate: trades ? (wins / trades) * 100 : 0,
            gross_pnl: Number(c.gross_pnl || 0),
            fees: Number(c.fees || 0),
            net_pnl: Number(c.net_pnl || 0),
            volume: Number(c.volume || 0),
            avg_pnl_pct: c.avg_pnl_pct === null || c.avg_pnl_pct === undefined ? null : Number(c.avg_pnl_pct),
            best: Number(c.best || 0),
            worst: Number(c.worst || 0),
            last_trade_at: c.last_trade_at ?? null,
          };
        });
        const topProfitable = coins.filter((c) => c.net_pnl > 0);
        const topLosing = coins.filter((c) => c.net_pnl < 0);
        const profitableTotal = topProfitable.reduce((s, c) => s + c.net_pnl, 0);
        const losingTotal = topLosing.reduce((s, c) => s + c.net_pnl, 0);
        return json({
          since_reset: sinceReset,
          reset_trade_id: resetTradeId,
          coins_total: coins.length,
          profitable_total: profitableTotal,
          losing_total: losingTotal,
          net_pnl: profitableTotal + losingTotal,
          coins,
          top_profitable: topProfitable,
          top_losing: topLosing,
        });
      }
      if (path === "/api/v1/stats/performance" && method === "GET") {
        // Honest demo scorecard: closed round-trips, net of recorded fees and
        // slippage baked into fill prices. Used as the gate before raising risk
        // or switching to live, instead of guessing from a few lucky trades.
        const sinceReset = url.searchParams.get("since_reset") !== "0";
        const modeParam = url.searchParams.get("mode");
        const mode = modeParam === "demo" || modeParam === "live" ? modeParam : "all";
        const resetRow = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
          .bind("reset_trade_id")
          .first<{ value: string }>();
        const resetTradeId = Number(resetRow?.value || 0) || 0;

        const clauses = ["t.status != 'open'", "t.side = 'sell'", "COALESCE(t.net_pnl, t.pnl) IS NOT NULL"];
        const binds: any[] = [];
        if (sinceReset) {
          clauses.push("t.id > ?");
          binds.push(resetTradeId);
        }
        if (mode !== "all") {
          clauses.push("t.mode = ?");
          binds.push(mode === "demo" ? "dry" : "live");
        }
        const { results: rows } = await env.DB.prepare(
          `SELECT t.id, t.symbol, t.mode, t.created_at, t.closed_at,
                  COALESCE(t.net_pnl, t.pnl, 0) AS net,
                  COALESCE(t.fee, 0) AS sell_fee,
                  COALESCE(t.entry_fee, e.fee, 0) AS entry_fee,
                  COALESCE(e.cost, t.cost, 0) AS buy_cost,
                  e.created_at AS opened_at
             FROM trades t
             LEFT JOIN trades e ON e.id = t.entry_trade_id
            WHERE ${clauses.join(" AND ")}
            ORDER BY t.id`,
        )
          .bind(...binds)
          .all<any>();

        const trades = rows || [];
        let net = 0;
        let fees = 0;
        let gross = 0;
        let winSum = 0;
        let lossSum = 0;
        let wins = 0;
        let losses = 0;
        let pctSum = 0;
        let pctCount = 0;
        let durationSum = 0;
        let durationCount = 0;
        let volume = 0;
        for (const row of trades) {
          const n = Number(row.net) || 0;
          const fee = (Number(row.sell_fee) || 0) + (Number(row.entry_fee) || 0);
          const buyCost = Number(row.buy_cost) || 0;
          net += n;
          fees += fee;
          gross += n + fee;
          volume += buyCost;
          if (n > 0) {
            wins += 1;
            winSum += n;
          } else if (n < 0) {
            losses += 1;
            lossSum += Math.abs(n);
          }
          if (buyCost > 0) {
            pctSum += (n / buyCost) * 100;
            pctCount += 1;
          }
          const openedAt = dbUtcMs(row.opened_at);
          const closedAt = dbUtcMs(row.closed_at || row.created_at);
          if (openedAt !== null && closedAt !== null && closedAt > openedAt) {
            durationSum += (closedAt - openedAt) / 3_600_000;
            durationCount += 1;
          }
        }

        // Drawdown over the closed-trade equity curve. Demo accounts start at
        // the configured dry-run deposit; live uses the same notional baseline
        // only for a relative percentage, so the absolute USDT stays primary.
        let dryRunBalance = 1000;
        const stratRow = await env.DB.prepare(
          "SELECT s.params FROM bots b JOIN strategies s ON s.id = b.strategy_id ORDER BY b.id LIMIT 1",
        ).first<{ params: string }>();
        if (stratRow?.params) {
          try {
            const parsed = JSON.parse(stratRow.params) as { risk?: { dryRunBalance?: number } };
            const configured = Number(parsed.risk?.dryRunBalance);
            if (configured > 0) dryRunBalance = configured;
          } catch {
            // keep default
          }
        }
        const startEquity = mode === "live" ? dryRunBalance : dryRunBalance;
        let equity = startEquity;
        let peak = startEquity;
        let maxDrawdownPct = 0;
        let maxDrawdownUsdt = 0;
        for (const row of trades) {
          equity += Number(row.net) || 0;
          if (equity > peak) peak = equity;
          const ddUsdt = Math.max(0, peak - equity);
          const ddPct = peak > 0 ? (ddUsdt / peak) * 100 : 0;
          if (ddUsdt > maxDrawdownUsdt) maxDrawdownUsdt = ddUsdt;
          if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
        }

        // Time-weighted average invested capital across closed round-trips.
        const events: Array<{ t: number; delta: number }> = [];
        for (const row of trades) {
          const openedAt = dbUtcMs(row.opened_at);
          const closedAt = dbUtcMs(row.closed_at || row.created_at);
          const cost = Number(row.buy_cost) || 0;
          if (openedAt === null || closedAt === null || closedAt <= openedAt || cost <= 0) continue;
          events.push({ t: openedAt, delta: cost });
          events.push({ t: closedAt, delta: -cost });
        }
        events.sort((a, b) => a.t - b.t);
        let avgExposure = 0;
        let maxExposure = 0;
        if (events.length) {
          const spanStart = events[0].t;
          const spanEnd = events[events.length - 1].t;
          let exposure = 0;
          let area = 0;
          let prev = spanStart;
          let i = 0;
          while (i < events.length) {
            const t = events[i].t;
            area += exposure * (t - prev);
            let delta = 0;
            while (i < events.length && events[i].t === t) {
              delta += events[i].delta;
              i += 1;
            }
            exposure += delta;
            if (exposure > maxExposure) maxExposure = exposure;
            prev = t;
          }
          if (spanEnd > spanStart) avgExposure = area / (spanEnd - spanStart);
        }

        const minTrades = 20;
        const targetTrades = 30;
        const pfTarget = 1.3;
        const profitFactor = lossSum > 0 ? winSum / lossSum : null;
        const count = trades.length;
        const status = count < minTrades ? "collecting" : count < targetTrades ? "minimum" : "enough";
        const passed = count >= targetTrades && net > 0 && profitFactor !== null && profitFactor >= pfTarget;

        return json({
          mode,
          since_reset: sinceReset,
          reset_trade_id: resetTradeId,
          trades: count,
          wins,
          losses,
          win_rate: count ? round2((wins / count) * 100, 1) : 0,
          gross_pnl: round2(gross),
          fees: round2(fees),
          net_pnl: round2(net),
          profit_factor: profitFactor === null ? null : round2(profitFactor),
          avg_win: wins ? round2(winSum / wins) : 0,
          avg_loss: losses ? round2(lossSum / losses) : 0,
          expectancy: count ? round2(net / count) : 0,
          avg_trade_pct: pctCount ? round2(pctSum / pctCount) : null,
          avg_duration_hours: durationCount ? round2(durationSum / durationCount, 1) : null,
          max_drawdown_pct: round2(maxDrawdownPct),
          max_drawdown_usdt: round2(maxDrawdownUsdt),
          volume: round2(volume),
          fee_pct_volume: volume > 0 ? round2((fees / volume) * 100, 3) : 0,
          balance_basis: dryRunBalance,
          avg_exposure_usdt: round2(avgExposure),
          max_exposure_usdt: round2(maxExposure),
          utilization_pct: dryRunBalance > 0 ? round2((avgExposure / dryRunBalance) * 100, 1) : null,
          target: {
            min_trades: minTrades,
            target_trades: targetTrades,
            pf_target: pfTarget,
            status,
            passed,
          },
          model: {
            fee_pct_per_side: DRY_RUN_FEE_PCT,
            slippage_pct_per_side: DRY_RUN_SLIPPAGE_PCT,
            maker_entry_fill_pct: DRY_RUN_MAKER_FILL_PCT,
          },
        });
      }
      if (path === "/api/v1/market/pulse" && method === "GET") {
        const windowDays = normalizePulseWindow(url.searchParams.get("window"));
        const limit = Math.max(1, Math.min(10, Number(url.searchParams.get("limit") || "4") || 4));
        try {
          return json(await marketPulse(env, "bybit", "USDT", windowDays, limit));
        } catch (err) {
          return error(err instanceof Error ? err.message : "Не удалось построить рыночный пульс", 503);
        }
      }
      if (path === "/health" || path === "/api/v1/health") {
        const tradingMode = await getTradingMode(env);
        return json({
          status: "ok",
          app: "Spot Trader AI",
          spot_only: true,
          version: "2.0",
          trading_enabled: tradingMode !== "disabled",
          db: "connected",
          sources: dataSourceState()
        });
      }

      // --- Authentication ---
      if ((path === "/api/v1/auth" || path === "/api/v1/auth/login") && method === "POST") {
        const body = (await request.json().catch(() => ({}))) as { password?: string };
        if (!body.password) return error("Password required");
        if (await checkPassword(env, body.password)) {
          const auth = await createToken(env);
          await setSetting(env.DB, "auth_token", auth.token);
          return json(auth);
        }
        return error("Invalid password", 401);
      }

      if ((path === "/api/v1/auth/check" || path === "/api/v1/auth/me") && method === "GET") {
        if (await isAuthorized(request, env)) {
          return json(path.endsWith("/me")
            ? { ok: true, role: "admin" }
            : { authorized: true });
        }
        return json(path.endsWith("/me")
          ? { ok: false, role: "guest" }
          : { authorized: false }, 401);
      }

      // --- Telegram webhook (no auth: Telegram calls it, the secret header guards it) ---
      if (
        (path === "/api/v1/telegram/webhook" || path === "/telegram/webhook" || path === "/telegram-webhook") &&
        method === "POST"
      ) {
        const secret = env.TELEGRAM_WEBHOOK_SECRET;
        if (secret && request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== secret) {
          return error("Unauthorized", 401);
        }
        const update = (await request.json().catch(() => null)) as any;
        if (!update) return json({ ok: true });
        // One owner: once the chat is bound, commands from any other chat are
        // ignored, so a stranger cannot take over the bot by sending /start.
        const chatId = String(
          update?.message?.chat?.id ?? update?.callback_query?.message?.chat?.id ?? "",
        );
        const bound = await adminChatId(env);
        if (bound && chatId && chatId !== bound) return json({ ok: true });
        await handleUpdate(env, update);
        return json({ ok: true });
      }

      // --- Public API without auth ---
      // The list is public because the worker's own HTML page reads it without
      // a token. It returns drafts too: a «Черновик» must stay visible in the
      // UI, otherwise turning a strategy off would make it unrecoverable.
      if (path === "/api/v1/strategies" && method === "GET") {
        const { results } = await env.DB.prepare(
          "SELECT * FROM strategies WHERE archived_at IS NULL ORDER BY id",
        ).all<any>();
        return json(results.map((s) => ({ ...s, params: mergeConfig(s.params) })));
      }

      // --- All other paths require authentication ---
      if (!isAuthorized(request, env)) {
        return error("Unauthorized", 401);
      }

      // Cached news digest (free RSS + one batched AI summary per hour).
      if (path === "/api/v1/news" && method === "GET") {
        const { state, digest } = await newsSnapshot(env);
        return json({
          fetched_at: state.fetched_at,
          attempted_at: state.attempted_at,
          last_error: state.last_error ?? null,
          analysis_error: state.analysis_error ?? null,
          analysis: state.analysis,
          digest,
          items: state.items.slice(0, 25),
        });
      }
      if (path === "/api/v1/news/refresh" && method === "POST") {
        const state = await refreshNewsIfDue(env, Date.now(), true);
        return json({
          ok: true,
          fetched_at: state.fetched_at,
          last_error: state.last_error ?? null,
          analysis_error: state.analysis_error ?? null,
          analysis: state.analysis,
          items: state.items.length,
        });
      }

      // Whitelisted parameters the UI may edit by hand (and the AI may propose).
      if (path === "/api/v1/strategies/tunable" && method === "GET") {
        return json(
          Object.entries(TUNABLE).map(([key, spec]) => ({
            path: key,
            label: spec.label,
            min: spec.min,
            max: spec.max,
            integer: Boolean(spec.integer),
            boolean: Boolean(spec.boolean),
          })),
        );
      }

      // --- Strategy CRUD (the UI creates, edits, parks and clones strategies) ---
      if (path === "/api/v1/strategies" && method === "POST") {
        const body = (await request.json().catch(() => ({}))) as {
          name?: string;
          kind?: string;
          description?: string;
          params?: unknown;
        };
        const name = String(body.name || "").trim();
        if (!name) return error("Не указано имя стратегии", 400);
        const existing = await env.DB.prepare("SELECT id FROM strategies WHERE name = ?")
          .bind(name)
          .first<{ id: number }>();
        if (existing) return error("Стратегия с таким именем уже есть", 409);
        const params = mergeConfig(body.params);
        const kind = String(body.kind || params.kind || "technical");
        const created = await env.DB.prepare(
          "INSERT INTO strategies (name, kind, description, params) VALUES (?, ?, ?, ?) RETURNING *",
        )
          .bind(name, kind, String(body.description || ""), JSON.stringify(params))
          .first<any>();
        if (!created) return error("Не удалось создать стратегию", 500);
        await ensureBaselineVersion(env, Number(created.id), params, name);
        await logEvent(env, "info", `Стратегия «${name}» создана`);
        return json({ ...created, params: mergeConfig(created.params) }, 201);
      }

      if (path.match(/^\/api\/v1\/strategies\/(\d+)$/)) {
        const id = Number(path.match(/^\/api\/v1\/strategies\/(\d+)$/)?.[1]);

        if (method === "PATCH" || method === "PUT") {
          const body = (await request.json().catch(() => ({}))) as {
            name?: string;
            description?: string;
            params?: unknown;
            is_active?: boolean | number;
          };
          const current = await env.DB.prepare("SELECT * FROM strategies WHERE id = ?")
            .bind(id)
            .first<any>();
          if (!current) return error("Стратегия не найдена", 404);
          if (current.archived_at) {
            return error("Стратегия скрыта в архиве — восстановление только через код/SQL", 409);
          }

          const name = body.name !== undefined ? String(body.name).trim() : current.name;
          if (!name) return error("Пустое имя стратегии", 400);
          if (name !== current.name) {
            const duplicate = await env.DB.prepare("SELECT id FROM strategies WHERE name = ? AND id != ?")
              .bind(name, id)
              .first<{ id: number }>();
            if (duplicate) return error("Стратегия с таким именем уже есть", 409);
          }

          const before = mergeConfig(current.params);
          const params = body.params !== undefined ? applyTunableValues(before, body.params) : before;
          const paramsChanged = JSON.stringify(params) !== JSON.stringify(before);
          // Parameters are changed only by the automatic AI improvement
          // (through a separate clone). The user confirms/rolls back a switch;
          // manual tuning from the UI or API is deliberately disabled.
          if (paramsChanged) {
            return error(
              "Ручное изменение параметров отключено: параметры меняет только ИИ через автоулучшение",
              403,
            );
          }
          const isActive =
            body.is_active === undefined ? current.is_active : body.is_active ? 1 : 0;

          const updated = await env.DB.prepare(
            `UPDATE strategies SET name = ?, description = ?, params = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP
              WHERE id = ? RETURNING *`,
          )
            .bind(
              name,
              body.description !== undefined ? String(body.description) : current.description,
              JSON.stringify(params),
              isActive,
              id,
            )
            .first<any>();
          if (!updated) return error("Не удалось обновить стратегию", 500);

          // A bot always carries the exact name of the strategy it runs.
          if (name !== current.name) {
            await env.DB.prepare(
              "UPDATE bots SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE strategy_id = ?",
            )
              .bind(name, id)
              .run();
          }

          // Only a real parameter change is a version; renaming or parking is not.
          if (paramsChanged) {
            await recordVersion(
              env,
              id,
              params,
              "manual",
              describeChanges(diffConfigs(before, params), 6),
              name,
            );
          }
          await logEvent(env, "info", `Стратегия «${name}» обновлена`, null);
          return json({ ...updated, params: mergeConfig(updated.params) });
        }

        if (method === "DELETE") {
          const strategy = await env.DB.prepare("SELECT name FROM strategies WHERE id = ?")
            .bind(id)
            .first<{ name: string }>();
          if (!strategy) return error("Стратегия не найдена", 404);
          const used = await env.DB.prepare("SELECT COUNT(*) AS total FROM bots WHERE strategy_id = ?")
            .bind(id)
            .first<{ total: number }>();
          const total = Number(used?.total || 0);
          if (total > 0) {
            return error(`Стратегию использует ботов: ${total}. Сначала смените им стратегию или удалите их.`, 409);
          }
          await env.DB.prepare("DELETE FROM strategy_versions WHERE strategy_id = ?").bind(id).run();
          await env.DB.prepare("DELETE FROM strategies WHERE id = ?").bind(id).run();
          await logEvent(env, "warning", `Стратегия «${strategy.name}» удалена`);
          return json({ ok: true });
        }
      }

      if (path.match(/^\/api\/v1\/strategies\/(\d+)\/versions$/) && method === "GET") {
        const id = Number(path.match(/^\/api\/v1\/strategies\/(\d+)\/versions$/)?.[1]);
        const strategy = await env.DB.prepare("SELECT * FROM strategies WHERE id = ?")
          .bind(id)
          .first<any>();
        if (!strategy) return error("Стратегия не найдена", 404);
        // Strategies created before versioning have no history yet: seed the
        // current state so the first rollback affordance exists.
        await ensureBaselineVersion(env, id, mergeConfig(strategy.params), strategy.name);
        return json({ versions: await listVersions(env, id), factory: DEFAULT_CONFIG });
      }

      if (path.match(/^\/api\/v1\/strategies\/(\d+)\/rollback$/) && method === "POST") {
        const id = Number(path.match(/^\/api\/v1\/strategies\/(\d+)\/rollback$/)?.[1]);
        const body = (await request.json().catch(() => ({}))) as {
          version_id?: number;
          factory?: boolean;
        };
        const strategy = await env.DB.prepare("SELECT * FROM strategies WHERE id = ?")
          .bind(id)
          .first<any>();
        if (!strategy) return error("Стратегия не найдена", 404);

        let target: StrategyConfig | null = null;
        let note = "";
        if (body.factory) {
          target = DEFAULT_CONFIG;
          note = "Сброс к заводским настройкам";
        } else {
          const versionId = Number(body.version_id);
          if (!Number.isFinite(versionId) || versionId <= 0) {
            return error("Не указана версия для отката", 400);
          }
          target = await getVersionParams(env, id, versionId);
          if (!target) return error("Версия не найдена", 404);
          note = `Откат к версии #${versionId}`;
        }
        const params = mergeConfig(target);
        const updated = await env.DB.prepare(
          "UPDATE strategies SET params = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? RETURNING *",
        )
          .bind(JSON.stringify(params), id)
          .first<any>();
        if (!updated) return error("Не удалось откатить стратегию", 500);
        await recordVersion(env, id, params, "rollback", note, strategy.name);
        await logEvent(env, "info", `Стратегия «${strategy.name}»: ${note}`);
        return json({ ok: true, params, note });
      }

      if (path.match(/^\/api\/v1\/strategies\/(\d+)\/clone$/) && method === "POST") {
        const id = Number(path.match(/^\/api\/v1\/strategies\/(\d+)\/clone$/)?.[1]);
        const body = (await request.json().catch(() => ({}))) as { name?: string };
        const source = await env.DB.prepare("SELECT * FROM strategies WHERE id = ?")
          .bind(id)
          .first<any>();
        if (!source) return error("Стратегия не найдена", 404);

        const baseName = String(body.name || `${source.name} (копия)`).trim().slice(0, 120) || "Копия";
        let name = baseName;
        for (let n = 2; n < 100; n += 1) {
          const taken = await env.DB.prepare("SELECT id FROM strategies WHERE name = ?")
            .bind(name)
            .first<{ id: number }>();
          if (!taken) break;
          name = `${baseName} ${n}`;
        }
        const params = mergeConfig(source.params);
        const created = await env.DB.prepare(
          "INSERT INTO strategies (name, kind, description, params) VALUES (?, ?, ?, ?) RETURNING *",
        )
          .bind(name, source.kind, source.description || "", JSON.stringify(params))
          .first<any>();
        if (!created) return error("Не удалось клонировать стратегию", 500);
        await ensureBaselineVersion(env, Number(created.id), params, name);
        await logEvent(env, "info", `Стратегия «${source.name}» склонирована в «${name}»`);
        return json({ ...created, params: mergeConfig(created.params) }, 201);
      }

      // --- Automatic strategy improvement ---
      if (path === "/api/v1/learning" && method === "GET") {
        const botId = Number(url.searchParams.get("bot_id") || 0) || null;
        const limit = Math.max(5, Math.min(100, Number(url.searchParams.get("limit") || "30") || 30));
        const overview = await learningOverview(env, { botId, limit });
        const slices = botId ? await closedTradeSlices(env, botId) : null;
        return json({ ...overview, ai: selfImproveInfo(env), slices });
      }

      if (path === "/api/v1/improvements" && method === "GET") {
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") || "100") || 100));
        const [improvements, switches] = await Promise.all([
          listImprovements(env, limit),
          listSwitches(env, 50),
        ]);
        return json({ improvements, switches });
      }

      if (path === "/api/v1/improvements/run" && method === "POST") {
        const body = (await request.json().catch(() => ({}))) as { bot_id?: number; bot_ids?: number[]; force?: boolean };
        const botId = Number(body.bot_id || 0) || undefined;
        const botIds = Array.isArray(body.bot_ids) ? body.bot_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : undefined;
        resetSubrequestBudget();
        const summary = await runAutoImprovements(env, { botId, botIds, force: Boolean(body.force) });
        await notifyLearningSummary(env, summary);
        return json(summary);
      }

      {
        const match = path.match(/^\/api\/v1\/improvements\/(\d+)\/(switch|reject)$/);
        if (match && method === "POST") {
          const id = Number(match[1]);
          try {
            if (match[2] === "switch") {
              return json(await applyImprovementSwitch(env, id));
            }
            return json({ improvement: await rejectImprovement(env, id) });
          } catch (cause) {
            if (cause instanceof ImprovementError) return error(cause.message, cause.status);
            throw cause;
          }
        }
      }

      {
        const match = path.match(/^\/api\/v1\/switches\/(\d+)\/rollback$/);
        if (match && method === "POST") {
          const id = Number(match[1]);
          try {
            return json(await rollbackSwitch(env, id));
          } catch (cause) {
            if (cause instanceof ImprovementError) return error(cause.message, cause.status);
            throw cause;
          }
        }
      }

      // --- Exchanges ---
      if (path === "/api/v1/exchanges" && method === "GET") {
        const { results } = await env.DB.prepare("SELECT * FROM exchanges ORDER BY id").all<any>();
        // Never ship stored credentials (even encrypted) in the list response:
        // the UI only needs the account metadata and a masked key hint.
        const safe = await Promise.all((results || []).map((row: any) => exchangePublicView(row, env)));
        return json(safe);
      }

      if (path.match(/^\/api\/v1\/exchanges\/(\d+)\/balance$/)) {
        const id = Number(path.match(/^\/api\/v1\/exchanges\/(\d+)\/balance$/)?.[1]);
        const account = await env.DB.prepare("SELECT * FROM exchanges WHERE id = ?")
          .bind(id)
          .first<ExchangeAccount>();
        if (!account) return error("Exchange account not found", 404);
        try {
          const balance = await fetchBalance(account, env);
          await env.DB.prepare(
            "UPDATE exchanges SET balance_quote = ?, last_error = NULL, last_check = CURRENT_TIMESTAMP WHERE id = ?",
          )
            .bind(balance, id)
            .run()
            .catch(() => undefined);
          return json({ id, balance, quote: "USDT" });
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : "Не удалось получить баланс";
          await env.DB.prepare(
            "UPDATE exchanges SET last_error = ?, last_check = CURRENT_TIMESTAMP WHERE id = ?",
          )
            .bind(message.slice(0, 300), id)
            .run()
            .catch(() => undefined);
          return error(message, 502);
        }
      }

      if (path.match(/^\/api\/v1\/exchanges\/(\d+)$/) && method === "GET") {
        const id = Number(path.match(/^\/api\/v1\/exchanges\/(\d+)$/)?.[1]);
        const account = await env.DB.prepare("SELECT * FROM exchanges WHERE id = ?")
          .bind(id)
          .first<any>();
        if (!account) return error("Exchange account not found", 404);
        // Credentials are never returned by the API: the UI only needs the
        // account metadata and a masked key hint.
        return json(await exchangePublicView(account, env));
      }

      if (path === "/api/v1/exchanges" && method === "POST") {
        if (!request) {
          return error("Invalid request: Request object is missing", 400);
        }
        const body = (await request.json()) as {
          name?: string;
          exchange?: string;
          api_key?: string;
          api_secret?: string;
          passphrase?: string;
          is_testnet?: boolean;
          testnet?: boolean;
          is_active?: boolean;
        };
        if (!body.name || !body.exchange || !body.api_key || !body.api_secret) {
          return error("Missing required fields");
        }
        if (!["bybit", "binance", "okx", "mexc"].includes(String(body.exchange))) {
          return error("Unsupported exchange", 400);
        }

        // Encrypt sensitive data into dedicated *_enc columns; the legacy
        // plaintext columns stay empty.
        const keyEnc = await encryptSecret(String(body.api_key), env.ENCRYPTION_KEY);
        const secretEnc = await encryptSecret(String(body.api_secret), env.ENCRYPTION_KEY);
        const passphraseEnc = body.passphrase ? await encryptSecret(String(body.passphrase), env.ENCRYPTION_KEY) : null;
        const isTestnet = Boolean(body.is_testnet ?? body.testnet);

        const created = await env.DB.prepare(
          `INSERT INTO exchanges 
          (name, exchange, api_key, api_secret, passphrase, api_key_enc, api_secret_enc, passphrase_enc, is_testnet, is_active, created_at) 
          VALUES (?, ?, '', '', NULL, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP) 
          RETURNING *`,
        )
          .bind(
            String(body.name),
            String(body.exchange),
            keyEnc,
            secretEnc,
            passphraseEnc,
            isTestnet ? 1 : 0,
            body.is_active !== false ? 1 : 0,
          )
          .first<any>();

        // Check the new credentials right away so the user knows whether the
        // exchange accepted them; the account is still saved either way.
        const checked = await verifyAndStoreExchange(env, created);
        const view = await exchangePublicView(checked.row, env);
        return json(
          {
            ...view,
            verified: checked.verified,
            balance_quote: checked.balance_quote,
            warning: checked.warning,
          },
          201,
        );
      }

      if (path.match(/^\/api\/v1\/exchanges\/(\d+)$/)) {
        const id = Number(path.match(/^\/api\/v1\/exchanges\/(\d+)$/)?.[1]);
        if (method === "PATCH" || method === "PUT") {
          if (!request) {
            return error("Invalid request: Request object is missing", 400);
          }
          const body = (await request.json()) as {
            name?: string;
            exchange?: string;
            api_key?: string;
            api_secret?: string;
            passphrase?: string;
            is_testnet?: boolean;
            testnet?: boolean;
            is_active?: boolean;
          };

          // Get current account to preserve existing encrypted data if not provided
          const current = await env.DB.prepare("SELECT * FROM exchanges WHERE id = ?")
            .bind(id)
            .first<any>();

          if (!current) return error("Exchange account not found", 404);
          if (body.exchange !== undefined && !["bybit", "binance", "okx", "mexc"].includes(String(body.exchange))) {
            return error("Unsupported exchange", 400);
          }

          const credentialsChanged = Boolean(body.api_key || body.api_secret || body.passphrase);
          const keyEnc = body.api_key
            ? await encryptSecret(String(body.api_key), env.ENCRYPTION_KEY)
            : current.api_key_enc;
          const secretEnc = body.api_secret
            ? await encryptSecret(String(body.api_secret), env.ENCRYPTION_KEY)
            : current.api_secret_enc;
          const passphraseEnc = body.passphrase
            ? await encryptSecret(String(body.passphrase), env.ENCRYPTION_KEY)
            : body.passphrase === ""
              ? null
              : current.passphrase_enc;
          const isTestnet =
            body.is_testnet !== undefined
              ? body.is_testnet
              : body.testnet !== undefined
                ? body.testnet
                : current.is_testnet === 1;
          const nextTestnet = isTestnet ? 1 : 0;

          // New credentials go to *_enc only. Legacy columns are cleared when
          // new credentials are supplied; otherwise they are left untouched so
          // old accounts keep working.
          const updated = await env.DB.prepare(
            `UPDATE exchanges 
            SET name = ?, exchange = ?, api_key = ?, api_secret = ?, passphrase = ?, 
                api_key_enc = ?, api_secret_enc = ?, passphrase_enc = ?,
                is_testnet = ?, is_active = ? 
            WHERE id = ?`,
          )
            .bind(
              body.name ?? current.name,
              body.exchange ?? current.exchange,
              credentialsChanged ? "" : current.api_key ?? "",
              credentialsChanged ? "" : current.api_secret ?? "",
              credentialsChanged ? null : current.passphrase ?? null,
              keyEnc,
              secretEnc,
              passphraseEnc,
              nextTestnet,
              body.is_active !== undefined ? (body.is_active ? 1 : 0) : current.is_active,
              id,
            )
            .run();

          if (!updated.success) return error("Failed to update exchange account");

          let result = await env.DB.prepare("SELECT * FROM exchanges WHERE id = ?")
            .bind(id)
            .first<any>();

          let verified: boolean | undefined;
          let warning: string | undefined;
          const shouldVerify = credentialsChanged || nextTestnet !== Number(current.is_testnet || 0);
          if (shouldVerify && result) {
            const checked = await verifyAndStoreExchange(env, result);
            result = checked.row;
            verified = checked.verified;
            warning = checked.warning || undefined;
          }

          const view = await exchangePublicView(result, env);
          return json(verified === undefined ? view : { ...view, verified, warning: warning ?? null });
        }
        
        if (method === "DELETE") {
          const deleted = await env.DB.prepare("DELETE FROM exchanges WHERE id = ?")
            .bind(id)
            .run();
          if (!deleted.success) return error("Failed to delete exchange account");
          return json({ success: true });
        }
      }

      // --- Bots ---
      if (path === "/api/v1/bots" && method === "GET") {
        const includeArchived = url.searchParams.get("include_archived") === "1";
        const { results } = await env.DB.prepare(
          `SELECT b.*, e.name as exchange_name, e.exchange as exchange_id, 
           s.name as strategy_name, s.description as strategy_description 
           FROM bots b 
           LEFT JOIN exchanges e ON e.id = b.exchange_account_id 
           LEFT JOIN strategies s ON s.id = b.strategy_id 
           ${includeArchived ? "" : "WHERE b.archived_at IS NULL"}
           ORDER BY b.id`
        ).all<any>();
        const normalized = (results || []).map((bot: any) => {
          const symbols = parseSymbols(bot.symbols);
          let config: any = {};
          try { config = typeof bot.config === "string" ? JSON.parse(bot.config) : (bot.config && typeof bot.config === "object" ? bot.config : {}); } catch { config = {}; }
          return { ...bot, symbols, config };
        });
        return json(normalized);
      }

      if (path === "/api/v1/bots" && method === "POST") {
        if (!request) {
          return error("Invalid request: Request object is missing", 400);
        }
        const body = (await request.json()) as {
          name?: string;
          exchange_account_id?: number;
          strategy_id?: number;
          symbols?: string[];
          mode?: string;
          auto_select?: boolean;
          auto_select_count?: number;
          auto_select_disjoint?: boolean;
          is_active?: boolean;
        };
        
        if (!body.name && !body.strategy_id) return error("Bot name required");
        if (!body.exchange_account_id) return error("Exchange account required");
        
        // Check if exchange account exists and is active
        const exchange = await env.DB.prepare("SELECT * FROM exchanges WHERE id = ?")
          .bind(body.exchange_account_id)
          .first<any>();
        if (!exchange) return error("Exchange account not found", 404);
        if (exchange.is_active !== 1) return error("Exchange account is not active");
        
        // A bot on a strategy always carries the strategy's exact name: the UI
        // asks the user only for the strategy, not for a second label to sync.
        let botName = String(body.name || "").trim();
        if (body.strategy_id) {
          const strategy = await env.DB.prepare("SELECT * FROM strategies WHERE id = ?")
            .bind(body.strategy_id)
            .first<any>();
          if (!strategy) return error("Strategy not found", 404);
          if (strategy.is_active !== 1) return error("Strategy is not active");
          botName = String(strategy.name);
        }
        
        const created = await env.DB.prepare(
          `INSERT INTO bots 
          (name, exchange_account_id, strategy_id, symbols, mode, auto_select, auto_select_count, auto_select_disjoint, status, created_at, updated_at) 
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'stopped', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) 
          RETURNING *`
        )
          .bind(
            botName,
            body.exchange_account_id,
            body.strategy_id,
            JSON.stringify((body.symbols || []).filter((symbol) => isTradableBase(String(symbol).split("/")[0]))),
            body.mode || "ai",
            body.auto_select ? 1 : 0,
            body.auto_select_count || 0,
            body.auto_select_disjoint ? 1 : 0,
          )
          .first<any>();
        
        await logEvent(env, "info", `Bot «${created.name}» создан`, created.id);
        return json({ ...created, symbols: parseSymbols(created.symbols) }, 201);
      }

      if (path.match(/^\/api\/v1\/bots\/(\d+)$/)) {
        const id = Number(path.match(/^\/api\/v1\/bots\/(\d+)$/)?.[1]);
        if (method === "PATCH" || method === "PUT") {
          if (!request) {
            return error("Invalid request: Request object is missing", 400);
          }
          const body = (await request.json()) as {
            name?: string;
            exchange_account_id?: number;
            strategy_id?: number;
            symbols?: string[];
            mode?: string;
            auto_select?: boolean;
            auto_select_count?: number;
            auto_select_disjoint?: boolean;
            is_active?: boolean;
          };
          
          const current = await env.DB.prepare("SELECT * FROM bots WHERE id = ?")
            .bind(id)
            .first<any>();
          if (!current) return error("Bot not found", 404);
          
          // Check if exchange account exists and is active (if provided)
          if (body.exchange_account_id !== undefined) {
            const exchange = await env.DB.prepare("SELECT * FROM exchanges WHERE id = ?")
              .bind(body.exchange_account_id)
              .first<any>();
            if (!exchange) return error("Exchange account not found", 404);
            if (exchange.is_active !== 1) return error("Exchange account is not active");
          }
          
          // Check if strategy exists and is active (if provided)
          let strategyName: string | null = null;
          const nextStrategyId = body.strategy_id !== undefined ? body.strategy_id : current.strategy_id;
          if (body.strategy_id !== undefined) {
            const strategy = await env.DB.prepare("SELECT * FROM strategies WHERE id = ?")
              .bind(body.strategy_id)
              .first<any>();
            if (!strategy) return error("Strategy not found", 404);
            if (strategy.is_active !== 1) return error("Strategy is not active");
            strategyName = String(strategy.name);
          } else if (nextStrategyId) {
            const strategy = await env.DB.prepare("SELECT name FROM strategies WHERE id = ?")
              .bind(nextStrategyId)
              .first<{ name: string }>();
            strategyName = strategy ? String(strategy.name) : null;
          }
          const nextName = strategyName ?? String(body.name ?? current.name);
          
          const updated = await env.DB.prepare(
            `UPDATE bots 
            SET name = ?, exchange_account_id = ?, strategy_id = ?, symbols = ?, 
                mode = ?, auto_select = ?, auto_select_count = ?, auto_select_disjoint = ?, updated_at = CURRENT_TIMESTAMP 
            WHERE id = ?`
          )
            .bind(
              nextName,
              body.exchange_account_id ?? current.exchange_account_id,
              body.strategy_id ?? current.strategy_id,
              JSON.stringify((body.symbols !== undefined ? parseSymbols(body.symbols) : parseSymbols(current.symbols)).filter((symbol) => isTradableBase(symbol.split("/")[0]))),
              body.mode ?? current.mode,
              body.auto_select !== undefined ? (body.auto_select ? 1 : 0) : current.auto_select,
              body.auto_select_count ?? current.auto_select_count,
              body.auto_select_disjoint !== undefined
                ? (body.auto_select_disjoint ? 1 : 0)
                : Number(current.auto_select_disjoint ?? 0),
              id,
            )
            .run();
          
          if (!updated.success) return error("Failed to update bot");
          
          const result = await env.DB.prepare(
            `SELECT b.*, e.name as exchange_name, e.exchange as exchange_id, 
             s.name as strategy_name, s.description as strategy_description 
             FROM bots b 
             LEFT JOIN exchanges e ON e.id = b.exchange_account_id 
             LEFT JOIN strategies s ON s.id = b.strategy_id 
             WHERE b.id = ?`
          )
            .bind(id)
            .first<any>();
          
          await logEvent(env, "info", `Bot «${result.name}» обновлен`, id);
          return json({ ...result, symbols: parseSymbols(result.symbols) });
        }
        
        if (method === "DELETE") {
          const bot = await env.DB.prepare("SELECT id, name FROM bots WHERE id = ?")
            .bind(id)
            .first<{ id: number; name: string }>();
          if (!bot) return error("Bot not found", 404);
          // trades.bot_id is a FOREIGN KEY to bots(id), so the bot cannot be
          // deleted while its trades point at it. History stays: trades and
          // positions are detached (bot_id = NULL), bot-owned bookkeeping is
          // removed, then the bot row itself is deleted — all in one batch.
          try {
            await env.DB.batch([
              env.DB.prepare("UPDATE trades SET bot_id = NULL WHERE bot_id = ?").bind(id),
              env.DB.prepare("UPDATE positions SET bot_id = NULL WHERE bot_id = ?").bind(id),
              env.DB.prepare("UPDATE strategy_lessons SET bot_id = NULL WHERE bot_id = ?").bind(id),
              env.DB.prepare("UPDATE strategy_suggestions SET bot_id = NULL WHERE bot_id = ?").bind(id),
              env.DB.prepare("DELETE FROM signals WHERE bot_id = ?").bind(id),
              env.DB.prepare("DELETE FROM events WHERE bot_id = ?").bind(id),
              env.DB.prepare("DELETE FROM bot_analyses WHERE bot_id = ?").bind(id),
              env.DB.prepare("DELETE FROM bot_strategy_switches WHERE bot_id = ?").bind(id),
              env.DB.prepare("DELETE FROM strategy_improvements WHERE bot_id = ?").bind(id),
              env.DB.prepare("DELETE FROM bots WHERE id = ?").bind(id),
            ]);
          } catch (cause) {
            const message = cause instanceof Error ? cause.message : String(cause);
            return error(`Не удалось удалить бота: ${message}`, 409);
          }
          await logEvent(
            env,
            "info",
            `Бот «${bot.name}» (#${id}) удалён: сделки и позиции сохранены без привязки к боту`,
            null,
          );
          return json({ success: true });
        }
      }

      // --- Bot actions ---
      if (path.match(/^\/api\/v1\/bots\/(\d+)\/archive$/)) {
        const id = Number(path.match(/^\/api\/v1\/bots\/(\d+)\/archive$/)?.[1]);
        if (method === "POST") {
          const bot = await env.DB.prepare("SELECT id, name FROM bots WHERE id = ?").bind(id).first<any>();
          if (!bot) return error("Bot not found", 404);
          const open = await env.DB.prepare("SELECT COUNT(*) AS n FROM positions WHERE bot_id = ? AND status = 'open'").bind(id).first<{ n: number }>();
          if (Number(open?.n || 0) > 0) return error("Нельзя убрать в корзину бота с открытыми позициями", 409);
          await env.DB.prepare("UPDATE bots SET status = 'stopped', archived_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(id).run();
          await logEvent(env, "info", `Бот «${bot.name}» #${id} убран в корзину`, null);
          return json({ ok: true, archived: id });
        }
        if (method === "DELETE") {
          await env.DB.prepare("UPDATE bots SET archived_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(id).run();
          return json({ ok: true, restored: id });
        }
      }

      if (path === "/api/v1/glm/status" && method === "GET") {
        const [budget, stats, { results }] = await Promise.all([
          glmBudgetState(env),
          glmReviewStats(env),
          env.DB.prepare("SELECT * FROM glm_signal_reviews ORDER BY id DESC LIMIT 30").all<any>(),
        ]);
        return json({ budget, stats, reviews: results || [] });
      }

      // Shadow trades: virtual positions opened from rejected signals, with
      // stop/take and net PnL — shows whether rejections cost profit or saved loss.
      if (path === "/api/v1/execution/stats" && method === "GET") {
        return json(await executionStats(env));
      }

      if (path === "/api/v1/shadow-trades" && method === "GET") {
        const [stats, { results }] = await Promise.all([
          shadowTradeStats(env),
          env.DB.prepare("SELECT * FROM shadow_trades ORDER BY id DESC LIMIT 50").all<any>(),
        ]);
        return json({ stats, shadow_trades: results || [] });
      }

      // Manual trigger for the batched GLM signal review (same code path as the
      // 15-minute learning tick); respects the daily GLM budget and caps.
      if (path === "/api/v1/glm/review/run" && method === "POST") {
        const body = (await request.json().catch(() => ({}))) as { max_batches?: number; max_reviews?: number };
        const summary = await runGlmSignalReview(env, {
          maxBatches: body.max_batches != null ? Number(body.max_batches) : undefined,
          maxReviews: body.max_reviews != null ? Number(body.max_reviews) : undefined,
        });
        return json({ ok: true, summary });
      }

      // Pre-call budget check without a network request: lets us verify that
      // the daily/monthly caps and the reserve block a call before it is sent.
      if (path === "/api/v1/glm/budget-check" && method === "POST") {
        const body = (await request.json().catch(() => ({}))) as {
          purpose?: string;
          messages?: Array<{ content?: string }>;
          max_tokens?: number;
        };
        const messages =
          Array.isArray(body.messages) && body.messages.length
            ? body.messages.map((m) => ({ content: String(m?.content || "") }))
            : [{ content: "ping" }];
        const maxTokens = Math.max(1, Math.min(8192, Number(body.max_tokens || 512)));
        const check = await checkGlmBudget(env, {
          purpose: String(body.purpose || "other"),
          messages,
          maxTokens,
        });
        return json(check);
      }

      if (path.match(/^\/api\/v1\/bots\/(\d+)\/run$/)) {
        const id = Number(path.match(/^\/api\/v1\/bots\/(\d+)\/run$/)?.[1]);
        const bot = await env.DB.prepare("SELECT * FROM bots WHERE id = ?")
          .bind(id)
          .first<any>();
        if (!bot) return error("Bot not found", 404);
        
        const result = await runCycle(env, id);
        return json(result);
      }

      if (path.match(/^\/api\/v1\/bots\/(\d+)\/stop$/)) {
        const id = Number(path.match(/^\/api\/v1\/bots\/(\d+)\/stop$/)?.[1]);
        const updated = await env.DB.prepare("UPDATE bots SET status = 'stopped' WHERE id = ?")
          .bind(id)
          .run();
        if (!updated.success) return error("Failed to stop bot");
        await logEvent(env, "info", `Bot остановлен`, id);
        return json({ success: true });
      }

      if (path.match(/^\/api\/v1\/bots\/(\d+)\/start$/)) {
        const id = Number(path.match(/^\/api\/v1\/bots\/(\d+)\/start$/)?.[1]);
        const updated = await env.DB.prepare("UPDATE bots SET status = 'running' WHERE id = ?")
          .bind(id)
          .run();
        if (!updated.success) return error("Failed to start bot");
        await logEvent(env, "info", `Bot запущен`, id);
        return json({ success: true });
      }

      // --- Bot analysis ---
      if (path.match(/^\/api\/v1\/bots\/(\d+)\/analysis$/)) {
        const botId = Number(path.match(/^\/api\/v1\/bots\/(\d+)\/analysis$/)?.[1]);
        const [analysis, stats] = await Promise.all([latestBotAnalysis(env, botId), botStats(env, botId)]);
        const bot = await env.DB.prepare("SELECT strategy_id FROM bots WHERE id = ?")
          .bind(botId)
          .first<{ strategy_id: number | null }>();
        const owner: LessonOwner = { strategyId: bot?.strategy_id ?? null, botId };
        const [lessons, suggestions] = await Promise.all([listLessons(env, owner), listSuggestions(env, owner, 5)]);
        return json({
          analysis,
          stats: stats.stats,
          losing_trades: stats.losers,
          losing_trades_total: stats.losers.length,
          closed_trades_total: stats.stats.closed,
          min_closed_trades: MIN_CLOSED_TRADES,
          min_losing_trades: MIN_LOSING_TRADES,
          can_analyze: stats.stats.closed >= MIN_CLOSED_TRADES && stats.losers.length >= MIN_LOSING_TRADES,
          lessons,
          suggestions,
          active_lessons: await activeLessonTexts(env, owner),
        });
      }

      // --- Bot lessons ---
      if (path.match(/^\/api\/v1\/bots\/(\d+)\/lessons$/) && method === "GET") {
        const botId = Number(path.match(/^\/api\/v1\/bots\/(\d+)\/lessons$/)?.[1]);
        const bot = await env.DB.prepare("SELECT strategy_id FROM bots WHERE id = ?")
          .bind(botId)
          .first<{ strategy_id: number | null }>();
        const owner: LessonOwner = { strategyId: bot?.strategy_id ?? null, botId };
        const [lessons, suggestions] = await Promise.all([listLessons(env, owner), listSuggestions(env, owner, 5)]);
        return json({ lessons, suggestions, active_lessons: await activeLessonTexts(env, owner) });
      }

      if (path.match(/^\/api\/v1\/bots\/(\d+)\/lessons$/) && method === "POST") {
        const botId = Number(path.match(/^\/api\/v1\/bots\/(\d+)\/lessons$/)?.[1]);
        const body = (await request.json().catch(() => ({}))) as { text?: string };
        const bot = await env.DB.prepare("SELECT strategy_id FROM bots WHERE id = ?")
          .bind(botId)
          .first<{ strategy_id: number | null }>();
        if (!bot) return error("Бот не найден", 404);
        const owner: LessonOwner = { strategyId: bot.strategy_id ?? null, botId };
        try {
          const lesson = await addLesson(env, owner, String(body.text || ""), {
            source: "manual",
            status: "active",
          });
          return json(lesson, 201);
        } catch (cause) {
          return error(cause instanceof Error ? cause.message : "Не удалось добавить урок", 400);
        }
      }

      // --- Lessons by id ---
      if (path.match(/^\/api\/v1\/lessons\/(\d+)$/)) {
        const id = Number(path.match(/^\/api\/v1\/lessons\/(\d+)$/)?.[1]);
        if (method === "PATCH" || method === "PUT") {
          const body = (await request.json().catch(() => ({}))) as {
            status?: "proposed" | "active" | "disabled";
            text?: string;
          };
          const lesson = await updateLesson(env, id, body);
          if (!lesson) return error("Урок не найден", 404);
          return json(lesson);
        }
        if (method === "DELETE") {
          const deleted = await deleteLesson(env, id);
          if (!deleted) return error("Урок не найден", 404);
          return json({ ok: true });
        }
      }

      // --- Suggestions ---
      if (path.match(/^\/api\/v1\/suggestions\/(\d+)$/) && method === "POST") {
        const id = Number(path.match(/^\/api\/v1\/suggestions\/(\d+)$/)?.[1]);
        const body = (await request.json().catch(() => ({}))) as { status?: string };
        if (body.status !== "rejected") {
          return error("Поддерживается только отклонение предложения", 400);
        }
        const suggestion = await setSuggestionStatus(env, id, "rejected");
        if (!suggestion) return error("Предложение не найдено или уже обработано", 404);
        return json(suggestion);
      }

      if (path.match(/^\/api\/v1\/suggestions\/(\d+)\/apply$/) && method === "POST") {
        const id = Number(path.match(/^\/api\/v1\/suggestions\/(\d+)\/apply$/)?.[1]);
        const suggestion = await env.DB.prepare("SELECT * FROM strategy_suggestions WHERE id = ?")
          .bind(id)
          .first<any>();
        if (!suggestion) return error("Предложение не найдено", 404);
        if (suggestion.status !== "proposed") {
          return error("Предложение уже обработано", 409);
        }
        // A bot-owned suggestion may not name a strategy: fall back to the
        // strategy that bot trades.
        let strategyId = suggestion.strategy_id ? Number(suggestion.strategy_id) : null;
        if (!strategyId && suggestion.bot_id) {
          const bot = await env.DB.prepare("SELECT strategy_id FROM bots WHERE id = ?")
            .bind(suggestion.bot_id)
            .first<{ strategy_id: number | null }>();
          strategyId = bot?.strategy_id ?? null;
        }
        if (!strategyId) return error("У предложения нет стратегии для применения", 400);
        const strategy = await env.DB.prepare("SELECT * FROM strategies WHERE id = ?")
          .bind(strategyId)
          .first<any>();
        if (!strategy) return error("Стратегия не найдена", 404);
        const before = mergeConfig(strategy.params);
        let changes: any[] = [];
        try {
          changes = JSON.parse(suggestion.changes || "[]");
        } catch {
          return error("Повреждённые данные предложения", 500);
        }
        const params = applyChanges(before, changes);
        if (params.kind === "style" && !params.style) params.style = "trend";
        const updated = await env.DB.prepare(
          "UPDATE strategies SET params = ?, kind = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? RETURNING *",
        )
          .bind(JSON.stringify(params), params.kind, strategyId)
          .first<any>();
        if (!updated) return error("Не удалось применить предложение", 500);
        await env.DB.prepare(
          "UPDATE strategy_suggestions SET status = 'applied', resolved_at = CURRENT_TIMESTAMP WHERE id = ?",
        )
          .bind(id)
          .run();
        await recordVersion(
          env,
          strategyId,
          params,
          "ai_suggestion",
          describeChanges(diffConfigs(before, params), 6),
          strategy.name,
        );
        await logEvent(env, "info", `Стратегия «${strategy.name}»: применено предложение ИИ #${id}`, null);
        return json({ ok: true, strategy_id: strategyId, params, changes });
      }

      // --- Bot auto-selection ---
      if (path.match(/^\/api\/v1\/bots\/([^/]+)\/autoselect$/) && method === "POST") {
        const botId = Number(path.match(/^\/api\/v1\/bots\/([^/]+)\/autoselect$/)?.[1]);
        const outcome = await runAutoSelectForBot(env, botId);
        if (outcome.error) return error(outcome.error, 400);
        return json(outcome.result);
      }

      // --- Bot analysis ---
      if (path === "/api/v1/ai/analyze-bot" && method === "POST") {
        const body = await request.json().catch(() => ({})) as { bot_id?: number; limit?: number };
        if (!body.bot_id) return error("Bot id required");
        try {
          const bot = await env.DB.prepare("SELECT id, name, strategy_id, config FROM bots WHERE id = ?")
            .bind(body.bot_id)
            .first<{ id: number; name: string; strategy_id: number | null; config: string | null }>();
          if (!bot) return error("Bot not found", 404);
          return json(await analyzeBot(env, bot, { limit: body.limit }));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return error(message, /минимум/i.test(message) ? 422 : 400);
        }
      }

      // --- Liquid symbols for backtest and manual pickers ---
      if (path === "/api/v1/symbols/top" && method === "GET") {
        const exchange = url.searchParams.get("exchange") || "bybit";
        const quote = url.searchParams.get("quote") || "USDT";
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") || "60") || 60));
        try {
          const result = await tradablePairs(exchange, quote);
          const coins = result.tickers
            .filter((t) => t.quote === quote && t.symbol !== `BTC/${quote}` && isTradableBase(t.base))
            .sort((a, b) => (b.volumeQuote24h || 0) - (a.volumeQuote24h || 0))
            .slice(0, limit)
            .map((t) => ({ symbol: t.symbol, price: t.price, change24h: t.change24h, volumeQuote24h: t.volumeQuote24h || 0 }));
          return json({ exchange, quote, source: result.source, pairs_total: result.pairs_total, updated_at: new Date().toISOString(), coins });
        } catch (err) {
          return error(err instanceof Error ? err.message : "Не удалось загрузить список монет", 503);
        }
      }

      // --- Market tickers ---
      if (path === "/api/v1/tickers" && method === "GET") {
        const tickers = await fetchTickers("bybit", "USDT");
        return json(tickers);
      }
      if (path.match(/^\/api\/v1\/tickers\/([^/]+)$/) && method === "GET") {
        const symbol = decodeURIComponent(path.match(/^\/api\/v1\/tickers\/([^/]+)$/)?.[1] || "BTC/USDT");
        const ticker = await fetchTicker("bybit", symbol);
        return json(ticker);
      }

      // --- Trades ---
      if (path === "/api/v1/trades" && method === "GET") {
        const { results } = await env.DB.prepare("SELECT * FROM trades ORDER BY created_at DESC LIMIT 100").all<any>();
        return json(results);
      }

      // --- Manual trade from «Портфель» ---
      // The buttons were dead: the UI posted here and got the 404 fallback.
      if (path === "/api/v1/manual/trade" && method === "POST") {
        const body = (await request.json().catch(() => ({}))) as {
          exchange_account_id?: number | string;
          symbol?: string;
          side?: string;
          quote_amount?: number | string;
          base_amount?: number | string;
          price?: number | string | null;
          order_type?: string;
          stop_loss?: number | string | null;
          take_profit?: number | string | null;
          reason?: string;
        };
        const accountId = Number(body.exchange_account_id);
        if (!Number.isFinite(accountId) || accountId <= 0) {
          return error("Выберите биржевой аккаунт", 400);
        }
        const account = await env.DB.prepare("SELECT * FROM exchanges WHERE id = ?")
          .bind(accountId)
          .first<ExchangeAccount>();
        if (!account) return error("Биржевой аккаунт не найден", 404);
        const side = body.side === "sell" ? "sell" : body.side === "buy" ? "buy" : null;
        if (!side) return error("Сторона сделки должна быть buy или sell", 400);
        if (!String(body.symbol || "").trim()) return error("Не указан символ", 400);

        const optionalNumber = (value: unknown): number | null => {
          if (value === null || value === undefined || value === "") return null;
          const parsed = Number(value);
          return Number.isFinite(parsed) ? parsed : null;
        };
        const input: ManualTradeInput = {
          symbol: String(body.symbol),
          side,
          quote_amount: optionalNumber(body.quote_amount) ?? undefined,
          base_amount: optionalNumber(body.base_amount) ?? undefined,
          price: optionalNumber(body.price),
          order_type: body.order_type === "limit" ? "limit" : "market",
          stop_loss: optionalNumber(body.stop_loss),
          take_profit: optionalNumber(body.take_profit),
          reason: body.reason,
        };
        try {
          const result = await executeManualTrade(env, account, input);
          return json({ ok: true, ...result });
        } catch (cause) {
          return error(cause instanceof Error ? cause.message : "Ручная сделка не прошла", 400);
        }
      }

      // --- PnL counter reset (history stays, KPI starts from zero) ---
      if (path === "/api/v1/pnl/reset" && method === "POST") {
        const last = await env.DB.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM trades").first<{
          id: number;
        }>();
        const afterTradeId = Number(last?.id || 0);
        await setSetting(env.DB, "reset_trade_id", String(afterTradeId));
        await setSetting(env.DB, "pnl_reset_at", new Date().toISOString());
        await logEvent(env, "warning", `Счётчик PnL сброшен после сделки #${afterTradeId}`);
        return json({ ok: true, after_trade_id: afterTradeId });
      }
      if (path === "/api/v1/trades/closed" && method === "GET") {
        const offset = Math.max(0, Number(url.searchParams.get("offset") || "0") || 0);
        const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") || "100") || 100));
        const symbol = url.searchParams.get("symbol");
        const botId = url.searchParams.get("bot_id");
        const mode = url.searchParams.get("mode");
        const clauses = ["t.status!='open'", "t.pnl IS NOT NULL"];
        const binds: any[] = [];
        if (symbol) { clauses.push("t.symbol = ?"); binds.push(symbol); }
        if (botId) { clauses.push("t.bot_id = ?"); binds.push(Number(botId)); }
        if (mode) { clauses.push("t.mode = ?"); binds.push(mode === "demo" ? "dry" : mode); }
        // «С момента сброса» is a real filter, not a no-op: the full reset
        // zeroes reset_trade_id, the PnL-counter reset stores the last trade id.
        if (url.searchParams.get("since_reset") === "1") {
          const resetRow = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
            .bind("reset_trade_id")
            .first<{ value: string }>();
          clauses.push("t.id > ?");
          binds.push(Number(resetRow?.value || 0) || 0);
        }
        const where = clauses.join(" AND ");
        const safeLimit = Math.max(1, Math.min(100, limit));
        const safeOffset = Math.max(0, offset);
        // Every clause above is a `?` placeholder filled from `binds`; without
        // `.bind(...binds)` a filtered request (mode=demo/live, symbol, bot)
        // died with D1 "Wrong number of parameter bindings".
        const { results } = await env.DB.prepare(
          `SELECT t.*, e.price AS entry_price, e.created_at AS entry_created_at, e.cost AS entry_cost,
                  e.amount AS entry_amount, e.fee AS entry_fee_value, e.order_id AS entry_order_id_value,
                  e.reason AS entry_reason_value, b.name AS bot_name_value,
                  tr.id AS review_id, tr.score AS review_score, tr.verdict AS review_verdict
             FROM trades t
             LEFT JOIN trades e ON e.id = t.entry_trade_id
             LEFT JOIN bots b ON b.id = t.bot_id
             LEFT JOIN trade_reviews tr ON tr.trade_id = t.id
            WHERE ${where}
            ORDER BY t.created_at DESC LIMIT ${safeLimit} OFFSET ${safeOffset}`,
        ).bind(...binds).all<any>();
        const items = (results || []).map((t: any) => {
          const sellFee = Number(t.fee || 0);
          const entryFee = Number(t.entry_fee ?? t.entry_fee_value ?? 0) || 0;
          const net = Number(t.net_pnl ?? t.pnl ?? 0) || 0;
          const totalFees = sellFee + entryFee;
          const buyCost = Number(t.entry_cost ?? t.cost ?? 0) || 0;
          const closedMs = dbUtcMs(t.closed_at || t.created_at);
          const openedMs = dbUtcMs(t.entry_created_at);
          return {
          id: t.id,
          symbol: String(t.symbol || ""),
          amount: Number(t.amount || 0),
          sell_price: Number(t.price || 0),
          sell_proceeds: Number(t.cost || t.price * t.amount || 0),
          sell_fee: sellFee,
          pnl: Number(t.pnl || 0),
          net_pnl: net,
          net,
          gross_pnl: net + totalFees,
          total_fees: totalFees,
          pnl_pct: buyCost > 0 ? round2((net / buyCost) * 100, 3) : null,
          duration_sec: openedMs !== null && closedMs !== null && closedMs >= openedMs
            ? Math.round((closedMs - openedMs) / 1000)
            : null,
          entry_trade_id: t.entry_trade_id ?? null,
          entry_fee: Number(t.entry_fee || 0),
          reason: t.reason ?? null,
          mode: t.mode ?? "dry",
          exchange: t.exchange ?? null,
          exchange_name: t.exchange ?? null,
          exchange_account_id: t.exchange_account_id ?? null,
          bot_id: t.bot_id ?? null,
          bot_name: t.bot_name_value ?? null,
          closed_at: t.closed_at || t.created_at,
          order_id: t.order_id ?? null,
          stop_loss: t.stop_loss ?? null,
          take_profit: t.take_profit ?? null,
          buy_price: t.entry_price != null ? Number(t.entry_price) : null,
          buy_cost: t.entry_cost != null ? Number(t.entry_cost) : null,
          buy_amount: t.entry_amount != null ? Number(t.entry_amount) : null,
          buy_fee: t.entry_fee_value != null ? Number(t.entry_fee_value) : null,
          opened_at: t.entry_created_at ?? null,
          entry_reason: t.entry_reason_value ?? null,
          entry_order_id: t.entry_order_id_value ?? null,
          review_id: t.review_id ?? null,
          review_score: t.review_score != null ? Number(t.review_score) : null,
          review_verdict: t.review_verdict ?? null,
          };
        });
        // The totals follow the same filters — otherwise the «Демо» tab showed
        // the totals of every trade, live ones included.
        const totals = await env.DB.prepare(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN COALESCE(t.net_pnl, t.pnl) > 0 THEN 1 ELSE 0 END) AS wins,
                  SUM(CASE WHEN COALESCE(t.net_pnl, t.pnl) < 0 THEN 1 ELSE 0 END) AS losses,
                  SUM(COALESCE(t.net_pnl, t.pnl, 0)) AS net,
                  SUM(COALESCE(t.fee, 0) + COALESCE(t.entry_fee, e.fee, 0)) AS fees
             FROM trades t
             LEFT JOIN trades e ON e.id = t.entry_trade_id
            WHERE ${where}`,
        ).bind(...binds).first<any>();
        const fees = Number(totals?.fees || 0);
        const net = Number(totals?.net || 0);
        return json({
          items,
          total: Number(totals?.total || 0),
          totals: {
            gross: round2(net + fees),
            fees: round2(fees),
            net: round2(net),
            wins: Number(totals?.wins || 0),
            losses: Number(totals?.losses || 0),
          },
          limit,
          offset,
        });
      }

      // --- Full statistics reset ---
      if (path === "/api/v1/stats/reset" && method === "POST") {
        const body = await request.json().catch(() => ({})) as { confirm?: string };
        if (body.confirm !== "СБРОС") return error("Требуется подтверждение СБРОС", 400);
        const open = await env.DB.prepare("SELECT COUNT(*) AS total FROM positions WHERE status='open'").first<{ total: number }>();
        if ((open?.total ?? 0) > 0) return error("Нельзя сбросить статистику при открытых позициях", 409);
        const before: Record<string, number> = {};
        for (const table of ["trades", "positions", "signals", "events", "trade_reviews", "strategy_lessons", "strategy_suggestions", "strategy_versions", "bot_analyses", "strategy_improvements", "bot_strategy_switches", "learning_journal", "glm_signal_reviews", "shadow_trades", "order_executions"]) {
          const row = await env.DB.prepare(`SELECT COUNT(*) AS total FROM ${table}`).first<{ total: number }>().catch(() => ({ total: 0 }));
          before[table] = Number(row?.total || 0);
        }
        for (const table of ["trade_reviews", "strategy_lessons", "strategy_suggestions", "strategy_versions", "bot_analyses", "strategy_improvements", "bot_strategy_switches", "glm_signal_reviews", "shadow_trades", "order_executions", "signals", "events", "positions", "trades", "learning_journal"]) {
          await env.DB.prepare(`DELETE FROM ${table}`).run().catch(() => undefined);
        }
        const removed: Record<string, number> = {};
        for (const table of ["trades", "positions", "signals", "events", "trade_reviews", "strategy_lessons", "strategy_suggestions", "strategy_versions", "bot_analyses", "strategy_improvements", "bot_strategy_switches", "learning_journal", "glm_signal_reviews", "shadow_trades", "order_executions"]) {
          removed[table] = before[table] || 0;
        }
        await setSetting(env.DB, "reset_trade_id", "0");
        await env.DB.prepare("DELETE FROM settings WHERE key = 'pnl_reset_at'").run().catch(() => undefined);
        return json({ ok: true, before, removed });
      }

      // --- Events ---
      if (path === "/api/v1/events" && method === "GET") {
        const { results } = await env.DB.prepare("SELECT * FROM events ORDER BY created_at DESC LIMIT 100").all<any>();
        return json(results);
      }

      // --- Engine cycle ---
      if (path === "/api/v1/engine/run" && method === "POST") {
        // The UI's "check now" passes one bot's id; without it every running
        // bot is cycled. An unknown/blank id means "all".
        const botId = Number(url.searchParams.get("bot_id") || "0") || undefined;
        const result = await runCycle(env, botId);
        return json(result);
      }

      // --- Backtest compatibility ---
      // Bybit is the primary history venue, but from some Cloudflare locations
      // it answers with an empty body (region block) for every pair. Fall back
      // to OKX for those pairs instead of dropping them as "no data"; a venue
      // that failed outright is skipped for the rest of this request so the
      // 50-request invocation budget isn't spent on repeated refusals.
      const backtestVenues = ["bybit", "mexc", "okx"];
      // Backtest history changes slowly; replaying the same 60–90 days in a
      // second call should not hit the exchanges again. Without this, Run
      // re-downloaded every coin (plus BTC) after Load already did, and on a
      // mobile Telegram webview the slow fallback venues made the request
      // exceed the webview's timeout ("Не удаётся связаться с API").
      const BACKTEST_CACHE_TTL_MS = 6 * 60 * 60_000;
      const backtestCacheKey = (symbol: string, limit: number) => `bt:${symbol}|1h|${limit}`;
      const readBacktestCache = async (symbol: string, limit: number) => {
        try {
          const row = await env.DB.prepare(
            "SELECT candles, fetched_at FROM candle_cache WHERE key = ?",
          )
            .bind(backtestCacheKey(symbol, limit))
            .first<{ candles: string; fetched_at: number }>();
          if (!row || Date.now() - Number(row.fetched_at || 0) >= BACKTEST_CACHE_TTL_MS) return null;
          const candles = JSON.parse(row.candles);
          return Array.isArray(candles) && candles.length ? (candles as Awaited<ReturnType<typeof fetchCandleHistory>>) : null;
        } catch {
          return null;
        }
      };
      const writeBacktestCache = async (
        symbol: string,
        limit: number,
        candles: Awaited<ReturnType<typeof fetchCandleHistory>>,
        venue: string,
      ) => {
        try {
          await env.DB.prepare(
            "INSERT INTO candle_cache (key, source, candles, fetched_at) VALUES (?, ?, ?, ?) " +
              "ON CONFLICT(key) DO UPDATE SET source = excluded.source, candles = excluded.candles, fetched_at = excluded.fetched_at",
          )
            .bind(backtestCacheKey(symbol, limit), `backtest:${venue}`, JSON.stringify(candles), Date.now())
            .run();
        } catch {
          // cache is an optimization only
        }
      };
      const loadBacktestCandles = async (
        symbol: string,
        limit: number,
      ): Promise<{ candles: Awaited<ReturnType<typeof fetchCandleHistory>>; venue: string; notes: string[] }> => {
        const cached = await readBacktestCache(symbol, limit);
        if (cached) return { candles: cached, venue: "cache", notes: [`cache: ${cached.length} баров`] };
        let best: Awaited<ReturnType<typeof fetchCandleHistory>> = [];
        let bestVenue = "";
        let lastError = "";
        const notes: string[] = [];
        for (const venue of backtestVenues) {
          try {
            const candles = await fetchCandleHistory(venue, symbol, "1h", limit);
            notes.push(`${venue}: ${candles.length} баров`);
            if (candles.length > best.length) {
              best = candles;
              bestVenue = venue;
            }
            // A partial page-walk (venue rate limit) is usable, but another
            // venue may still fill the requested window — keep the longest.
            if (candles.length >= Math.max(150, Math.min(limit, 2000) - 10)) {
              await writeBacktestCache(symbol, limit, candles, venue);
              return { candles, venue, notes };
            }
            lastError = `${venue}: получено баров ${candles.length}`;
          } catch (cause) {
            const message = cause instanceof Error ? cause.message : String(cause);
            notes.push(`${venue}: ${message.slice(0, 120)}`);
            lastError = message;
          }
        }
        if (best.length) {
          await writeBacktestCache(symbol, limit, best, bestVenue);
          return { candles: best, venue: bestVenue, notes };
        }
        if (lastError) throw new Error(lastError);
        return { candles: [], venue: "", notes };
      };

      if (path === "/api/v1/backtest/load" && method === "POST") {
        const body = await request.json().catch(() => ({})) as { symbol?:string; days?:number; exchange?:string };
        const symbol = body.symbol || "BTC/USDT";
        const days = body.days || 30;
        const loaded = await loadBacktestCandles(
          symbol,
          Math.min(Math.max(days*24+120,150),2280),
        );
        const candles = loaded.candles;
        return json({ symbol, days, exchange: loaded.venue, venues: loaded.notes, complete: candles.length >= 150, cached:loaded.venue==="cache", bars:candles.length, added:candles.length, progress:candles.length>=150?100:Math.floor(candles.length/2.28), candles:[], btcCandles:[] });
      }
      if (path === "/api/v1/backtest/run" && method === "POST") {
        const body = await request.json().catch(() => ({})) as { symbols?:string[]; symbol?:string; days?:number; balance?:number; use4h?:boolean; strategy_id?:number; config_override?:any };
        const symbols = body.symbols?.length ? body.symbols : [body.symbol || "BTC/USDT"];
        const days = body.days || 30;
        const balance = body.balance || 1000;
        const reports: BacktestReport[] = [];
        const skipped: Array<{ symbol: string; reason: string }> = [];
        let rawConfig: any = body.config_override || {};
        if (body.strategy_id) {
          const strategy = await env.DB.prepare("SELECT params FROM strategies WHERE id = ?")
            .bind(body.strategy_id)
            .first<{ params: string }>();
          const base = strategy?.params ? JSON.parse(strategy.params) : {};
          // Both given: the strategy is the base, the override deep-patches it
          // (mergeConfig inside backtestSymbol normalizes the result).
          rawConfig = body.config_override ? deepMergeConfig(base, body.config_override) : base;
        }
        // Profile bot (B): every coin runs the template of its daily style.
        const baseConfig = mergeConfig(rawConfig);
        const coinProfiles = baseConfig.kind === "profile" ? await loadCoinProfiles(env) : null;
        for (const symbol of symbols) {
          let candles: Awaited<ReturnType<typeof fetchCandleHistory>>;
          try {
            const loaded = await loadBacktestCandles(
              symbol,
              Math.min(Math.max(days*24+120,150),2280),
            );
            candles = loaded.candles;
          } catch (cause) {
            skipped.push({ symbol, reason: `история не загрузилась: ${cause instanceof Error ? cause.message : "ошибка сети"}` });
            continue;
          }
          if (candles.length < 150) {
            skipped.push({ symbol, reason: `мало истории: ${candles.length} баров из 150` });
            continue;
          }
          let btcCandles = candles;
          if (symbol !== "BTC/USDT") {
            try {
              btcCandles = (await loadBacktestCandles(
                "BTC/USDT",
                candles.length,
              )).candles;
            } catch {
              btcCandles = [];
            }
          }
          try {
            const profileStyle = coinProfiles ? normalizeCoinStyle(coinProfiles.get(symbol)?.style) : undefined;
            const report = await backtestSymbol(symbol, candles, rawConfig, { startBalance:balance, use4h:body.use4h!==false, btcCandles, env, profileStyle });
            reports.push(report);
          } catch (cause) {
            skipped.push({ symbol, reason: `ошибка расчёта: ${cause instanceof Error ? cause.message : "неизвестная ошибка"}` });
          }
        }
        const summary = summarizeBacktest(reports, balance);
        const trades = reports.flatMap(r=>r.trades).sort((a,b)=>a.entry_ts-b.entry_ts);
        const perSymbol = reports.map(r=>({ symbol:r.symbol,bars:r.bars,from:r.from,to:r.to,stats:r.stats }));
        return json({
          label:"Backtest",
          balance,
          days,
          use4h:body.use4h!==false,
          fee_pct:0.1,
          slippage_pct:0.05,
          symbols:reports.map(r=>r.symbol),
          missing:symbols.filter(s=>!reports.some(r=>r.symbol===s)),
          skipped,
          short:[],
          stats:{...summary.stats, symbols:reports.length, days},
          equity_curve:summary.equity_curve,
          per_symbol:perSymbol,
          trades,
        });
      }

      // --- Self-improving optimizer (the client drives it one step per request) ---
      // A single worker invocation only has CPU for one 4-coin replay, so the
      // worker owns the session, the scoring and the AI, and the browser runs
      // the baseline/proposed replays and reports the numbers back.
      if (path === "/api/v1/backtest/optimize/start" && method === "POST") {
        const body = (await request.json().catch(() => ({}))) as {
          strategy_id?: number | string;
          symbols?: unknown;
          days?: number | string;
          balance?: number | string;
          use4h?: boolean;
          max_iterations?: number | string;
        };
        const strategyId = Number(body.strategy_id);
        if (!Number.isFinite(strategyId) || strategyId <= 0) {
          return error("Не указана стратегия", 400);
        }
        const strategy = await env.DB.prepare("SELECT id, name FROM strategies WHERE id = ?")
          .bind(strategyId)
          .first<{ id: number; name: string }>();
        if (!strategy) return error("Стратегия не найдена", 404);
        const symbols = Array.isArray(body.symbols)
          ? body.symbols.map(String).filter(Boolean).slice(0, OPTIMIZE_LIMITS.symbols)
          : [];
        if (!symbols.length) return error("Выберите хотя бы одну монету", 400);
        const days = Math.min(Math.max(Number(body.days) || 90, 7), 365);
        const balance = Math.max(Number(body.balance) || 1000, 10);
        const maxIterations = Math.min(
          Math.max(Math.round(Number(body.max_iterations) || OPTIMIZE_DEFAULTS.max_iterations), 1),
          OPTIMIZE_LIMITS.max_iterations,
        );
        const session = await createSession(env, strategyId, {
          strategy_name: strategy.name,
          symbols,
          days,
          balance,
          use4h: body.use4h !== false,
          max_iterations: maxIterations,
          min_trades: OPTIMIZE_DEFAULTS.min_trades,
        });
        return json({ session: publicSession(session) }, 201);
      }

      if (path === "/api/v1/backtest/optimize/propose" && method === "POST") {
        const body = (await request.json().catch(() => ({}))) as { session_id?: number | string };
        const session = await loadSession(env, Number(body.session_id));
        if (!session) return error("Сессия не найдена", 404);
        if (session.status === "applied") return error("Сессия уже применена", 409);
        try {
          const proposal = await proposeNext(env, session);
          if (!proposal.stop) {
            session.pending = {
              iteration: proposal.iteration,
              params: proposal.params,
              changes: proposal.changes,
              rationale: proposal.rationale,
            };
            await saveSession(env, session);
          }
          return json(proposal);
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause);
          // Groq's per-minute cap is a normal step in a long loop: the UI waits
          // for `retry_after` seconds and asks again.
          if (/429|rate limit|too many requests|quota/i.test(message)) {
            const wait = Number(/(\d+(?:\.\d+)?)\s*s\b/i.exec(message)?.[1] ?? 15);
            return new Response(
              JSON.stringify({
                success: false,
                error: message,
                retry_after: Math.min(60, Math.max(5, Math.round(wait))),
              }),
              { status: 429, headers: { "Content-Type": "application/json", ...CORS } },
            );
          }
          return error(message, 502);
        }
      }

      if (path === "/api/v1/backtest/optimize/report" && method === "POST") {
        const body = (await request.json().catch(() => ({}))) as {
          session_id?: number | string;
          iteration?: number | string;
          stats?: any;
          per_symbol?: any;
          exit_kinds?: any;
        };
        const session = await loadSession(env, Number(body.session_id));
        if (!session) return error("Сессия не найдена", 404);
        const iteration = Number(body.iteration);
        if (!Number.isFinite(iteration) || iteration < 0) {
          return error("Не указана итерация", 400);
        }
        const rawStats = body.stats || {};
        if (!Number.isFinite(Number(rawStats.trades))) {
          return error("Отчёт без статистики сделок", 400);
        }
        const cleanStats: BacktestReport["stats"] = {
          trades: Number(rawStats.trades) || 0,
          wins: Number(rawStats.wins) || 0,
          losses: Number(rawStats.losses) || 0,
          win_rate: Number(rawStats.win_rate) || 0,
          gross_pnl: Number(rawStats.gross_pnl) || 0,
          fees: Number(rawStats.fees) || 0,
          net_pnl: Number(rawStats.net_pnl) || 0,
          net_pnl_pct: Number(rawStats.net_pnl_pct) || 0,
          max_drawdown_pct: Number(rawStats.max_drawdown_pct) || 0,
          avg_bars: Number(rawStats.avg_bars) || 0,
          avg_win_pct: Number(rawStats.avg_win_pct) || 0,
          avg_loss_pct: Number(rawStats.avg_loss_pct) || 0,
          profit_factor:
            rawStats.profit_factor === null || rawStats.profit_factor === undefined
              ? null
              : Number(rawStats.profit_factor) || 0,
          blocked_by_4h: Number(rawStats.blocked_by_4h) || 0,
          setups: Number(rawStats.setups) || 0,
        };
        const perSymbol = Array.isArray(body.per_symbol)
          ? body.per_symbol.slice(0, OPTIMIZE_LIMITS.symbols).map((row: any) => ({
              symbol: String(row?.symbol || ""),
              trades: Number(row?.trades) || 0,
              win_rate: Number(row?.win_rate) || 0,
              net_pnl_pct: Number(row?.net_pnl_pct) || 0,
              max_drawdown_pct: Number(row?.max_drawdown_pct) || 0,
            }))
          : [];
        const kinds = body.exit_kinds || {};
        const exitKinds: OptimizeAttempt["exit_kinds"] = {
          stop: Number(kinds.stop) || 0,
          target: Number(kinds.target) || 0,
          indicator: Number(kinds.indicator) || 0,
          end: Number(kinds.end) || 0,
        };

        // A retried request must not append a second attempt: same iteration,
        // same row.
        const existingIndex = session.attempts.findIndex((a) => a.iteration === iteration);
        const existing = existingIndex >= 0 ? session.attempts[existingIndex] : null;
        let params: StrategyConfig;
        let changes: any[] = [];
        let rationale = "Исходная версия";
        if (iteration === 0) {
          const strategy = await env.DB.prepare("SELECT params FROM strategies WHERE id = ?")
            .bind(session.strategy_id)
            .first<{ params: string }>();
          params = mergeConfig(strategy?.params ?? {});
        } else if (session.pending && session.pending.iteration === iteration) {
          params = session.pending.params;
          changes = session.pending.changes;
          rationale = session.pending.rationale;
        } else if (existing) {
          params = existing.params;
          changes = existing.changes;
          rationale = existing.rationale;
        } else {
          return error("Для этой итерации нет предложения ИИ", 409);
        }

        const score = scoreStats(cleanStats, session.settings.min_trades);
        const met = targetMet(cleanStats, session.settings.min_trades);
        const attempt: OptimizeAttempt = {
          iteration,
          rationale,
          changes,
          params,
          stats: cleanStats,
          per_symbol: perSymbol,
          exit_kinds: exitKinds,
          score,
          target_met: met,
          created_at: existing?.created_at ?? new Date().toISOString(),
        };
        if (existingIndex >= 0) session.attempts[existingIndex] = attempt;
        else session.attempts.push(attempt);
        session.attempts.sort((a, b) => a.iteration - b.iteration);
        session.pending = null;
        const best = bestAttempt(session);
        session.best_iteration = best ? best.iteration : null;
        if (met || session.attempts.length > session.settings.max_iterations) {
          session.status = "done";
        }
        await saveSession(env, session);
        return json({
          session: publicSession(session),
          target_met: met,
          is_best: best ? best.iteration === iteration : false,
        });
      }

      if (path === "/api/v1/backtest/optimize/apply" && method === "POST") {
        const body = (await request.json().catch(() => ({}))) as {
          session_id?: number | string;
          iteration?: number | string;
        };
        const session = await loadSession(env, Number(body.session_id));
        if (!session) return error("Сессия не найдена", 404);
        const requested = body.iteration !== undefined && body.iteration !== null
          ? Number(body.iteration)
          : session.best_iteration;
        const attempt = session.attempts.find((a) => a.iteration === requested);
        if (!attempt) return error("Итерация не найдена", 404);
        const strategy = await env.DB.prepare("SELECT * FROM strategies WHERE id = ?")
          .bind(session.strategy_id)
          .first<any>();
        if (!strategy) return error("Стратегия не найдена", 404);
        const params = mergeConfig(attempt.params);
        const updated = await env.DB.prepare(
          "UPDATE strategies SET params = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? RETURNING *",
        )
          .bind(JSON.stringify(params), session.strategy_id)
          .first<any>();
        if (!updated) return error("Не удалось применить параметры", 500);
        const note = `Авто-улучшение: итерация #${attempt.iteration} (оценка ${attempt.score.toFixed(2)})`;
        await recordVersion(env, session.strategy_id, params, "optimizer", note, strategy.name);
        session.status = "applied";
        session.applied_iteration = attempt.iteration;
        await saveSession(env, session);
        await logEvent(env, "info", `Стратегия «${strategy.name}»: ${note}`, null);
        return json({
          ok: true,
          note: `${note}. Вернуть прежние параметры можно в истории версий.`,
          strategy: { ...updated, params: mergeConfig(updated.params) },
        });
      }

      if (path === "/api/v1/backtest/optimize/stop" && method === "POST") {
        const body = (await request.json().catch(() => ({}))) as { session_id?: number | string };
        const session = await loadSession(env, Number(body.session_id));
        if (!session) return error("Сессия не найдена", 404);
        if (session.status !== "applied") session.status = "stopped";
        session.pending = null;
        await saveSession(env, session);
        return json({ session: publicSession(session) });
      }

      if (path === "/api/v1/backtest/optimize" && method === "GET") {
        const strategyId = Number(url.searchParams.get("strategy_id"));
        if (!Number.isFinite(strategyId) || strategyId <= 0) {
          return error("Не указана стратегия", 400);
        }
        return json({ sessions: await listSessions(env, strategyId, 10) });
      }

      if (path.match(/^\/api\/v1\/backtest\/optimize\/(\d+)$/) && method === "GET") {
        const id = Number(path.match(/^\/api\/v1\/backtest\/optimize\/(\d+)$/)?.[1]);
        const session = await loadSession(env, id);
        if (!session) return error("Сессия не найдена", 404);
        return json({ session: publicSession(session) });
      }

      // --- Positions ---
      if (path === "/api/v1/positions" && method === "GET") {
        const { results } = await env.DB.prepare(
          `SELECT p.*, b.name as bot_name, s.name as strategy_name 
           FROM positions p 
           LEFT JOIN bots b ON p.bot_id = b.id 
           LEFT JOIN strategies s ON b.strategy_id = s.id 
           ORDER BY p.id`
        ).all<any>();
        return json(results);
      }

      // --- Close one open position at the market («Портфель» → «Закрыть») ---
      // The portfolio page has always called this path, but the route was
      // never wired here: the click got the fallback 404 and the position
      // stayed open. The sell itself goes through the engine path
      // (entry link, fees, net PnL, Telegram) via closePositionManually.
      const positionClose = path.match(/^\/api\/v1\/positions\/(\d+)\/close$/);
      if (positionClose && method === "POST") {
        try {
          const result = await closePositionManually(env, Number(positionClose[1]));
          return json({ ok: true, ...result });
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause);
          if (/не найдена/i.test(message)) return error(message, 404);
          return error(message, 502);
        }
      }

      // --- Edit the stop/target of one open position ---
      // Same story as /close: the button existed in the UI, the route did not.
      const positionLevels = path.match(/^\/api\/v1\/positions\/(\d+)\/levels$/);
      if (positionLevels && method === "PUT") {
        if (!request) return error("Invalid request: Request object is missing", 400);
        const id = Number(positionLevels[1]);
        const body = (await request.json().catch(() => ({}))) as {
          stop_loss?: number | string | null;
          take_profit?: number | string | null;
        };
        const position = await env.DB.prepare(
          "SELECT id, avg_price, status FROM positions WHERE id = ?",
        )
          .bind(id)
          .first<{ id: number; avg_price: number; status: string }>();
        if (!position) return error("Position not found", 404);
        if (position.status !== "open") return error("Позиция уже закрыта", 409);
        const stop = Number(body.stop_loss);
        const target = Number(body.take_profit);
        if (!(stop > 0) || !(target > 0)) {
          return error("Укажите и стоп-лосс, и тейк-профит — позиция не должна оставаться без защиты", 400);
        }
        const entry = Number(position.avg_price);
        if (!(stop < entry)) return error("Стоп-лосс должен быть ниже цены входа", 400);
        if (!(target > entry)) return error("Тейк-профит должен быть выше цены входа", 400);
        await env.DB.prepare(
          "UPDATE positions SET stop_loss = ?, take_profit = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        )
          .bind(stop, target, id)
          .run();
        await logEvent(env, "info", `Уровни позиции #${id} обновлены: стоп ${stop}, тейк ${target}`, null);
        return json({ ok: true, id, stop_loss: stop, take_profit: target });
      }

      // --- Trading signals ---
      if (path === "/api/v1/signals/parse" && method === "POST") {
        const body = (await request.json().catch(() => ({}))) as { text?: string };
        const text = String(body.text || "");
        if (!text.trim()) return error("Пустой текст сигнала", 400);
        try {
          return json({ raw: text, parsed: parseSignal(text) });
        } catch (cause) {
          return error(cause instanceof Error ? cause.message : "Не удалось разобрать сигнал", 400);
        }
      }

      if (path === "/api/v1/signals" && method === "GET") {
        const { results } = await env.DB.prepare(
          `SELECT s.*, b.name as bot_name, NULL as position_symbol
           FROM signals s
           LEFT JOIN bots b ON s.bot_id = b.id
           ORDER BY s.id DESC`
        ).all<any>();
        return json(results);
      }

      // --- Charts (страница «Графики») ---
      // The chart page draws candles with lightweight-charts and expects marker
      // times in SECONDS (frontend/src/lib/types.ts, ChartResponse). Candles
      // come from the same 4-minute cache the engine uses, so opening a chart
      // costs the venue nothing until the cache expires.
      const CHART_TIMEFRAMES = ["1m", "5m", "15m", "1h", "4h", "1d"];
      const chartTimeframe = (): string => {
        const requested = String(url.searchParams.get("timeframe") || ENTRY_TIMEFRAME).toLowerCase();
        return CHART_TIMEFRAMES.includes(requested) ? requested : ENTRY_TIMEFRAME;
      };
      const chartLimit = (): number => Math.min(Math.max(Number(url.searchParams.get("limit") || "300") || 300, 50), 500);
      const isoSeconds = (value: unknown): number | null => {
        if (!value) return null;
        const text = String(value);
        const ms = Date.parse(text.includes("T") ? text : `${text.replace(" ", "T")}Z`);
        return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
      };
      const chartCandles = (symbol: string, timeframe: string, limit: number) =>
        fetchCandles(env, "bybit", symbol, timeframe, limit);

      if (path === "/api/v1/candles" && method === "GET") {
        const symbol = toCanonicalSymbol(String(url.searchParams.get("symbol") || "BTC/USDT"));
        const timeframe = chartTimeframe();
        const candles = await chartCandles(symbol, timeframe, chartLimit());
        return json({
          kind: "symbol",
          symbol,
          timeframe,
          exchange: String(url.searchParams.get("exchange") || "bybit"),
          candles,
          markers: { current: candles[candles.length - 1]?.close ?? null },
        });
      }

      const positionChart = path.match(/^\/api\/v1\/positions\/(\d+)\/chart$/);
      if (positionChart && method === "GET") {
        const row = await env.DB.prepare("SELECT * FROM positions WHERE id = ?")
          .bind(Number(positionChart[1]))
          .first<any>();
        if (!row) return error("Position not found", 404);
        const timeframe = chartTimeframe();
        const candles = await chartCandles(String(row.symbol), timeframe, chartLimit());
        return json({
          kind: "position",
          symbol: row.symbol,
          timeframe,
          exchange: "bybit",
          candles,
          markers: {
            entry: { price: Number(row.avg_price) || null, time: isoSeconds(row.opened_at) },
            stop_loss: row.stop_loss ?? null,
            take_profit: row.take_profit ?? null,
            trailing_stop: row.trailing_stop ?? null,
            current: candles[candles.length - 1]?.close ?? null,
          },
          position: {
            id: row.id,
            amount: Number(row.amount || 0),
            avg_price: Number(row.avg_price || 0),
            opened_at: row.opened_at ?? null,
            status: row.status ?? "open",
          },
        });
      }

      const tradeChart = path.match(/^\/api\/v1\/trades\/(\d+)\/chart$/);
      if (tradeChart && method === "GET") {
        const row = await env.DB.prepare("SELECT * FROM trades WHERE id = ?")
          .bind(Number(tradeChart[1]))
          .first<any>();
        if (!row) return error("Trade not found", 404);
        // The closing row carries the sell; the opening buy is the row it points
        // at (entry_trade_id). Older rows have no pointer — then take the latest
        // buy of the same bot and symbol before the close.
        const entry = row.entry_trade_id
          ? await env.DB.prepare("SELECT * FROM trades WHERE id = ?").bind(row.entry_trade_id).first<any>()
          : await env.DB.prepare(
              "SELECT * FROM trades WHERE symbol = ? AND side = 'buy' AND price IS NOT NULL AND created_at <= ? AND (bot_id IS ? OR ? IS NULL) ORDER BY created_at DESC LIMIT 1",
            )
              .bind(row.symbol, row.closed_at || row.created_at, row.bot_id ?? null, row.bot_id ?? null)
              .first<any>();
        const timeframe = chartTimeframe();
        const candles = await chartCandles(String(row.symbol), timeframe, chartLimit());
        return json({
          kind: "trade",
          symbol: row.symbol,
          timeframe,
          exchange: String(row.exchange || "bybit"),
          candles,
          markers: {
            entry: {
              price: entry ? Number(entry.price) || null : null,
              time: isoSeconds(entry?.created_at ?? row.created_at),
            },
            exit: { price: Number(row.price) || null, time: isoSeconds(row.closed_at ?? row.created_at) },
            stop_loss: row.stop_loss ?? null,
            take_profit: row.take_profit ?? null,
          },
          trade: {
            id: row.id,
            amount: Number(row.amount || 0),
            buy_price: entry ? Number(entry.price) || null : null,
            sell_price: Number(row.price || 0),
            pnl: row.pnl ?? null,
            net_pnl: row.net_pnl ?? null,
            mode: row.mode ?? null,
            opened_at: entry?.created_at ?? null,
            closed_at: row.closed_at ?? row.created_at ?? null,
            reason: row.reason ?? null,
          },
        });
      }

      // --- Stored AI review of one closed trade ---
      // The trade card asks for this on mount so a saved review shows without a
      // model call. `null` is a normal answer when the trade was never reviewed.
      const tradeReview = path.match(/^\/api\/v1\/trades\/(\d+)\/review$/);
      if (tradeReview && method === "GET") {
        const tradeId = Number(tradeReview[1]);
        const review = await getTradeReview(env, tradeId);
        return json({ trade_id: tradeId, review });
      }

      // --- Settings ---
      if (path === "/api/v1/settings" && method === "GET") {
        const { results } = await env.DB.prepare("SELECT key, value FROM settings").all<any>();
        const settings: Record<string, string> = {};
        for (const row of results) settings[row.key] = row.value;
        return json(settings);
      }

      if (path === "/api/v1/settings" && (method === "POST" || method === "PUT")) {
        if (!request) {
          return error("Invalid request: Request object is missing", 400);
        }
        const body = (await request.json()) as Record<string, string>;
        for (const [key, value] of Object.entries(body)) {
          await setSetting(env.DB, key, value);
        }
        return json({ success: true });
      }

      // --- Telegram management + notification toggles ---
      if (path === "/api/v1/telegram/status" && method === "GET") {
        const chatId = await adminChatId(env);
        if (!env.TELEGRAM_BOT_TOKEN) {
          return json({
            bot: null,
            webhook: null,
            admin_chat_id: chatId || null,
            error: "TELEGRAM_BOT_TOKEN не задан в окружении воркера",
          });
        }
        let bot: any = null;
        let webhook: any = null;
        let failure: string | undefined;
        try {
          const me = await tgApi(env, "getMe");
          if (me?.ok) bot = me.result ?? null;
          else failure = me?.description || "Telegram не вернул данные бота";
        } catch (cause) {
          failure = cause instanceof Error ? cause.message : "Не удалось связаться с Telegram";
        }
        try {
          const info = await tgApi(env, "getWebhookInfo");
          if (info?.ok) webhook = info.result ?? null;
        } catch {
          // The bot identity is the useful part; the webhook block can be empty.
        }
        return json({
          bot,
          webhook,
          admin_chat_id: chatId || null,
          ...(failure ? { error: failure } : {}),
        });
      }

      if (path === "/api/v1/notify" && method === "GET") {
        const state = await notifySettings(env);
        return json({
          kinds: NOTIFY_KINDS.map((kind) => ({
            kind,
            enabled: state[kind],
            ...NOTIFY_LABELS[kind],
          })),
        });
      }

      if (path === "/api/v1/notify" && method === "PUT") {
        const body = (await request.json().catch(() => ({}))) as { kind?: string; enabled?: boolean };
        const kind = String(body.kind || "") as NotifyKind;
        if (!NOTIFY_KINDS.includes(kind)) return error("Неизвестный тип уведомления", 400);
        const enabled = Boolean(body.enabled);
        await setNotifySetting(env, kind, enabled);
        return json({ ok: true, kind, enabled });
      }

      if (path === "/api/v1/telegram/test" && method === "POST") {
        const chatId = await adminChatId(env);
        if (!chatId) {
          return json({
            ok: false,
            chat_id: "",
            error: "Чат не привязан: откройте бота в Telegram и нажмите /start",
          });
        }
        try {
          await tgSendStrict(
            env,
            chatId,
            "✅ <b>Spot Trader AI</b>\nТестовое сообщение доставлено — уведомления работают.",
          );
          return json({ ok: true, chat_id: chatId });
        } catch (cause) {
          return json({
            ok: false,
            chat_id: chatId,
            error: cause instanceof Error ? cause.message : "Telegram не доставил сообщение",
          });
        }
      }

      if (path === "/api/v1/telegram/register-webhook" && method === "POST") {
        const origin = new URL(request.url).origin;
        const webhookUrl = `${origin}/api/v1/telegram/webhook`;
        try {
          const payload: Record<string, unknown> = {
            url: webhookUrl,
            allowed_updates: ["message", "callback_query"],
          };
          if (env.TELEGRAM_WEBHOOK_SECRET) payload.secret_token = env.TELEGRAM_WEBHOOK_SECRET;
          const result = await tgApi(env, "setWebhook", payload);
          await logEvent(
            env,
            result?.ok ? "info" : "error",
            `Telegram webhook: ${webhookUrl} — ${result?.description || (result?.ok ? "ok" : "ошибка")}`,
          );
          return json({
            ok: Boolean(result?.ok),
            description: result?.description ?? null,
            url: webhookUrl,
          });
        } catch (cause) {
          return error(cause instanceof Error ? cause.message : "Не удалось зарегистрировать webhook", 502);
        }
      }

      // --- AI chat ---
      if (path === "/api/v1/ai/chat" && method === "POST") {
        if (!request) {
          return error("Invalid request: Request object is missing", 400);
        }
        const body = (await request.json()) as { message?: string; history?: Array<{ role: string; content: string }> };
        if (!body.message) return error("Message required");
        
        const answer = await aiChat(env, body.message, body.history || []);
        return json({ answer });
      }

      // --- Market analysis ---
      if (path === "/api/v1/ai/analyze" && method === "POST") {
        if (!request) {
          return error("Invalid request: Request object is missing", 400);
        }
        const body = (await request.json()) as { symbol?: string; timeframe?: string; exchange?: string };
        const symbol = body.symbol || "BTC/USDT";
        const timeframe = body.timeframe || "1h";
        const exchange = body.exchange || "bybit";
        
        const candles = await fetchCandleHistory(exchange, symbol, timeframe, 300);
        const analysis = await aiMarketAnalysis(env, symbol, timeframe, {
          candles: candles.length,
          last_close: candles[candles.length - 1]?.close ?? null,
          market: buildMarketContext(candles, {}, true),
        });
        return json({ analysis, symbol, timeframe, exchange });
      }

      // --- AI review of one closed trade ---
      // The TradeReviewPanel POSTs here. review.ts was already written but was
      // never routed, so the button always got a 404 from the fallback below.
      if (path === "/api/v1/ai/analyze-trade" && method === "POST") {
        const body = (await request.json().catch(() => ({}))) as {
          trade_id?: number | string;
          force?: boolean;
        };
        const tradeId = Number(body.trade_id);
        if (!Number.isFinite(tradeId) || tradeId <= 0) {
          return error("Не указан trade_id", 400);
        }
        try {
          const result = await analyzeTrade(env, tradeId, { force: Boolean(body.force) });
          return json(result);
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause);
          // A buy row (or a missing id) is not a reviewable closed trade.
          if (/не найдена/i.test(message)) return error(message, 404);
          return error(message, 502);
        }
      }

      // --- Daily Telegram monitoring report (preview / manual send) ---
      if (path === "/api/v1/monitor/daily" && method === "GET") {
        const result = await buildDailyReport(env);
        return json(result);
      }
      if (path === "/api/v1/monitor/daily/send" && method === "POST") {
        const result = await sendDailyReport(env, { markSent: false });
        return json(result);
      }

      return error("Not found", 404);
    } catch (err) {
      console.error("Error:", err);
      return error(err instanceof Error ? err.message : String(err), 500);
    }
  },

  /**
   * Cron trigger (`*\/1 * * * *` in wrangler.toml). Without this handler the
   * trigger fired every minute and threw "Handler does not export a
   * scheduled() function", so the engine ran only when someone pressed
   * "Проверить сейчас" in the UI — no autonomous signals, no trades.
   */
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (!env?.DB) return;
    if (event?.cron === LEARNING_CRON) {
      ctx.waitUntil(learningTick(env));
      return;
    }
    if (event?.cron === DAILY_REPORT_CRON) {
      ctx.waitUntil(dailyReportTick(env));
      return;
    }
    ctx.waitUntil(scheduledTick(env));
  },
};

/** Cron for the autonomous learning loop; kept out of the minute trading cycle. */
const LEARNING_CRON = "*/15 * * * *";
/** Daily Telegram monitoring report: 18:00 UTC = 21:00 MSK. */
const DAILY_REPORT_CRON = "0 18 * * *";

/** Sends the daily monitoring report once per UTC day. */
async function dailyReportTick(env: Env): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  const last = await getSetting(env.DB, "daily_report_day", "").catch(() => "");
  if (last === day) return;
  const outcome = await sendDailyReport(env, { markSent: true });
  if (outcome.sent) await setSetting(env.DB, "daily_report_day", day).catch(() => undefined);
}

type LearningSummary = Awaited<ReturnType<typeof runAutoImprovements>>;

/** Sends Telegram cards for what the learning tick did. */
async function notifyLearningSummary(env: Env, summary: LearningSummary): Promise<void> {
  const appliedIds = new Set(summary.applied.map((item) => item.improvement.id));
  for (const item of summary.applied) {
    await sendLearningTrialStarted(env, item.improvement);
  }
  for (const improvement of summary.created) {
    if (!appliedIds.has(improvement.id)) await sendImprovementProposal(env, improvement);
  }
  for (const item of summary.progress || []) {
    await sendLearningProgress(env, item);
  }
  for (const item of summary.evaluated || []) {
    await sendLearningTrialResult(env, item);
  }
}

/**
 * Separate cron tick (`*\/15 * * * *`): judging running trials + the AI
 * review + the A/B backtest gate + Telegram. It runs in its own invocation,
 * so it gets a fresh 50-request budget and never competes with stops/exits of
 * the minute trading cycle.
 */
async function learningTick(env: Env): Promise<void> {
  if (!env?.DB) return;
  resetSubrequestBudget();
  const now = Date.now();
  if (!(await acquireLock(env, "learning_lock", now, 10 * 60_000))) return;
  try {
    // Retry previously deferred GLM checks when the budget is available again.
    let retryBotIds: number[] = [];
    try {
      const pending = await env.DB.prepare(
        "SELECT DISTINCT bot_id FROM strategy_improvements WHERE status = 'pending_glm' AND bot_id IS NOT NULL",
      ).all<{ bot_id: number }>();
      retryBotIds = (pending.results || []).map((r) => Number(r.bot_id));
      if (retryBotIds.length) {
        const budget = await glmBudgetState(env).catch(() => null);
        if (budget && !budget.blocked && budget.improvements_remaining > 0) {
          await env.DB.prepare("UPDATE strategy_improvements SET status = 'retry' WHERE status = 'pending_glm'").run();
        } else {
          retryBotIds = [];
        }
      }
    } catch {
      retryBotIds = [];
    }
    const summary = await runAutoImprovements(env, retryBotIds.length ? { botIds: retryBotIds } : {});
    await notifyLearningSummary(env, summary);
    try {
      const review = await runGlmSignalReview(env);
      await sendGlmReviewReport(env, review);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      await logEvent(env, "warning", `GLM-разбор спорных сигналов не выполнен: ${message}`.slice(0, 500), null);
    }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    await logEvent(env, "warning", `Цикл обучения не выполнен: ${message}`.slice(0, 500), null);
  } finally {
    await setSetting(env.DB, "learning_lock", "0").catch(() => undefined);
  }
}

/**
 * Cron trigger (`*\/1 * * * *` in wrangler.toml) — the only thing that makes
 * the bot autonomous. Without it the engine ran only when someone pressed
 * "Проверить сейчас" in the UI, so no signals and no trades appeared.
 *
 * One invocation does both jobs, in this order:
 *   • the market cycle runs on EVERY tick, so open positions' stops/targets
 *     are never skipped — including 00:05 UTC when the daily coin review is
 *     due;
 *   • after the cycle, the daily auto-select review runs on the remaining
 *     subrequest budget (cold daily candles are cached as they are fetched,
 *     so a review that runs out of budget resumes on the next minute without
 *     blocking the cycle again);
 *   • the automatic strategy review runs last, only when budget remains.
 * Entries themselves are gated inside the strategy to the 4h close (+15 min
 * grace), so a minute-step cron is correct: the 1h candle cache is good for
 * 4 minutes.
 *
 * A cycle that outlives a minute must not overlap the next tick (two cycles
 * on the same setup could buy twice), hence the lock row in settings. A killed
 * invocation leaves the lock behind, so it goes stale after 2 minutes.
 */
async function scheduledTick(env: Env): Promise<void> {
  if (!env?.DB) return;
  const now = Date.now();
  if (!(await acquireLock(env, CYCLE_LOCK_KEY, now, CYCLE_LOCK_STALE_MS))) return;
  try {
    const result = await runCycle(env);
    // Per-bot and per-symbol reasons are already in `bots.last_error` and the
    // event log; a copy per minute would only push real events out of the
    // 100-row `events` window.
    void result;
    if (await autoselectDue(env, now)) {
      const outcome = await runAutoSelectAll(env);
      // `pending` bots did not fit the budget; the day is marked done only
      // when every one of them got its review. Fetched daily candles stay in
      // candle_cache, so the next tick picks up where this one stopped.
      if (outcome.pending === 0) await setSetting(env.DB, "autoselect_day", utcDay(now));
      await logEvent(
        env,
        "info",
        `Автоподбор по расписанию: ботов ${outcome.bots}, изменено ${outcome.changed}, ` +
          `пропущено ${outcome.skipped}${outcome.pending ? `, ждут бюджета ${outcome.pending}` : ""}`,
        null,
      );
    }
    // Cached news: feed refresh + batched AI summary happen at most once per
    // 15/60 minutes, read from D1 by all bots without extra requests.
    if (subrequestBudgetLeft() >= 8) {
      try {
        await refreshNewsIfDue(env, now);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        await logEvent(env, "warning", `Новостной фон не обновлён: ${message}`.slice(0, 500), null);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await logEvent(env, "error", `Цикл по расписанию упал: ${message}`.slice(0, 2000), null);
    throw error;
  } finally {
    await setSetting(env.DB, "cycle_lock", "0").catch(() => undefined);
  }
}

const CYCLE_LOCK_KEY = "cycle_lock";
const CYCLE_LOCK_STALE_MS = 2 * 60_000;

/** One writer wins: the UPDATE only fires when the stored lock is stale. */
async function acquireLock(env: Env, key: string, now: number, staleMs: number): Promise<boolean> {
  const updated = await env.DB.prepare(
    `UPDATE settings SET value = ?, updated_at = CURRENT_TIMESTAMP
      WHERE key = ? AND CAST(value AS INTEGER) < ?`,
  )
    .bind(String(now), key, now - staleMs)
    .run();
  if (Number(updated.meta?.changes ?? 0) > 0) return true;
  const existing = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
    .bind(key)
    .first<{ value: string }>();
  if (existing) return false;
  await setSetting(env.DB, key, String(now));
  return true;
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Daily review window: after 00:05 UTC, once per UTC day. */
async function autoselectDue(env: Env, now: number): Promise<boolean> {
  const done = await getSetting(env.DB, "autoselect_day", "");
  if (done === utcDay(now)) return false;
  const at = new Date(now);
  return at.getUTCHours() > 0 || at.getUTCMinutes() >= 5;
}

interface ExecutionContext {
  waitUntil(promise: Promise<any>): void;
  passThroughOnException(): void;
}

interface Env {
  DB: D1Database;
  ENCRYPTION_KEY: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  AUTH_PASSWORD?: string;
}