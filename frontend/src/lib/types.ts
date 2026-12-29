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

/** A liquid spot coin the venue lists, for the manual coin picker. */
export interface TopCoin {
  symbol: string;
  price: number;
  change24h: number;
  volumeQuote24h: number;
}

export interface SymbolTop {
  exchange: string;
  quote: string;
  /** The venue the pairs belong to — always the account's exchange. */
  source?: string;
  /** How many spot pairs that venue lists for the quote. */
  pairs_total?: number;
  updated_at: string;
  /** Sorted by 24h turnover, stables / derivatives / tokenized stocks removed. */
  coins: TopCoin[];
}

/** Selectable strength windows of the market pulse (days). */
export type PulseWindow = 7 | 15 | 30;

export type MarketRegime = "bull" | "bear" | "sideways";

export interface MarketPulseBtc {
  price: number;
  change24h: number;
  /** Return over the selected window on closed daily closes, %. */
  window_return_pct: number | null;
  /** BTC regime over `regime_days` with the bots' own thresholds (±10 %). */
  regime: MarketRegime | null;
  regime_days: number;
  regime_return_pct: number | null;
  regime_bull_pct: number;
  regime_bear_pct: number;
  /** The engine's 4h direction reading for BTC. */
  trend4h: "up" | "down" | "flat" | null;
}

export interface MarketPulseLeader {
  symbol: string;
  base: string;
  rank: number;
  price: number;
  change24h: number;
  volume24h: number;
  /** Relative strength against BTC over the window: 1.0 = moved like BTC. */
  rs: number | null;
  return_pct: number | null;
  /** Outperformed BTC over the window. */
  stronger: boolean;
}

export interface MarketPulse {
  updated_at: string;
  /** Served from the stored copy because the live one could not be built. */
  stale: boolean;
  exchange: string;
  quote: string;
  source: string;
  window_days: number;
  btc: MarketPulseBtc;
  leaders: MarketPulseLeader[];
  pool: number;
  ranked: number;
  stronger_total: number;
  note: string | null;
}

/** Sizes the daily review may pick. */
export type AutoSelectCount = 10 | 20;

export interface AutoSelectChange {
  symbol: string;
  rs: number | null;
  reason: string;
}

/** Outcome of one auto-selection review (stored on the bot as `auto_select_result`). */
export interface AutoSelectResult {
  at: string;
  window_days: number;
  rs_min: number;
  count: number;
  pool: number;
  ranked: number;
  symbols: string[];
  /** The kept coins with their strength reading and rank (what the UI lists). */
  composition?: AutoSelectChange[];
  added: AutoSelectChange[];
  removed: AutoSelectChange[];
  held: AutoSelectChange[];
  note: string | null;
}

export interface ExchangeAccount {
  id: number;
  name: string;
  exchange: string;
  is_testnet: number | boolean;
  is_active: number | boolean;
  balance_quote?: number | null;
  last_check?: string | null;
  last_error?: string | null;
  created_at: string;
  api_key_hint?: string;
  verified?: boolean;
  warning?: string;
}

export interface CreateExchangePayload {
  name: string;
  exchange: string;
  api_key: string;
  api_secret: string;
  passphrase?: string;
  is_testnet?: boolean;
}

export interface EmaConfig {
  enabled: boolean;
  fast: number;
  slow: number;
}
export interface RsiConfig {
  enabled: boolean;
  period: number;
  buyMin: number;
  buyMax: number;
  exitAbove: number;
}
export interface MacdConfig {
  enabled: boolean;
  fast: number;
  slow: number;
  signal: number;
}
export interface BbConfig {
  enabled: boolean;
  period: number;
  stdDev: number;
}
export interface VolumeConfig {
  enabled: boolean;
  minRatio: number;
}
export interface AtrConfig {
  enabled: boolean;
  period: number;
  slMult: number;
  tpMult: number;
}

