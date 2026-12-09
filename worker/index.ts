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
  dataSourceState,
  resetSubrequestBudget,
  subrequestBudgetLeft,
  subrequestReport,
  subrequestsUsed,
} from "./exchanges";
import { evaluateEntry } from "./strategy";
import { aggregateCandles, ENTRY_TIMEFRAME, higherTrend, TREND_TIMEFRAME } from "./timeframes";
import type { Bot, BotConfig, BotRow, Candle, D1Database, Env, ExchangeAccount, ExecutionOutcome, Position } from "./types";
import { mergeConfig } from "./types";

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
      if (path === "/api/v1/auth" && method === "POST") {
        if (!request) {
          return error("Invalid request: Request object is missing", 400);
        }
        const body = (await request.json().catch(() => ({}))) as { password?: string };
        if (!body.password) return error("Password required");
        if (checkPassword(body.password)) {
          const token = createToken();
          await setSetting(env.DB, "auth_token", token);
          return json({ token });
        }
        return error("Invalid password", 401);
      }

      if (path === "/api/v1/auth/check" && method === "GET") {
        const token = request.headers.get("Authorization")?.replace("Bearer ", "") || "";
        if (isAuthorized(token)) {
          return json({ authorized: true });
        }
        return json({ authorized: false }, 401);
      }

      // --- Public API without auth ---
      if (path === "/api/v1/strategies" && method === "GET") {
        const { results } = await env.DB.prepare("SELECT * FROM strategies WHERE is_active = 1 ORDER BY id").all<any>();
        return json(results.map((s) => ({ ...s, params: mergeConfig(s.params) })));
      }

      // --- All other paths require authentication ---
      const token = request.headers.get("Authorization")?.replace("Bearer ", "") || "";
      if (!isAuthorized(token)) {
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
        return json(results);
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
          (name, exchange_account_id, strategy_id, symbols, mode, auto_select, auto_select_count, is_active, created_at, updated_at) 
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) 
          RETURNING *`
        )
          .bind(
            String(body.name),
            body.exchange_account_id,
            body.strategy_id,
            JSON.stringify(body.symbols || []),
            body.mode || "ai",
            body.auto_select ? 1 : 0,
            body.auto_select_count || 0,
            body.is_active !== false ? 1 : 0,
          )
          .first<any>();
        
        await logEvent(env, "info", `Bot «${created.name}» создан`, created.id);
        return json({ ...created, symbols: created.symbols ? JSON.parse(created.symbols) : [] }, 201);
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
                mode = ?, auto_select = ?, auto_select_count = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP 
            WHERE id = ?`
          )
            .bind(
              body.name ?? current.name,
              body.exchange_account_id ?? current.exchange_account_id,
              body.strategy_id ?? current.strategy_id,
              JSON.stringify(body.symbols ?? current.symbols ? JSON.parse(current.symbols) : []),
              body.mode ?? current.mode,
              body.auto_select !== undefined ? (body.auto_select ? 1 : 0) : current.auto_select,
              body.auto_select_count ?? current.auto_select_count,
              body.is_active !== undefined ? (body.is_active ? 1 : 0) : current.is_active,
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
          return json({ ...result, symbols: result.symbols ? JSON.parse(result.symbols) : [] });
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
          `SELECT s.*, b.name as bot_name, p.symbol as position_symbol 
           FROM signals s 
           LEFT JOIN bots b ON s.bot_id = b.id 
           LEFT JOIN positions p ON s.position_id = p.id 
           ORDER BY s.id DESC`
        ).all<any>();
        return json(results);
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
        
        const context = await marketContext(env, [symbol]);
        const analysis = await aiMarketAnalysis(env, symbol, timeframe, exchange, context);
        return json({ analysis, symbol, timeframe, exchange });
      }

      return error("Not found", 404);
    } catch (err) {
      console.error("Error:", err);
      return error(err instanceof Error ? err.message : String(err), 500);
    }
  },
};

// Helper functions (simplified for this example)
async function latestBotAnalysis(env: Env, botId: number) {
  // Implementation would go here
  return { analysis: "Bot analysis would go here" };
}

async function botStats(env: Env, botId: number) {
  // Implementation would go here
  return { stats: {}, losers: [] };
}

async function listLessons(env: Env, owner: any) {
  // Implementation would go here
  return [];
}

async function listSuggestions(env: Env, owner: any, limit: number) {
  // Implementation would go here
  return [];
}

async function activeLessonTexts(env: Env, owner: any) {
  // Implementation would go here
  return [];
}

interface LessonOwner {
  strategyId: number | null;
  botId: number;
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