import { aiChat, aiConfirmSignal, aiMarketAnalysis, buildMarketContext } from "./ai";
import { backtestSymbol, barsForDays, summarizeBacktest, type BacktestReport } from "./backtest";
import { checkPassword, createToken, isAuthorized } from "./auth";
import { decryptSecret, encryptSecret, maskSecret } from "./crypto";
import { getSetting, getTradingMode, logEvent, setSetting } from "./db";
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
  resetSubrequestBudget,
  subrequestBudgetLeft,
  subrequestReport,
  subrequestsUsed,
  toCanonicalSymbol,
} from "./exchanges";
import { evaluateEntry } from "./strategy";
import { aggregateCandles, ENTRY_TIMEFRAME, higherTrend, TREND_TIMEFRAME } from "./timeframes";
import type { Bot, BotConfig, BotRow, Candle, D1Database, Env, ExchangeAccount, ExecutionOutcome, Position } from "./types";
import { mergeConfig } from "./types";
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
  recordVersion,
  ensureBaselineVersion,
  listVersions,
  getVersionParams,
  diffConfigs,
  type LessonOwner,
} from "./lessons";
import { analyzeTrade, getTradeReview } from "./review";
import { autoSelectCoins, runAutoSelectAll, runAutoSelectForBot } from "./autoselect";
import { closePositionManually, executeManualTrade } from "./manual";
import { notifySettings, setNotifySetting, type NotifyKind } from "./notify";
import { isTradableBase } from "./universe";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const MIN_LOSING_TRADES = 20;