export interface StrategyConfig {
  timeframe: string;
  symbols: string[];
  /** Only on kind = "adaptive" strategies (AdaptiveTrend and its copies). */
  kind?: string;
  /** For kind = "style": trend | momentum | flat | avoid. */
  style?: string;
  indicators: {
    ema: EmaConfig;
    rsi: RsiConfig;
    macd: MacdConfig;
    bb: BbConfig;
    volume: VolumeConfig;
    atr: AtrConfig;
    adaptive?: {
      lookback: number;
      entryThreshold: number;
      atrMult: number;
      atrPeriod: number;
      initialStopMult: number;
      /** Relative-strength window against BTC in days (7 / 15 / 30). */
      rsDays: number;
      rsMin: number;
      regimeDays: number;
      regimeBullPct: number;
      regimeBearPct: number;
      coinMomentumDays: number;
      bearSizeFactor: number;
      /** false = the strategy ignores BTC's 4h direction and regime (experiment). */
      btcGate?: boolean;
      momentumExit: number;
    };
  };
  entry: { requireAll: boolean; minScore: number };
  exit: { emaCrossDown: boolean; takeProfitPct: number; stopLossPct: number };
  risk: {
    riskPerTradePct: number;
    maxPositionQuotePct: number;
    maxOpenTrades: number;
    minConfidence: number;
    dailyLossLimitPct: number;
    quote: string;
    dryRunBalance: number;
  };
  ai: { enabled: boolean; confirm: boolean; minConfidence: number };
  execution: { mode: "signal" | "dry" | "live" };
}

export interface Strategy {
  id: number;
  name: string;
  kind: string;
  description: string;
  is_active: number | boolean;
  archived_at?: string | null;
  params: StrategyConfig;
  created_at?: string;
  updated_at?: string;
}

export type BotMode = "signal" | "copy" | "ai";
export type BotStatus = "stopped" | "running" | "error";

export interface Bot {
  id: number;
  name: string;
  mode: BotMode;
  status: BotStatus;
  exchange_account_id: number;
  exchange_name?: string;
  exchange_id?: string;
  symbols: string[];
  strategy_id: number | null;
  strategy_name?: string | null;
  strategy_description?: string | null;
  config: Partial<StrategyConfig> | null;
  /** 1/true = the daily review re-picks the coins (see AutoSelectResult). */
  auto_select?: boolean | number;
  auto_select_count?: AutoSelectCount | number;
  auto_select_disjoint?: boolean | number;
  auto_select_at?: string | null;
  auto_select_result?: AutoSelectResult | null;
  last_run?: string | null;
  last_error?: string | null;
  created_at: string;
}

export interface CreateBotPayload {
  name?: string;
  mode: BotMode;
  exchange_account_id: number;
  symbols: string[];
  strategy_id?: number | null;
  auto_select?: boolean;
  auto_select_count?: AutoSelectCount;
  auto_select_disjoint?: boolean;
}

/** Partial update: only the fields present are changed; strategy_id: null detaches the strategy. */
export interface UpdateBotPayload {
  name?: string;
  mode?: BotMode;
  exchange_account_id?: number;
  symbols?: string[];
  strategy_id?: number | null;
  auto_select?: boolean;
  auto_select_count?: AutoSelectCount;
  auto_select_disjoint?: boolean;
}

/** Result of creating/updating a bot: pairs the exchange does not list are dropped. */
export interface BotSaveResult {
  id?: number;
  ok?: boolean;
  dropped_symbols?: string[];
  pairs_source?: string | null;
  /** Set when auto-select is on: the review that ran on save. */
  auto_select_result?: AutoSelectResult | null;
  /** Set when the review on save could not run (the daily one will retry). */
  autoselect_error?: string | null;
}

export interface ManualTradePayload {
  exchange_account_id: number;
  symbol: string;
  side: "buy" | "sell";
  quote_amount?: number;
  base_amount?: number;
  price?: number | null;
  order_type?: "market" | "limit";
  stop_loss?: number | null;
  take_profit?: number | null;
  reason?: string;
}

