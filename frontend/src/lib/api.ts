import type {
  AnalyzeResponse,
  BacktestLoadResult,
  BacktestResult,
  BacktestRunPayload,
  BacktestStats,
  OptimizeAttempt,
  OptimizePerSymbol,
  OptimizeProposal,
  OptimizeReport,
  OptimizeSession,
  Bot,
  BotSaveResult,
  ChartResponse,
  ClosePositionResult,
  ClosedTradesResponse,
  CoinStatsResponse,
  PerformanceReport,
  CreateBotPayload,
  CreateExchangePayload,
  UpdateBotPayload,
  EventRow,
  ExchangeAccount,
  HealthResponse,
  ManualTradePayload,
  ManualTradeResult,
  Overview,
  ParsedSignal,
  Position,
  MarketPulse,
  NewsResponse,
  PulseWindow,
  SignalRow,
  Strategy,
  StrategyConfig,
  StrategyImprovement,
  StrategySwitch,
  TunableParam,
  SymbolTop,
  AutoSelectResult,
  TelegramStatus,
  NotifyKind,
  NotifySettings,
  Trade,
  TradeReview,
  TradeReviewResponse,
  TradingMode,
  TradingModeState,
  Ticker,
  BotAnalysisResult,
  BotAnalysisState,
  Lesson,
  LessonStatus,
  Suggestion,
  SuggestionChange,
  StrategyVersion,
} from "./types";
import { NotEnoughTradesError } from "./types";

interface ParseSignalResponse {
  raw: string;
  parsed: ParsedSignal;
}

const DEFAULT_BASE_URL = "https://spot-trader.geniy-2012.workers.dev/api/v1";
const TOKEN_KEY = "spot_trader_token";