function error(message: string, status = 400): Response {
  return new Response(JSON.stringify({ success: false, error: message }), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}

function json(data: any, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });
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

    // Serve frontend for non-API requests
    if (!path.startsWith("/api/")) {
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
        const bots = await env.DB.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN status='running' THEN 1 ELSE 0 END) AS running FROM bots").first<any>();
        const positions = await env.DB.prepare("SELECT COUNT(*) AS total FROM positions").first<any>();
        const trades = await env.DB.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN pnl>0 THEN 1 ELSE 0 END) AS wins, SUM(CASE WHEN pnl IS NOT NULL THEN pnl ELSE 0 END) AS pnl FROM trades WHERE status!='open' AND pnl IS NOT NULL").first<any>();
        const recentTrades = await env.DB.prepare("SELECT * FROM trades ORDER BY created_at DESC LIMIT 10").all<any>();
        const openPositions = await env.DB.prepare("SELECT * FROM positions WHERE status='open' ORDER BY id").all<any>();
        const topCoins = await env.DB.prepare("SELECT symbol, SUM(pnl) AS net_pnl, COUNT(*) AS trades FROM trades GROUP BY symbol ORDER BY net_pnl DESC LIMIT 7").all<any>();
        const signalCount = await env.DB.prepare("SELECT COUNT(*) AS total FROM signals").first<{ total: number }>();
        const recentSignals = await env.DB.prepare(
          "SELECT * FROM signals ORDER BY created_at DESC, id DESC LIMIT 10",
        ).all<any>();
        const coins = (topCoins.results || []) as any[];
        const profitable = coins.filter(c => Number(c.net_pnl) > 0);
        const losing = coins.filter(c => Number(c.net_pnl) < 0);
        const profitableTotal = profitable.reduce((sum,c) => sum + Number(c.net_pnl||0), 0);
        const losingTotal = losing.reduce((sum,c) => sum + Number(c.net_pnl||0), 0);
        return json({ trading_enabled: mode !== "disabled", dry_run: mode === "dry_run", bots: { total: Number(bots?.total || 0), running: Number(bots?.running || 0) }, positions: Number(positions?.total || 0), trades: { total: Number(trades?.total || 0), wins: Number(trades?.wins || 0), pnl: Number(trades?.pnl || 0) }, signals: Number(signalCount?.total || 0), recent_trades: recentTrades.results || [], recent_signals: recentSignals.results || [], open_positions: openPositions.results || [], top_profitable: profitable, top_losing: losing, profitable_total: profitableTotal, losing_total: losingTotal, trades_total: Number(trades?.total || 0), trades_wins: Number(trades?.wins || 0) });
      }
      if (path === "/api/v1/stats/coins" && method === "GET") {
        const rows = await env.DB.prepare("SELECT symbol, SUM(pnl) AS net_pnl, COUNT(*) AS trades, SUM(CASE WHEN pnl>0 THEN 1 ELSE 0 END) AS wins, SUM(CASE WHEN pnl<0 THEN 1 ELSE 0 END) AS losses FROM trades GROUP BY symbol ORDER BY net_pnl DESC LIMIT 50").all<any>();
        const coins = (rows.results || []).map((c:any) => { const trades=Number(c.trades||0), wins=Number(c.wins||0); return {symbol:c.symbol,trades,wins,losses:Number(c.losses||0),win_rate:trades?(wins/trades)*100:0,gross_pnl:Number(c.net_pnl||0),fees:0,net_pnl:Number(c.net_pnl||0),volume:0,avg_pnl_pct:null,best:0,worst:0,last_trade_at:null}; });
        const topProfitable = coins.filter(c => c.net_pnl > 0);
        const topLosing = coins.filter(c => c.net_pnl < 0);
        const profitableTotal = topProfitable.reduce((s,c)=>s+c.net_pnl,0);
        const losingTotal = topLosing.reduce((s,c)=>s+c.net_pnl,0);
        return json({ since_reset:true, reset_trade_id:0, coins_total:coins.length, profitable_total:profitableTotal, losing_total:losingTotal, net_pnl:profitableTotal+losingTotal, coins, top_profitable:topProfitable, top_losing:topLosing });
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
          db: "connected"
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

      // --- Public API without auth ---
      if (path === "/api/v1/strategies" && method === "GET") {
        const { results } = await env.DB.prepare("SELECT * FROM strategies WHERE is_active = 1 ORDER BY id").all<any>();
        return json(results.map((s) => ({ ...s, params: mergeConfig(s.params) })));
      }

      // --- All other paths require authentication ---
      if (!isAuthorized(request, env)) {
        return error("Unauthorized", 401);
      }

      // --- Exchanges ---
      if (path === "/api/v1/exchanges" && method === "GET") {
        const { results } = await env.DB.prepare("SELECT * FROM exchanges ORDER BY id").all<any>();
        return json(results);
      }

      if (path.match(/^\/api\/v1\/exchanges\/(\d+)$/)) {
        const id = Number(path.match(/^\/api\/v1\/exchanges\/(\d+)$/)?.[1]);
        const account = await env.DB.prepare("SELECT * FROM exchanges WHERE id = ?")
          .bind(id)
          .first<any>();
        if (!account) return error("Exchange account not found", 404);
        
        // Decrypt sensitive data
        if (account.api_key) {
          account.api_key = maskSecret(await decryptSecret(account.api_key, env.ENCRYPTION_KEY));
        }
        if (account.api_secret) {
          account.api_secret = maskSecret(await decryptSecret(account.api_secret, env.ENCRYPTION_KEY));
        }
        if (account.passphrase) {
          account.passphrase = maskSecret(await decryptSecret(account.passphrase, env.ENCRYPTION_KEY));
        }
        
        return json(account);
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
          testnet?: boolean;
          is_active?: boolean;
        };
        if (!body.name || !body.exchange || !body.api_key || !body.api_secret) {
          return error("Missing required fields");
        }
        
        // Encrypt sensitive data
        const keyEnc = await encryptSecret(String(body.api_key), env.ENCRYPTION_KEY);
        const secretEnc = await encryptSecret(String(body.api_secret), env.ENCRYPTION_KEY);
        const passphraseEnc = body.passphrase ? await encryptSecret(String(body.passphrase), env.ENCRYPTION_KEY) : null;
        
        const hint = maskSecret(await decryptSecret(keyEnc, env.ENCRYPTION_KEY));
        
        const created = await env.DB.prepare(
          `INSERT INTO exchanges 
          (name, exchange, api_key, api_secret, passphrase, testnet, is_active, created_at, updated_at) 
          VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) 
          RETURNING *`
        )
          .bind(
            String(body.name),
            String(body.exchange),
            keyEnc,
            secretEnc,
            passphraseEnc,
            body.testnet ? 1 : 0,
            body.is_active !== false ? 1 : 0,
          )
          .first<any>();
        
        return json({ ...created, api_key: hint, api_secret: "***", passphrase: "***" }, 201);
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
            testnet?: boolean;
            is_active?: boolean;
          };
          
          // Get current account to preserve existing encrypted data if not provided
          const current = await env.DB.prepare("SELECT * FROM exchanges WHERE id = ?")
            .bind(id)
            .first<any>();
          
          if (!current) return error("Exchange account not found", 404);
          
          // Encrypt new sensitive data if provided
          const keyEnc = body.api_key ? await encryptSecret(String(body.api_key), env.ENCRYPTION_KEY) : current.api_key;
          const secretEnc = body.api_secret ? await encryptSecret(String(body.api_secret), env.ENCRYPTION_KEY) : current.api_secret;
          const passphraseEnc = body.passphrase ? await encryptSecret(String(body.passphrase), env.ENCRYPTION_KEY) : current.passphrase;
          
          const updated = await env.DB.prepare(
            `UPDATE exchanges 
            SET name = ?, exchange = ?, api_key = ?, api_secret = ?, passphrase = ?, 
                testnet = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP 
            WHERE id = ?`
          )
            .bind(
              body.name ?? current.name,
              body.exchange ?? current.exchange,
              keyEnc,
              secretEnc,
              passphraseEnc,
              body.testnet !== undefined ? (body.testnet ? 1 : 0) : current.testnet,
              body.is_active !== undefined ? (body.is_active ? 1 : 0) : current.is_active,
              id,
            )
            .run();
          
          if (!updated.success) return error("Failed to update exchange account");
          
          // Return updated account with masked sensitive data
          const result = await env.DB.prepare("SELECT * FROM exchanges WHERE id = ?")
            .bind(id)
            .first<any>();
            
          if (result.api_key) {
            result.api_key = maskSecret(await decryptSecret(result.api_key, env.ENCRYPTION_KEY));
          }
          if (result.api_secret) {
            result.api_secret = maskSecret(await decryptSecret(result.api_secret, env.ENCRYPTION_KEY));
          }
          if (result.passphrase) {
            result.passphrase = maskSecret(await decryptSecret(result.passphrase, env.ENCRYPTION_KEY));
          }
          
          return json(result);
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
        const { results } = await env.DB.prepare(
          `SELECT b.*, e.name as exchange_name, e.exchange as exchange_id, 
           s.name as strategy_name, s.description as strategy_description 
           FROM bots b 
           LEFT JOIN exchanges e ON e.id = b.exchange_account_id 
           LEFT JOIN strategies s ON s.id = b.strategy_id 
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
          is_active?: boolean;
        };
        
        if (!body.name) return error("Bot name required");
        if (!body.exchange_account_id) return error("Exchange account required");
        
        // Check if exchange account exists and is active
        const exchange = await env.DB.prepare("SELECT * FROM exchanges WHERE id = ?")
          .bind(body.exchange_account_id)
          .first<any>();
        if (!exchange) return error("Exchange account not found", 404);
        if (exchange.is_active !== 1) return error("Exchange account is not active");
        
        // Check if strategy exists and is active
        if (body.strategy_id) {
          const strategy = await env.DB.prepare("SELECT * FROM strategies WHERE id = ?")
            .bind(body.strategy_id)
            .first<any>();
          if (!strategy) return error("Strategy not found", 404);
          if (strategy.is_active !== 1) return error("Strategy is not active");
        }
        
        const created = await env.DB.prepare(
          `INSERT INTO bots 
          (name, exchange_account_id, strategy_id, symbols, mode, auto_select, auto_select_count, status, created_at, updated_at) 
          VALUES (?, ?, ?, ?, ?, ?, ?, 'stopped', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) 
          RETURNING *`
        )
          .bind(
            String(body.name),
            body.exchange_account_id,
            body.strategy_id,
            JSON.stringify((body.symbols || []).filter((symbol) => isTradableBase(String(symbol).split("/")[0]))),
            body.mode || "ai",
            body.auto_select ? 1 : 0,
            body.auto_select_count || 0,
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
          if (body.strategy_id !== undefined) {
            const strategy = await env.DB.prepare("SELECT * FROM strategies WHERE id = ?")
              .bind(body.strategy_id)
              .first<any>();
            if (!strategy) return error("Strategy not found", 404);
            if (strategy.is_active !== 1) return error("Strategy is not active");
          }
          
          const updated = await env.DB.prepare(
            `UPDATE bots 
            SET name = ?, exchange_account_id = ?, strategy_id = ?, symbols = ?, 
                mode = ?, auto_select = ?, auto_select_count = ?, updated_at = CURRENT_TIMESTAMP 
            WHERE id = ?`
          )
            .bind(
              body.name ?? current.name,
              body.exchange_account_id ?? current.exchange_account_id,
              body.strategy_id ?? current.strategy_id,
              JSON.stringify((body.symbols !== undefined ? parseSymbols(body.symbols) : parseSymbols(current.symbols)).filter((symbol) => isTradableBase(symbol.split("/")[0]))),
              body.mode ?? current.mode,
              body.auto_select !== undefined ? (body.auto_select ? 1 : 0) : current.auto_select,
              body.auto_select_count ?? current.auto_select_count,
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
          const deleted = await env.DB.prepare("DELETE FROM bots WHERE id = ?")
            .bind(id)
            .run();
          if (!deleted.success) return error("Failed to delete bot");
          await logEvent(env, "info", `Bot удален`, id);
          return json({ success: true });
        }
      }

      // --- Bot actions ---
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
          min_losing_trades: MIN_LOSING_TRADES,
          can_analyze: stats.losers.length >= MIN_LOSING_TRADES,
          lessons,
          suggestions,
          active_lessons: await activeLessonTexts(env, owner),
        });
      }

      // --- Bot lessons ---
      if (path.match(/^\/api\/v1\/bots\/(\d+)\/lessons$/)) {
        const botId = Number(path.match(/^\/api\/v1\/bots\/(\d+)\/lessons$/)?.[1]);
        const bot = await env.DB.prepare("SELECT strategy_id FROM bots WHERE id = ?")
          .bind(botId)
          .first<{ strategy_id: number | null }>();
        const owner: LessonOwner = { strategyId: bot?.strategy_id ?? null, botId };
        const [lessons, suggestions] = await Promise.all([listLessons(env, owner), listSuggestions(env, owner, 5)]);
        return json({ lessons, suggestions, active_lessons: await activeLessonTexts(env, owner) });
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
        const where = clauses.join(" AND ");
        const safeLimit = Math.max(1, Math.min(100, limit));
        const safeOffset = Math.max(0, offset);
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
        ).all<any>();
        const items = (results || []).map((t: any) => ({
          id: t.id,
          symbol: String(t.symbol || ""),
          amount: Number(t.amount || 0),
          sell_price: Number(t.price || 0),
          sell_proceeds: Number(t.cost || t.price * t.amount || 0),
          sell_fee: Number(t.fee || 0),
          pnl: Number(t.pnl || 0),
          net_pnl: Number(t.net_pnl ?? t.pnl ?? 0),
          net: Number(t.net_pnl ?? t.pnl ?? 0),
          gross_pnl: Number(t.pnl || 0),
          total_fees: Number(t.fee || 0),
          pnl_pct: null,
          duration_sec: null,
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
        }));
        const totals = await env.DB.prepare(
          `SELECT COUNT(*) AS total, SUM(pnl) AS pnl, SUM(CASE WHEN pnl>0 THEN 1 ELSE 0 END) AS wins, SUM(CASE WHEN pnl<0 THEN 1 ELSE 0 END) AS losses FROM trades WHERE status!='open' AND pnl IS NOT NULL`,
        ).first<any>();
        const gross = Number(totals?.pnl || 0);
        return json({ items, total: Number(totals?.total || 0), totals: { gross, fees: 0, net: gross, wins: Number(totals?.wins || 0), losses: Number(totals?.losses || 0) }, limit, offset });
      }

      // --- Full statistics reset ---
      if (path === "/api/v1/stats/reset" && method === "POST") {
        const body = await request.json().catch(() => ({})) as { confirm?: string };
        if (body.confirm !== "СБРОС") return error("Требуется подтверждение СБРОС", 400);
        const open = await env.DB.prepare("SELECT COUNT(*) AS total FROM positions WHERE status='open'").first<{ total: number }>();
        if ((open?.total ?? 0) > 0) return error("Нельзя сбросить статистику при открытых позициях", 409);
        const before: Record<string, number> = {};
        for (const table of ["trades", "positions", "signals", "events", "trade_reviews", "strategy_lessons", "strategy_suggestions", "strategy_versions", "bot_analyses"]) {
          const row = await env.DB.prepare(`SELECT COUNT(*) AS total FROM ${table}`).first<{ total: number }>().catch(() => ({ total: 0 }));
          before[table] = Number(row?.total || 0);
        }
        for (const table of ["trade_reviews", "strategy_lessons", "strategy_suggestions", "strategy_versions", "bot_analyses", "signals", "events", "positions", "trades"]) {
          await env.DB.prepare(`DELETE FROM ${table}`).run().catch(() => undefined);
        }
        const removed: Record<string, number> = {};
        for (const table of ["trades", "positions", "signals", "events", "trade_reviews", "strategy_lessons", "strategy_suggestions", "strategy_versions", "bot_analyses"]) {
          removed[table] = before[table] || 0;
        }
        await setSetting(env.DB, "reset_trade_id", "0");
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
      if (path === "/api/v1/backtest/load" && method === "POST") {
        const body = await request.json().catch(() => ({})) as { symbol?:string; days?:number };
        const symbol = body.symbol || "BTC/USDT";
        const days = body.days || 30;
        const candles = await fetchCandleHistory("bybit", symbol, "1h", Math.min(Math.max(days*24+120,150),2280));
        return json({ symbol, days, complete: candles.length >= 150, cached:false, bars:candles.length, added:candles.length, progress:candles.length>=150?100:Math.floor(candles.length/2.28), candles:[], btcCandles:[] });
      }
      if (path === "/api/v1/backtest/run" && method === "POST") {
        const body = await request.json().catch(() => ({})) as { symbols?:string[]; symbol?:string; days?:number; balance?:number; use4h?:boolean; strategy_id?:number; config_override?:any };
        const symbols = body.symbols?.length ? body.symbols : [body.symbol || "BTC/USDT"];
        const days = body.days || 30;
        const balance = body.balance || 1000;
        const reports: BacktestReport[] = [];
        let rawConfig: any = body.config_override || {};
        if (body.strategy_id && !body.config_override) {
          const strategy = await env.DB.prepare("SELECT params FROM strategies WHERE id = ?")
            .bind(body.strategy_id)
            .first<{ params: string }>();
          rawConfig = strategy?.params ? strategy.params : {};
        }
        for (const symbol of symbols) {
          const candles = await fetchCandleHistory("bybit", symbol, "1h", Math.min(Math.max(days*24+120,150),2280));
          if (candles.length < 150) continue;
          const btcCandles = symbol === "BTC/USDT" ? candles : await fetchCandleHistory("bybit", "BTC/USDT", "1h", candles.length);
          const report = backtestSymbol(symbol, candles, rawConfig, { startBalance:balance, use4h:body.use4h!==false, btcCandles });
          reports.push(report);
        }
        const summary = summarizeBacktest(reports, balance);
        const trades = reports.flatMap(r=>r.trades).sort((a,b)=>a.entry_ts-b.entry_ts);
        const perSymbol = reports.map(r=>({ symbol:r.symbol,bars:r.bars,from:r.from,to:r.to,stats:r.stats }));
        return json({ label:"Backtest", balance, days, use4h:body.use4h!==false, fee_pct:0.1, symbols:reports.map(r=>r.symbol), missing:symbols.filter(s=>!reports.some(r=>r.symbol===s)), short:[], stats:{...summary.stats, symbols:reports.length, days}, equity_curve:summary.equity_curve, per_symbol:perSymbol, trades });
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

      // --- Trading signals ---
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

      if (path === "/api/v1/settings" && method === "POST") {
        if (!request) {
          return error("Invalid request: Request object is missing", 400);
        }
        const body = (await request.json()) as Record<string, string>;
        for (const [key, value] of Object.entries(body)) {
          await setSetting(env.DB, key, value);
        }
        return json({ success: true });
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
    ctx.waitUntil(scheduledTick(env));
  },
};

/**
 * Cron trigger (`*\/1 * * * *` in wrangler.toml) — the only thing that makes
 * the bot autonomous. Without it the engine ran only when someone pressed
 * "Проверить сейчас" in the UI, so no signals and no trades appeared.
 *
 * One invocation does one job:
 *   • the first tick of a new day after 00:05 UTC reviews every auto_select
 *     bot's coin list (`runAutoSelectAll`) and does NOT run the market cycle —
 *     a cold daily review costs ~40 requests, so mixing it with the cycle
 *     would blow the 50-subrequest budget and leave the bots half-blind;
 *   • every other tick runs the engine. Entries themselves are gated inside
 *     the strategy to the 4h close (+15 min grace), so a minute-step cron is
 *     correct: the 1h candle cache is good for 4 minutes.
 *
 * A cycle that outlives a minute must not overlap the next tick (two cycles
 * on the same setup could buy twice), hence the lock row in settings. A killed
 * invocation leaves the lock behind, so it goes stale after 2 minutes.
 */
async function scheduledTick(env: Env): Promise<void> {
  if (!env?.DB) return;
  const now = Date.now();
  if (!(await acquireCycleLock(env, now))) return;
  try {
    if (await autoselectDue(env, now)) {
      const outcome = await runAutoSelectAll(env);
      // `pending` bots did not fit the budget; the day is marked done only
      // when every one of them got its review.
      if (outcome.pending === 0) await setSetting(env.DB, "autoselect_day", utcDay(now));
      await logEvent(
        env,
        "info",
        `Автоподбор по расписанию: ботов ${outcome.bots}, изменено ${outcome.changed}, ` +
          `пропущено ${outcome.skipped}${outcome.pending ? `, ждут бюджета ${outcome.pending}` : ""}`,
        null,
      );
      return;
    }
    const result = await runCycle(env);
    // Per-bot and per-symbol reasons are already in `bots.last_error` and the
    // event log; a copy per minute would only push real events out of the
    // 100-row `events` window.
    void result;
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
async function acquireCycleLock(env: Env, now: number): Promise<boolean> {
  const updated = await env.DB.prepare(
    `UPDATE settings SET value = ?, updated_at = CURRENT_TIMESTAMP
      WHERE key = ? AND CAST(value AS INTEGER) < ?`,
  )
    .bind(String(now), CYCLE_LOCK_KEY, now - CYCLE_LOCK_STALE_MS)
    .run();
  if (Number(updated.meta?.changes ?? 0) > 0) return true;
  const existing = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
    .bind(CYCLE_LOCK_KEY)
    .first<{ value: string }>();
  if (existing) return false;
  await setSetting(env.DB, CYCLE_LOCK_KEY, String(now));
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