export interface ManualTradeResult {
  ok: boolean;
  trade: Record<string, unknown>;
  mode: "demo" | "live";
  symbol: string;
  side: "buy" | "sell";
  amount: number;
  price: number;
  order_type: "market" | "limit";
  pending?: boolean;
  pnl?: number;
  net_pnl?: number;
  remaining?: number;
}

export interface ClosePositionResult {
  ok: boolean;
  trade_id: number;
  symbol: string;
  amount: number;
  price: number;
  pnl: number;
  net_pnl: number;
  mode: "demo" | "live";
}

export interface Trade {
  id: number;
  bot_id: number | null;
  bot_name?: string | null;
  symbol: string;
  side: string;
  amount: number;
  price: number;
  status: string;
  mode?: string | null;
  pnl?: number | null;
  net_pnl?: number | null;
  cost?: number | null;
  fee?: number | null;
  reason?: string | null;
  stop_loss?: number | null;
  take_profit?: number | null;
  exchange?: string | null;
  created_at: string;
}

/** A closed round-trip: the sell trade joined with the buy that opened it. */
export interface ClosedTrade {
  id: number;
  symbol: string;
  amount: number;
  sell_price: number;
  sell_proceeds: number | null;
  sell_fee: number | null;
  pnl: number | null;
  net_pnl: number | null;
  net: number | null;
  gross_pnl: number | null;
  total_fees: number | null;
  pnl_pct: number | null;
  duration_sec: number | null;
  entry_trade_id: number | null;
  entry_fee: number | null;
  reason: string | null;
  mode: string | null;
  exchange: string | null;
  exchange_name: string | null;
  exchange_account_id: number | null;
  bot_id: number | null;
  bot_name: string | null;
  closed_at: string;
  order_id: string | null;
  stop_loss: number | null;
  take_profit: number | null;
  buy_price: number | null;
  buy_cost: number | null;
  buy_amount: number | null;
  buy_fee: number | null;
  opened_at: string | null;
  entry_reason: string | null;
  entry_order_id: string | null;
  review_id: number | null;
  review_score: number | null;
  review_verdict: string | null;
}

/** Per-coin performance of closed trades (one row per pair). */
export interface CoinStats {
  symbol: string;
  base: string;
  trades: number;
  wins: number;
  losses: number;
  win_rate: number;
  gross_pnl: number;
  fees: number;
  net_pnl: number;
  volume: number;
  avg_pnl_pct: number | null;
  best: number;
  worst: number;
  last_trade_at: string | null;
}

export interface CoinStatsResponse {
  since_reset: boolean;
  reset_trade_id: number;
  coins_total: number;
  profitable_total: number;
  losing_total: number;
  net_pnl: number;
  coins: CoinStats[];
  top_profitable: CoinStats[];
  top_losing: CoinStats[];
}

/** Fee/slippage-aware scorecard of closed round-trips (demo gate). */
export interface PerformanceReport {
  mode: "all" | "demo" | "live";
  since_reset: boolean;
  reset_trade_id: number;
  trades: number;
  wins: number;
  losses: number;
  win_rate: number;
  gross_pnl: number;
  fees: number;
  net_pnl: number;
  profit_factor: number | null;
  avg_win: number;
  avg_loss: number;
  expectancy: number;
  avg_trade_pct: number | null;
  avg_duration_hours: number | null;
  max_drawdown_pct: number;
  max_drawdown_usdt: number;
  volume: number;
  fee_pct_volume: number;
  balance_basis: number;
  avg_exposure_usdt: number;
  max_exposure_usdt: number;
  utilization_pct: number | null;
  target: {
    min_trades: number;
    target_trades: number;
    pf_target: number;
    status: "collecting" | "minimum" | "enough" | string;
    passed: boolean;
  };
  model: {
    fee_pct_per_side: number;
    slippage_pct_per_side: number;
    maker_entry_fill_pct: number;
  };
}