export function getApiBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_API_URL?.trim();
  return (configured || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export function getToken(): string | null {
  if (typeof window === "undefined") return null;
  return window.localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null): void {
  if (typeof window === "undefined") return;
  if (token) window.localStorage.setItem(TOKEN_KEY, token);
  else window.localStorage.removeItem(TOKEN_KEY);
}

export function isLoggedIn(): boolean {
  return Boolean(getToken());
}

export class ApiError extends Error {
  readonly status?: number;
  /** Parsed error body, when the server sent one (e.g. `retry_after`). */
  readonly body?: Record<string, unknown>;

  constructor(message: string, status?: number, body?: Record<string, unknown>) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const url = `${getApiBaseUrl()}${path}`;

  const token = getToken();
  let response: Response;
  try {
    response = await fetch(url, {
      method: init?.method ?? "GET",
      body: init?.body,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      cache: "no-store",
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "Ошибка сети";
    throw new ApiError(`Не удаётся связаться с API (${message})`);
  }

  if (response.status === 401 && !path.startsWith("/auth/")) {
    setToken(null);
    if (typeof window !== "undefined" && window.location.pathname !== "/login") {
      window.location.href = "/login";
    }
  }

  if (!response.ok) {
    let detail = response.statusText || `Ошибка запроса ${response.status}`;
    let body: Record<string, unknown> | undefined;
    try {
      const parsed = (await response.json()) as { detail?: unknown; message?: unknown; error?: unknown };
      if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
      if (typeof parsed.error === "string") detail = parsed.error;
      else if (typeof parsed.detail === "string") detail = parsed.detail;
      else if (typeof parsed.message === "string") detail = parsed.message;
      else if (parsed.detail !== undefined) detail = JSON.stringify(parsed.detail);
    } catch {
      // Keep the HTTP status text when the error body is not JSON.
    }
    throw new ApiError(detail, response.status, body);
  }

  if (response.status === 204 || response.headers.get("content-length") === "0") {
    return undefined as T;
  }

  return (await response.json()) as T;
}

export const api = {
  login: (password: string) =>
    request<{ token: string; expires_at: number }>("/auth/login", {
      method: "POST",
      body: JSON.stringify({ password }),
    }),
  me: () => request<{ ok: boolean; role: string }>("/auth/me"),

  health: () => request<HealthResponse>("/health"),
  overview: () => request<Overview>("/overview"),
  news: () => request<NewsResponse>("/news"),
  refreshNews: () =>
    request<{ ok: boolean; fetched_at: number; last_error: string | null; analysis_error: string | null; items: number }>(
      "/news/refresh",
      { method: "POST" },
    ),

  tradingMode: () => request<TradingModeState>("/trading-mode"),
  setTradingMode: (mode: TradingMode) =>
    request<TradingModeState>("/trading-mode", {
      method: "PUT",
      body: JSON.stringify({ mode, ...(mode === "live" ? { confirm: "LIVE" } : {}) }),
    }),

  listExchanges: () => request<ExchangeAccount[]>("/exchanges"),
  createExchange: (payload: CreateExchangePayload) =>
    request<ExchangeAccount>("/exchanges", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteExchange: (id: number) => request<{ ok: boolean }>(`/exchanges/${id}`, { method: "DELETE" }),
  exchangeBalance: (id: number) =>
    request<{ id: number; balance: number; quote: string }>(`/exchanges/${id}/balance`),

  listBots: () => request<Bot[]>("/bots"),
  createBot: (payload: CreateBotPayload) =>
    request<Bot & BotSaveResult>("/bots", { method: "POST", body: JSON.stringify(payload) }),
  updateBot: (id: number, payload: UpdateBotPayload) =>
    request<Bot & BotSaveResult>(`/bots/${id}`, { method: "PATCH", body: JSON.stringify(payload) }),
  startBot: (id: number) => request<{ ok: boolean }>(`/bots/${id}/start`, { method: "POST" }),
  stopBot: (id: number) => request<{ ok: boolean }>(`/bots/${id}/stop`, { method: "POST" }),
  deleteBot: (id: number) => request<{ ok: boolean }>(`/bots/${id}`, { method: "DELETE" }),

  listStrategies: () => request<Strategy[]>("/strategies"),
  strategyTunables: () => request<TunableParam[]>("/strategies/tunable"),
  createStrategy: (payload: { name: string; description?: string; params: StrategyConfig }) =>
    request<Strategy>("/strategies", { method: "POST", body: JSON.stringify(payload) }),
  updateStrategy: (
    id: number,
    payload: { name?: string; description?: string; params?: StrategyConfig; is_active?: boolean },
  ) => request<Strategy>(`/strategies/${id}`, { method: "PATCH", body: JSON.stringify(payload) }),
  deleteStrategy: (id: number) =>
    request<{ ok: boolean }>(`/strategies/${id}`, { method: "DELETE" }),

  manualTrade: (payload: ManualTradePayload) =>
    request<ManualTradeResult>("/manual/trade", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  listTrades: () => request<Trade[]>("/trades"),
  listClosedTrades: (
    params: {
      mode?: "demo" | "live";
      symbol?: string;
      bot_id?: number;
      limit?: number;
      offset?: number;
      since_reset?: boolean;
    } = {},
  ) => {
    const query = new URLSearchParams();
    if (params.mode) query.set("mode", params.mode);
    if (params.symbol) query.set("symbol", params.symbol);
    if (params.bot_id) query.set("bot_id", String(params.bot_id));
    if (params.limit) query.set("limit", String(params.limit));
    if (params.offset) query.set("offset", String(params.offset));
    if (params.since_reset) query.set("since_reset", "1");
    const qs = query.toString();
    return request<ClosedTradesResponse>(`/trades/closed${qs ? `?${qs}` : ""}`);
  },
  listPositions: () => request<Position[]>("/positions"),
  closePosition: (id: number) =>
    request<ClosePositionResult>(`/positions/${id}/close`, { method: "POST" }),
  updatePositionLevels: (id: number, levels: { stop_loss?: number | null; take_profit?: number | null }) =>
    request<{ ok: boolean; id: number; stop_loss: number; take_profit: number }>(`/positions/${id}/levels`, {
      method: "PUT",
      body: JSON.stringify(levels),
    }),
  resetPnl: () =>
    request<{ ok: boolean; after_trade_id: number }>("/pnl/reset", { method: "POST" }),
  /**
   * Delete every trade, position, signal, review, lesson and event and zero the
   * PnL counter. Strategies, bots, accounts and settings stay. Refused (409)
   * while a position is open.
   */
  resetAllStats: () =>
    request<{
      ok: boolean;
      before: Record<string, number>;
      removed: Record<string, number>;
    }>("/stats/reset", { method: "POST", body: JSON.stringify({ confirm: "СБРОС" }) }),
  /** Per-coin performance of closed trades: top profitable / top losing pairs. */
  performance: (params: { since_reset?: boolean; mode?: "demo" | "live" } = {}) => {
    const query = new URLSearchParams();
    if (params.since_reset === false) query.set("since_reset", "0");
    if (params.mode) query.set("mode", params.mode);
    const qs = query.toString();
    return request<PerformanceReport>(`/stats/performance${qs ? `?${qs}` : ""}`);
  },
  coinStats: (params: { since_reset?: boolean; mode?: "demo" | "live"; limit?: number } = {}) => {
    const query = new URLSearchParams();
    if (params.since_reset === false) query.set("since_reset", "0");
    if (params.mode) query.set("mode", params.mode);
    if (params.limit) query.set("limit", String(params.limit));
    const qs = query.toString();
    return request<CoinStatsResponse>(`/stats/coins${qs ? `?${qs}` : ""}`);
  },
  listSignals: () => request<SignalRow[]>("/signals"),
  listEvents: () => request<EventRow[]>("/events"),

  listTickers: (exchange?: string, quote?: string) =>
    request<Ticker[]>(`/tickers?exchange=${exchange || ""}&quote=${quote || ""}`),
  getTicker: (symbol: string, exchange?: string) =>
    request<Ticker>(`/tickers/${encodeURIComponent(symbol)}?exchange=${exchange || ""}`),
  symbolTop: (exchange?: string, quote?: string, limit = 60) =>
    request<SymbolTop>(
      `/symbols/top?exchange=${exchange || "bybit"}&quote=${quote || "USDT"}&limit=${limit}`,
    ),
  /** BTC standing + the strongest liquid coins against it over 7 / 15 / 30 days. */
  marketPulse: (window: PulseWindow = 15, limit = 4) =>
    request<MarketPulse>(`/market/pulse?window=${window}&limit=${limit}`),
  /** Re-pick the bot's coins now (same rules as the daily review). */
  botAutoSelect: (id: number) => request<AutoSelectResult>(`/bots/${id}/autoselect`, { method: "POST" }),

  runEngine: (botId?: number) =>
    request<{ bots: number; scanned: number; signals: number; trades: number; errors: string[] }>(
      `/engine/run${botId ? `?bot_id=${botId}` : ""}`,
      { method: "POST" },
    ),

  getSettings: () => request<Record<string, string>>("/settings"),
  setSettings: (payload: Record<string, string>) =>
    request<{ ok: boolean }>("/settings", { method: "PUT", body: JSON.stringify(payload) }),

  telegramStatus: () => request<TelegramStatus>("/telegram/status"),
  notifySettings: () => request<NotifySettings>("/notify"),
  setNotify: (kind: NotifyKind, enabled: boolean) =>
    request<{ ok: boolean; kind: NotifyKind; enabled: boolean }>("/notify", {
      method: "PUT",
      body: JSON.stringify({ kind, enabled }),
    }),
  telegramTest: () =>
    request<{ ok: boolean; chat_id: string; error?: string }>("/telegram/test", { method: "POST" }),
  registerTelegramWebhook: () =>
    request<{ ok: boolean; description?: string }>("/telegram/register-webhook", {
      method: "POST",
    }),

  aiChat: (message: string) =>
    request<{ answer: string }>("/ai/chat", {
      method: "POST",
      body: JSON.stringify({ message }),
    }),

  aiAnalyze: (payload: { symbol: string; timeframe: string; exchange?: string }) =>
    request<AnalyzeResponse>("/ai/analyze", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  analyzeTrade: (tradeId: number, force = false) =>
    request<TradeReviewResponse>("/ai/analyze-trade", {
      method: "POST",
      body: JSON.stringify({ trade_id: tradeId, force }),
    }),
  tradeReview: (tradeId: number) =>
    request<{ trade_id: number; review: TradeReview | null }>(`/trades/${tradeId}/review`),

  // --- Lessons ---
  botAnalysisState: (botId: number) => request<BotAnalysisState>(`/bots/${botId}/analysis`),
  analyzeBot: async (botId: number, limit?: number): Promise<BotAnalysisResult> => {
    try {
      return await request<BotAnalysisResult>("/ai/analyze-bot", {
        method: "POST",
        body: JSON.stringify({ bot_id: botId, limit }),
      });
    } catch (error) {
      // 422 = "not enough losing trades yet": a normal state the UI shows as a hint.
      if (error instanceof ApiError && error.status === 422) {
        throw new NotEnoughTradesError(error.message, 3);
      }
      throw error;
    }
  },
  addLesson: (botId: number, text: string) =>
    request<Lesson>(`/bots/${botId}/lessons`, { method: "POST", body: JSON.stringify({ text }) }),
  updateLesson: (id: number, patch: { status?: LessonStatus; text?: string }) =>
    request<Lesson>(`/lessons/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteLesson: (id: number) => request<{ ok: boolean }>(`/lessons/${id}`, { method: "DELETE" }),
  rejectSuggestion: (id: number) =>
    request<Suggestion>(`/suggestions/${id}`, { method: "POST", body: JSON.stringify({ status: "rejected" }) }),
  applySuggestion: (id: number) =>
    request<{ ok: boolean; strategy_id: number; params: StrategyConfig; changes: SuggestionChange[] }>(
      `/suggestions/${id}/apply`,
      { method: "POST" },
    ),
  strategyVersions: (id: number) =>
    request<{ versions: StrategyVersion[]; factory: StrategyConfig }>(`/strategies/${id}/versions`),
  rollbackStrategy: (id: number, target: { version_id: number } | { factory: true }) =>
    request<{ ok: boolean; params: StrategyConfig; note: string }>(`/strategies/${id}/rollback`, {
      method: "POST",
      body: JSON.stringify(target),
    }),
  cloneStrategy: (id: number, name?: string) =>
    request<Strategy>(`/strategies/${id}/clone`, {
      method: "POST",
      body: JSON.stringify({ name }),
    }),

  listImprovements: () =>
    request<{ improvements: StrategyImprovement[]; switches: StrategySwitch[] }>("/improvements"),
  switchImprovement: (id: number) =>
    request<{ improvement: StrategyImprovement; switch: StrategySwitch }>(`/improvements/${id}/switch`, {
      method: "POST",
    }),
  rejectImprovement: (id: number) =>
    request<{ improvement: StrategyImprovement }>(`/improvements/${id}/reject`, { method: "POST" }),
  rollbackSwitch: (id: number) =>
    request<{ switch: StrategySwitch }>(`/switches/${id}/rollback`, { method: "POST" }),

  candles: (symbol: string, timeframe: string, limit = 300, exchange = "bybit") =>
    request<ChartResponse>(
      `/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${timeframe}&limit=${limit}&exchange=${exchange}`,
    ),
  positionChart: (id: number, timeframe: string) =>
    request<ChartResponse>(`/positions/${id}/chart?timeframe=${timeframe}`),
  tradeChart: (id: number, timeframe: string) =>
    request<ChartResponse>(`/trades/${id}/chart?timeframe=${timeframe}`),

  backtestLoad: (symbol: string, days: number, force = false) =>
    request<BacktestLoadResult>("/backtest/load", {
      method: "POST",
      body: JSON.stringify({ symbol, days, force }),
    }),
  backtestRun: (payload: BacktestRunPayload) =>
    request<BacktestResult>("/backtest/run", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  // Optimizer: the client drives the loop one step per request.
  optimizeStart: (payload: { strategy_id: number; symbols: string[]; days: number; balance: number; use4h: boolean; max_iterations: number }) =>
    request<{ session: OptimizeSession }>("/backtest/optimize/start", { method: "POST", body: JSON.stringify(payload) }),
  optimizePropose: (sessionId: number) =>
    request<OptimizeProposal>("/backtest/optimize/propose", { method: "POST", body: JSON.stringify({ session_id: sessionId }) }),
  optimizeReport: (payload: {
    session_id: number;
    iteration: number;
    stats: BacktestStats;
    per_symbol: OptimizePerSymbol[];
    exit_kinds: OptimizeAttempt["exit_kinds"];
  }) => request<OptimizeReport>("/backtest/optimize/report", { method: "POST", body: JSON.stringify(payload) }),
  optimizeApply: (sessionId: number, iteration?: number) =>
    request<{ ok: boolean; note: string; strategy: Strategy }>("/backtest/optimize/apply", {
      method: "POST",
      body: JSON.stringify({ session_id: sessionId, iteration }),
    }),
  optimizeStop: (sessionId: number) =>
    request<{ session: OptimizeSession }>("/backtest/optimize/stop", { method: "POST", body: JSON.stringify({ session_id: sessionId }) }),
  optimizeGet: (sessionId: number) => request<{ session: OptimizeSession }>(`/backtest/optimize/${sessionId}`),
  optimizeSessions: (strategyId: number) =>
    request<{ sessions: Array<{ id: number; status: string; attempts: number; best_iteration: number | null; best_score: number | null; created_at: string }> }>(
      `/backtest/optimize?strategy_id=${strategyId}`,
    ),

  parseSignal: async (text: string): Promise<ParsedSignal> => {
    const response = await request<ParseSignalResponse>("/signals/parse", {
      method: "POST",
      body: JSON.stringify({ text }),
    });
    if (!response || typeof response.parsed !== "object" || response.parsed === null) {
      throw new ApiError("Ответ парсера не содержит объект 'parsed'");
    }
    return response.parsed;
  },
};

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return "Что-то пошло не так";
}