export interface ClosedTradesResponse {
  items: ClosedTrade[];
  total: number;
  totals: { gross: number; fees: number; net: number; wins: number; losses: number };
  limit: number;
  offset: number;
}

/** Stored AI review of one closed trade (worker `trade_reviews` row). */
export interface TradeReview {
  id: number;
  trade_id: number;
  symbol: string;
  verdict: "good" | "mixed" | "bad" | string | null;
  score: number | null;
  summary: string | null;
  mistakes: string[];
  fixes: string[];
  raw: string | null;
  model: string | null;
  created_at: string;
}

/** Extra fields the worker keeps inside `raw` (JSON). */
export interface TradeReviewExtras {
  what_went_right?: string[];
  entry_quality?: string | null;
  exit_quality?: string | null;
  risk_quality?: string | null;
}

export interface TradeReviewContext {
  trade: Record<string, unknown>;
  entry_signal: Record<string, unknown> | null;
  indicators_at_entry: Record<string, unknown> | null;
  price_path: Array<Record<string, number | string>>;
  excursions: Record<string, unknown> | null;
  strategy: Record<string, unknown> | null;
  timeframe: string;
  candles_count: number;
  candles_note: string;
}

export interface TradeReviewResponse {
  review: TradeReview;
  context: TradeReviewContext;
  cached: boolean;
}

// --- Lessons: AI review of a bot, lessons, suggestions, version history ---

export type LessonStatus = "proposed" | "active" | "disabled";

export interface Lesson {
  id: number;
  strategy_id: number | null;
  bot_id: number | null;
  text: string;
  source: "ai_review" | "manual";
  status: LessonStatus;
  evidence: { trade_ids?: number[] } | null;
  analysis_id: number | null;
  created_at: string;
  updated_at: string;
}

export interface SuggestionChange {
  path: string;
  label: string;
  from: number | string;
  to: number | string;
  reason: string;
  trade_ids: number[];
  boolean?: boolean;
}

export interface Suggestion {
  id: number;
  strategy_id: number | null;
  bot_id: number | null;
  analysis_id: number | null;
  changes: SuggestionChange[];
  status: "proposed" | "applied" | "rejected" | "superseded";
  created_at: string;
  resolved_at: string | null;
}

export interface StrategyVersion {
  id: number;
  strategy_id: number;
  name: string | null;
  source: "create" | "manual" | "ai_suggestion" | "optimizer" | "rollback" | "reset" | "clone";
  note: string | null;
  created_at: string;
  changes: Array<{ path: string; label: string; from: unknown; to: unknown }>;
}

export type ImprovementStatus =
  | "running"
  | "proposed"
  | "switched"
  | "reverted"
  | "rejected"
  | "superseded"
  | "no_changes"
  | "failed";

export interface StrategyImprovement {
  id: number;
  bot_id: number;
  bot_name: string | null;
  bot_status: string | null;
  current_strategy_id: number | null;
  source_strategy_id: number;
  source_strategy_name: string | null;
  clone_strategy_id: number | null;
  clone_strategy_name: string | null;
  analysis_id: number | null;
  status: ImprovementStatus | string;
  summary: string | null;
  changes: SuggestionChange[];
  closed_since: number;
  losses_since: number;
  note: string | null;
  open_positions: number;
  created_at: string;
  resolved_at: string | null;
}

export interface StrategySwitch {
  id: number;
  bot_id: number;
  bot_name: string | null;
  current_strategy_id: number | null;
  from_strategy_id: number | null;
  from_strategy_name: string | null;
  to_strategy_id: number;
  to_strategy_name: string | null;
  improvement_id: number | null;
  source: string;
  rollback_of: number | null;
  note: string | null;
  created_at: string;
  reverted_at: string | null;
  open_positions: number;
  can_rollback: boolean;
}

export interface TunableParam {
  path: string;
  label: string;
  min: number;
  max: number;
  integer?: boolean;
  boolean?: boolean;
}

export interface BotStats {
  closed: number;
  wins: number;
  losses: number;
  win_rate_pct: number | null;
  net_total: number;
  avg_win: number | null;
  avg_loss: number | null;
  avg_duration_min: number | null;
  exit_reasons: Record<string, number>;
  symbols: Record<string, { trades: number; net: number }>;
}

export interface BotAnalysis {
  id: number;
  bot_id: number;
  strategy_id: number | null;
  summary: string | null;
  verdict: "keep" | "tune" | "rework" | string | null;
  stats: BotStats | null;
  trades_analyzed: number[];
  patterns: Array<{ pattern: string; trade_ids: number[]; severity: string }>;
  model: string | null;
  created_at: string;
}

export interface BotAnalysisState {
  analysis: BotAnalysis | null;
  stats: BotStats;
  losing_trades: Array<{ id: number; symbol: string; net: number; closed_at: string }>;
  losing_trades_total: number;
  closed_trades_total: number;
  min_closed_trades: number;
  min_losing_trades: number;
  can_analyze: boolean;
  lessons: Lesson[];
  suggestions: Suggestion[];
  active_lessons: string[];
}

export interface BotAnalysisResult {
  analysis: BotAnalysis;
  lessons: Lesson[];
  suggestion: Suggestion | null;
  stats: BotStats;
  trades_used: Array<{ id: number; symbol: string; net: number; closed_at: string; candles: number }>;
  cached: boolean;
  min_closed_trades: number;
  min_losing_trades: number;
  losing_trades_total: number;
}

/** Thrown by analyzeBot when the bot has too few losing trades yet (HTTP 422). */
export class NotEnoughTradesError extends Error {
  minLosingTrades: number;
  constructor(message: string, minLosingTrades: number) {
    super(message);
    this.name = "NotEnoughTradesError";
    this.minLosingTrades = minLosingTrades;
  }
}

export function parseReviewExtras(raw: string | null | undefined): TradeReviewExtras {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as TradeReviewExtras) : {};
  } catch {
    return {};
  }
}

export interface Position {
  id: number;
  bot_id: number | null;
  exchange_account_id: number;
  exchange_name?: string | null;
  exchange?: string | null;
  symbol: string;
  amount: number;
  avg_price: number;
  stop_loss: number | null;
  take_profit: number | null;
  /** AdaptiveTrend positions: ATR trailing stop instead of a fixed target. */
  trailing_stop?: number | null;
  status: string;
  opened_at?: string;
  updated_at?: string;
  /** Current price, filled in by the UI from tickers (not stored). */
  current_price?: number | null;
}

export interface SignalRow {
  id: number;
  bot_id: number | null;
  /** Joined from bots.name by the API; null for signals whose bot was deleted. */
  bot_name?: string | null;
  strategy_id?: number | null;
  symbol: string;
  side: string;
  entry: number | null;
  stop_loss: number | null;
  take_profit: number | null;
  confidence: number | null;
  /** Indicator conditions that fired (what the setup looked like). */
  reason: string | null;
  status: string;
  /** Why it was rejected / executed / left signal-only. */
  decision?: string | null;
  trade_id?: number | null;
  ai_action?: string | null;
  ai_confidence?: number | null;
  ai_reason?: string | null;
  created_at: string;
}

export interface EventRow {
  id: number;
  bot_id: number | null;
  level: string;
  message: string;
  created_at: string;
}

export interface Overview {
  trading_enabled: boolean;
  dry_run: boolean;
  execution_mode?: TradingMode;
  mode_choice?: TradingMode;
  env_forced?: boolean;
  bots: { total: number; running: number };
  positions: number;
  trades: { total: number; pnl: number; wins: number };
  pnl_reset?: { trade_id: number; at: string };
  signals: number;
  recent_trades: Trade[];
  open_positions: Position[];
  recent_signals: SignalRow[];
}

export interface HealthResponse {
  status: string;
  app?: string;
  spot_only?: boolean;
  dry_run?: boolean;
  trading_enabled?: boolean;
}

export type NewsImpact = "high" | "medium" | "low";
export type NewsDirection = "bullish" | "bearish" | "neutral";
export type NewsSentiment = "positive" | "neutral" | "negative";

export interface NewsEvent {
  id: string;
  title: string;
  title_ru?: string;
  source: string;
  published_at: number;
  impact: NewsImpact;
  direction: NewsDirection;
  assets: string[];
  effect?: string;
}

export interface NewsAnalysis {
  at: number;
  sentiment: NewsSentiment;
  risk: number;
  summary: string;
  events: NewsEvent[];
  model?: string;
}

export interface NewsItem {
  id: string;
  title: string;
  source: string;
  link: string;
  published_at: number;
}

export interface NewsDigest {
  at: number;
  sentiment: NewsSentiment;
  risk: number;
  summary: string;
  events: NewsEvent[];
}

export interface NewsResponse {
  fetched_at: number;
  attempted_at: number;
  last_error: string | null;
  analysis_error: string | null;
  analysis: NewsAnalysis | null;
  digest: NewsDigest | null;
  items: NewsItem[];
}

export interface Candle {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export interface ChartMarkerPoint {
  price: number | null;
  time: number | null;
}

export interface ChartMarkers {
  entry?: ChartMarkerPoint | null;
  exit?: ChartMarkerPoint | null;
  stop_loss?: number | null;
  take_profit?: number | null;
  /** AdaptiveTrend: the ratcheting ATR stop that replaces a fixed target. */
  trailing_stop?: number | null;
  current?: number | null;
}

/** Payload of /candles, /positions/:id/chart and /trades/:id/chart. */
export interface ChartResponse {
  kind?: "position" | "trade" | "symbol";
  symbol: string;
  timeframe: string;
  exchange: string;
  candles: Candle[];
  markers: ChartMarkers;
  position?: {
    id: number;
    amount: number;
    avg_price: number;
    opened_at: string | null;
    status: string;
  };
  trade?: {
    id: number;
    amount: number;
    buy_price: number | null;
    sell_price: number;
    pnl: number | null;
    net_pnl: number | null;
    mode: string | null;
    opened_at: string | null;
    closed_at: string | null;
    reason: string | null;
  };
}

export type TradingMode = "demo" | "live";

export interface TradingModeState {
  mode: TradingMode;
  effective: TradingMode;
  env_forced: boolean;
}

export interface LoginResponse {
  token: string;
  expires_at: number;
}

export interface TelegramStatus {
  bot: {
    id: number;
    username?: string;
    first_name?: string;
    can_join_groups?: boolean;
    has_main_web_app?: boolean;
  } | null;
  webhook: {
    url?: string;
    has_custom_certificate?: boolean;
    pending_update_count?: number;
    last_error_date?: number;
    last_error_message?: string;
  } | null;
  admin_chat_id: string | null;
}

export type NotifyKind = "approved" | "sell" | "manual" | "errors";

export interface NotifyKindState {
  kind: NotifyKind;
  enabled: boolean;
  title: string;
  description: string;
}

export interface NotifySettings {
  kinds: NotifyKindState[];
}

export type ParsedSignal = Record<string, unknown>;

export interface AiVerdict {
  action: "buy" | "sell" | "hold";
  confidence: number;
  reason: string;
  available: boolean;
}

export interface AnalyzeResponse {
  symbol: string;
  timeframe: string;
  price: number;
  technical: {
    score: number;
    reasons: string[];
    features: Record<string, number | string | null>;
  };
  ai: AiVerdict;
}

// --- Backtest --------------------------------------------------------------

export interface BacktestLoadResult {
  symbol: string;
  bars: number;
  need: number;
  source: string;
  cached: boolean;
  complete: boolean;
  added?: number;
  warning?: string;
  requests?: number;
}

export interface BacktestRunPayload {
  strategy_id?: number;
  bot_id?: number;
  symbols: string[];
  days: number;
  balance: number;
  use4h: boolean;
  /** Optimizer: replay these parameters instead of the stored ones (merged over them). */
  config_override?: StrategyConfig;
}

export interface BacktestStats {
  symbols?: number;
  days?: number;
  trades: number;
  wins: number;
  losses: number;
  win_rate: number;
  gross_pnl: number;
  fees: number;
  net_pnl: number;
  net_pnl_pct: number;
  max_drawdown_pct: number;
  avg_bars: number;
  avg_win_pct: number;
  avg_loss_pct: number;
  profit_factor: number | null;
  blocked_by_4h: number;
  setups: number;
}

export interface BacktestTrade {
  symbol: string;
  entry_ts: number;
  exit_ts: number;
  entry_price: number;
  exit_price: number;
  stop_loss: number;
  /** Null for AdaptiveTrend: the trade is closed by the trailing stop, not a target. */
  take_profit: number | null;
  /** AdaptiveTrend: the trailing stop at the time of exit (0 for classic trades). */
  trailing_stop?: number;
  amount: number;
  cost: number;
  pnl: number;
  net_pnl: number;
  pnl_pct: number;
  fees: number;
  bars: number;
  entry_reason: string;
  exit_reason: string;
  exit_kind: "stop" | "target" | "indicator" | "end";
  confidence: number;
}

export interface BacktestSymbolReport {
  symbol: string;
  bars: number;
  from: number;
  to: number;
  stats: BacktestStats;
}

export interface BacktestResult {
  label: string;
  days: number;
  balance: number;
  use4h: boolean;
  fee_pct: number;
  slippage_pct?: number;
  symbols: string[];
  missing: string[];
  skipped?: Array<{ symbol: string; reason: string }>;
  short: string[];
  stats: BacktestStats;
  equity_curve: Array<{ ts: number; equity: number }>;
  per_symbol: BacktestSymbolReport[];
  trades: BacktestTrade[];
}

// --- Optimizer: AI-guided parameter search over the backtest -----------------

export interface OptimizeChange {
  path: string;
  label: string;
  from: number;
  to: number;
  reason: string;
  /** On/off switch carried as 0/1. */
  boolean?: boolean;
}

export interface OptimizePerSymbol {
  symbol: string;
  trades: number;
  win_rate: number;
  net_pnl_pct: number;
  max_drawdown_pct: number;
}

/** One replayed parameter set: the baseline is iteration 0. */
export interface OptimizeAttempt {
  iteration: number;
  rationale: string;
  changes: OptimizeChange[];
  stats: BacktestStats;
  per_symbol: OptimizePerSymbol[];
  exit_kinds: { stop: number; target: number; indicator: number; end: number };
  score: number;
  target_met: boolean;
  created_at: string;
}

export interface OptimizeSettings {
  strategy_name: string;
  symbols: string[];
  days: number;
  balance: number;
  use4h: boolean;
  max_iterations: number;
  min_trades: number;
}

export interface OptimizeSession {
  id: number;
  strategy_id: number;
  status: "running" | "done" | "stopped" | "applied";
  settings: OptimizeSettings;
  attempts: OptimizeAttempt[];
  best_iteration: number | null;
  applied_iteration: number | null;
  created_at: string;
  updated_at: string;
  /** The highest-scoring attempt, repeated for convenience. */
  best: OptimizeAttempt | null;
}

export interface OptimizeProposal {
  iteration: number;
  params: StrategyConfig;
  changes: OptimizeChange[];
  rationale: string;
  stop: boolean;
}

export interface OptimizeReport {
  session: OptimizeSession;
  target_met: boolean;
  is_best: boolean;
}
