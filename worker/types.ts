import { ENTRY_TIMEFRAME } from "./timeframes";

export interface Env {
  DB: D1Database;
  DRY_RUN: string;
  GROQ_API_KEY: string;
  GROQ_MODEL: string;
  GROQ_FALLBACK_MODELS?: string;
  ROUTERAI_API_KEY?: string;
  ROUTERAI_BASE_URL?: string;
  ROUTERAI_MODEL?: string;
  ROUTERAI_REASONING?: string;
  TELEGRAM_BOT_TOKEN: string;
  ENCRYPTION_KEY: string;
  ALLOWED_EXCHANGES: string;
  AUTH_PASSWORD?: string;
  AUTH_SECRET?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
}

export type IndicatorName = "ema" | "rsi" | "macd" | "bb" | "volume" | "atr";

/** Per-coin trading style: sees trend, momentum (burst), flat/range, or avoid. */
export const STYLES = ["trend", "momentum", "flat", "avoid"] as const;
export type CoinStyle = (typeof STYLES)[number];
export const STYLE_LABELS: Record<CoinStyle, string> = {
  trend: "Тренд",
  momentum: "Импульс",
  flat: "Флэт",
  avoid: "Не торговать",
};

export interface MarketFilterConfig {
  /** On by default: every adaptive entry passes the market filter. */
  enabled: boolean;
  /** "size" = cut the position in a weak BTC regime, "block" = refuse longs. */
  btcRegimeMode: "off" | "size" | "block";
  /** BTC 30-day return below −X % is weak. */
  btcDailyDropPct: number;
  /** BTC drawdown from its 30-day high above X % is weak. */
  btcDrawdownPct: number;
  /** Size multiplier in a weak BTC regime (mode "size"). */
  btcWeakSizeFactor: number;
  /** Minimum 24h quote turnover, USDT. 0 disables. */
  minTurnoverQuote: number;
  /** ATR(4h) as % of price must be inside [min, max]; 0 disables a bound. */
  minAtrPct: number;
  maxAtrPct: number;
  /** Block a coin whose own 30-day return is below this % (e.g. −10). */
  minCoinReturn30dPct: number;
}

export interface StrategyConfig {
  /** Fixed for every strategy: 1h entry inside a 4h direction. Not a setting. */
  timeframe: string;
  /**
   * Which entry/exit logic runs:
   *  - "classic" (indicator conditions);
   *  - "adaptive" (AdaptiveTrend momentum + ATR trailing stop);
   *  - "profile" (B): AdaptiveTrend with the per-coin style template applied;
   *  - "style"   (C): AdaptiveTrend with one style template for every coin.
   */
  kind: "classic" | "adaptive" | "profile" | "style";
  /** For kind "style": which style this bot trades. */
  style?: CoinStyle;
  symbols: string[];
  indicators: {
    ema: { enabled: boolean; fast: number; slow: number };
    rsi: { enabled: boolean; period: number; buyMin: number; buyMax: number; exitAbove: number };
    macd: { enabled: boolean; fast: number; slow: number; signal: number };
    bb: { enabled: boolean; period: number; stdDev: number };
    volume: { enabled: boolean; minRatio: number; spikeThreshold: number; spike: boolean };
    trend: { enabled: boolean; periods: number[]; threshold: number };
    atr: { enabled: boolean; period: number; slMult: number; tpMult: number; breakoutThreshold: number; breakout: boolean };
    /**
     * AdaptiveTrend (arXiv 2602.11708). Present only on strategies of kind
     * "adaptive"; the classic indicator path ignores it entirely.
     */
    adaptive: AdaptiveConfig;
  };
  entry: { requireAll: boolean; minScore: number; /** 0 = off: skip the entry when the close is this % above the local base ("цена ушла"). */ maxChasePct?: number };
  exit: { 
    emaCrossDown: boolean; 
    takeProfitPct: number; 
    stopLossPct: number;
    /**
     * Exit by a confirmed support break (level_exit.ts). Off by default:
     * existing strategies keep the plain percentage/ATR stop.
     */
    breakoutExit?: {
      enabled: boolean;
      /** Support window before entry, 1h bars (480 = 20 days). */
      lookbackBars: number;
      /** Consecutive closed 1h bars below the level that confirm the break. */
      confirmBars: number;
      /** Close above level×(1+resetPct/100) cancels the count (false-breakout guard). */
      resetPct: number;
      /** Widened emergency % stop from entry while breakout mode is on. */
      emergencyPct: number;
    };
    // Двойной выход с адаптивным тейком
    doubleExit: {
      enabled: boolean;                          // Включить двойной выход
      partialExitRatio: number;                 // Процент частичного выхода (0.5 = 50%)
      trailingStop: number;                     // Множитель ATR для трейлинга после частичного выхода
      partialTakeAtrMult: number;               // Множитель ATR для первого (частичного) тейка
      adaptiveTarget: {
        enabled: boolean;                       // Включить адаптивный тейк
        useTechnicalAnalysis?: boolean;         // Старый флаг конфигурации (путь отключён)
        maxTPvsCurrent?: number;                // Старый потолок цели (путь отключён)
        baseRewardRisk: number;                 // Базовое соотношение риска к прибыли
        atrMultiplier: number;                  // Базовый множитель ATR
        trendInfluence: number;                 // Влияние тренда на тейк (0-1)
        volatilityInfluence: number;            // Влияние волатильности на тейк (0-1)
      };
    };
  };
  risk: {
    riskPerTradePct: number;
    maxPositionQuotePct: number;
    /** 0 = no cap: on spot the only real limit is the free USDT balance. */
    /** Notice: the bot also sees how many of these slots are filled on the
     *  account, but the account lock itself is enforced separately. */
    maxOpenTrades: number;    minConfidence: number;
    dailyLossLimitPct: number;
    quote: string;
    dryRunBalance: number;
    /** Smallest sensible position in quote currency (0 = only maxOpenTrades). */
    minPositionQuote: number;
    /** And at least this share of the max position size, %. */
    minPositionSharePct: number;
    /**
     * Minimum take-profit distance expressed in round-trip fees. 5 means the
     * target must be at least 5 × (0.1 % + 0.1 %) = 1 % away, otherwise the
     * trade is skipped: after fees such a setup has almost no edge.
     */
    minEdgeFeeMult: number;
    /** Scale risk down on drawdown / losing streak / volatility / news risk. */
    dynamicRisk: boolean;
    /** Ceiling for the positive part of the dynamic multiplier (1 = no boost). */
    maxRiskMultiplier: number;
    /**
     * Account-wide portfolio heat cap: open stop-risk + new trade risk, % of
     * equity. 0 = off (kept as the default so existing strategies are unchanged
     * until they opt in).
     */
    maxTotalRiskPct: number;
    /** Account-wide exposure cap: open cost + new position cost, % of equity. 0 = off. */
    maxTotalExposurePct: number;
    /**
     * Cross-bot coin limit: max open positions on the same base asset across
     * ALL bots/manual positions of the exchange account (1 = no duplicates).
     */
    maxPositionsPerCoin: number;
    /**
     * Cross-bot correlated-group limit: max open positions from one correlated
     * group (majors/L1/memes/DeFi/AI/… or price correlation r ≥ 0.70) across
     * ALL bots of the exchange account. 0 = off.
     */
    maxCorrelatedPositions: number;
  };
  /** Market-level entry filter: BTC regime, liquidity, volatility corridor. */
  marketFilter: MarketFilterConfig;
  ai: { enabled: boolean; confirm: boolean; minConfidence: number };
  execution: {
    mode: "signal" | "dry" | "live";
    /**
     * Live entry order type on Bybit: "limit" places a maker limit at the best
     * bid and skips the entry if it does not fill; "market" keeps the old
     * taker behaviour. Demo (dry) models the same choice: maker entries fill
     * at the signal price with a 65 % deterministic fill rate, market entries
     * pay taker slippage; both pay the recorded commission.
     */
    entryOrder: "market" | "limit";
    /**
     * Take-profit exits: "limit" places a maker limit at the target level and
     * falls back to a market sell only if it does not fill; "market" keeps the
     * old taker behaviour. Demo models the limit at the target price with no
     * slippage and the maker fee.
     */
    takeProfitOrder: "market" | "limit";
  };
}

/**
 * AdaptiveTrend parameters. Horizons are in 4h bars (the direction timeframe),
 * because that is where the paper's signal lives: 6h bars in the paper, 4h
 * here — the second-best timeframe in its own comparison (Sharpe 2.08 vs 2.41)
 * and the one this engine already aggregates from 1h.
 */
export interface AdaptiveConfig {
  /** Momentum lookback in 4h bars. 22 ≈ 88 h ≈ the paper's 15 × 6 h. */
  lookback: number;
  /** Minimum momentum (%) to open a long. The paper tunes it monthly; 0 = any rise. */
  entryThreshold: number;
  /** ATR multiplier for the trailing stop. 2.5 is the paper's optimum (robust 2.0…3.5). */
  atrMult: number;
  /** ATR period on 4h bars. */
  atrPeriod: number;
  /**
   * Hard stop under the entry, in ATR multiples, for the first bars only —
   * a spot account cannot wait for the trailing stop to catch up if the
   * entry is wrong from the start. 0 = off (pure paper behaviour).
   */
  initialStopMult: number;
  /** Relative-strength window in days against BTC. 0 = filter off. */
  rsDays: number;
  /** Minimum relative strength (1.0 = same as BTC) to be tradable. */
  rsMin: number;
  /** BTC regime window in days: > +bullPct = bull, < −bearPct = bear. */
  regimeDays: number;
  regimeBullPct: number;
  regimeBearPct: number;
  /**
   * The coin's OWN momentum over this many days must be > 0 to open a long.
   * The 4h momentum (≈ 3.7 days) fires on every bounce inside a weekly slide:
   * in Oct 2026, 15 of 20 losing entries had a negative 7-day return while
   * their 3-day return was positive — the bounce was bought, the slide
   * resumed. BTC-based filters cannot see this: alts fall faster than BTC.
   * 0 = off.
   */
  coinMomentumDays: number;
  /** Position size factor while BTC is in the bear regime (paper: longs lose there). */
  bearSizeFactor: number;
  /** Optional 4h-close count after a stop-loss exit to wait before re-entering the same symbol (0 = off). */
  cooldownStopBars?: number;
  /** 1h EMA alignment at entry: "up" = fast EMA above slow; undefined/"off" = off. */
  entryEma?: "off" | "up";
  /**
   * Use BTC as the market barometer: gate 2 (BTC 4h not down) and gate 5
   * (regime sizing, no longs in a bear regime). false = the coin is judged on
   * its own trend, momentum and relative strength alone — it may be bought
   * while BTC falls. An experiment switch set per strategy row, never a
   * user-facing setting; absent/true keeps the paper's behaviour.
   */
  btcGate: boolean;
  /** Close the position when momentum turns below this (%) — 0 = off, exit by trailing stop only. */
  momentumExit: number;
  /** Fixed backstop target at entry (true by default); false = trailing-stop-only exit. */
  fixedTarget?: boolean;
  /** Trailing ATR multiplier for the runner after the partial exit (default 2.2). */
  partialTrailMult?: number;
}

export interface Candle {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface ExchangeAccount {
  id: number;
  name: string;
  exchange: string;
  api_key_enc: string | null;
  api_secret_enc: string | null;
  passphrase_enc: string | null;
  is_testnet: number;
  is_active: number;
  balance_quote: number | null;
  created_at: string;
}

export interface TradeSignal {
  symbol: string;
  side: "buy" | "sell";
  entry: number;
  stop_loss: number | null;
  /** null for AdaptiveTrend positions: the trailing stop replaces a fixed target. */
  take_profit: number | null;
  /** AdaptiveTrend: starting level of the ATR trailing stop (ratchets up from here). */
  trailing_stop?: number | null;
  /** AdaptiveTrend: position size multiplier from the BTC regime (1 = full size). */
  size_factor?: number;
  /** Honest 0.30…0.85 score: strength of the conditions + reward:risk − penalties. */
  confidence: number;
  reason: string;
  score: number;
  features: Record<string, unknown>;
}

export interface BotRow {
  id: number;
  name: string;
  mode: string;
  status: string;
  exchange_account_id: number;
  symbols: string | null;
  strategy_id: number | null;
  config: string | null;
  /** 1 = the daily review re-picks the bot's coins (see worker/autoselect.ts). */
  auto_select?: number;
  auto_select_count?: number;
  auto_select_at?: string | null;
  /** 1 = auto-select never picks coins already held by another running bot. */
  auto_select_disjoint?: number;
  /** JSON of the last AutoSelectResult. */
  auto_select_result?: string | null;
  created_at: string;
}

export const DEFAULT_ADAPTIVE: AdaptiveConfig = {
  lookback: 22,
  entryThreshold: 0,
  atrMult: 3.0,
  atrPeriod: 14,
  initialStopMult: 4,
  rsDays: 30,
  rsMin: 1,
  regimeDays: 60,
  regimeBullPct: 15,
  regimeBearPct: 15,
  coinMomentumDays: 0,
  bearSizeFactor: 0.3,
  btcGate: true,
  momentumExit: -10,
  cooldownStopBars: 0,
  entryEma: "off",
  fixedTarget: true,
  partialTrailMult: 2.2,
};

export const DEFAULT_CONFIG: StrategyConfig = {
  timeframe: "1h",
  kind: "classic",
  symbols: ["BTC/USDT", "ETH/USDT"],
  indicators: {
    ema: { enabled: true, fast: 12, slow: 26 },
    rsi: { enabled: true, period: 14, buyMin: 45, buyMax: 72, exitAbove: 78 },
    macd: { enabled: false, fast: 12, slow: 26, signal: 9 },
    bb: { enabled: false, period: 20, stdDev: 2 },
    volume: { enabled: true, minRatio: 1.2, spikeThreshold: 3.0, spike: false },
    trend: { enabled: true, periods: [5, 10, 20], threshold: 0.02 },
    atr: { enabled: true, period: 14, slMult: 2.0, tpMult: 4, breakoutThreshold: 2.0, breakout: false },
    adaptive: { ...DEFAULT_ADAPTIVE },
  },
  entry: { requireAll: true, minScore: 1, maxChasePct: 5 },
  exit: { 
    emaCrossDown: true, 
    takeProfitPct: 0, 
    stopLossPct: 0,
    breakoutExit: { enabled: false, lookbackBars: 480, confirmBars: 2, resetPct: 0.3, emergencyPct: 8 },
    doubleExit: {
      enabled: true,                            // Включить двойной выход по умолчанию
      partialExitRatio: 0.6,                   // Частичный выход 60% при достижении тейка
      trailingStop: 2.0,                       // Трейлинг 2x ATR после частичного выхода
      partialTakeAtrMult: 1,                   // Частичный тейк на +1×ATR от входа
      adaptiveTarget: {
        enabled: true,                          // Включить адаптивный тейк по умолчанию
        baseRewardRisk: 2.5,                   // Базовое соотношение риска к прибыли 2:1 (реалистично)
        atrMultiplier: 2.2,                     // Базовый множитель ATR 1.8x (более консервативно)
        trendInfluence: 0.3,                    // Влияние тренда 20%
        volatilityInfluence: 0.15,               // Влияние волатильности 10%
        maxTPvsCurrent: 0.3,                   // Максимум 30% над текущей ценой (более консервативно)
      }
    },
  },
  risk: {
    riskPerTradePct: 1.5,
    maxPositionQuotePct: 20,
    /** Per bot: at most this many open positions at once, so every bot gets a turn. */
    maxOpenTrades: 2,
    minConfidence: 0.65,
    dailyLossLimitPct: 7,
    quote: "USDT",
    dryRunBalance: 1000,
    minPositionQuote: 25,
    minPositionSharePct: 25,
    minEdgeFeeMult: 5,
    dynamicRisk: true,
    maxRiskMultiplier: 1.2,
    maxTotalRiskPct: 0,
    maxTotalExposurePct: 0,
    maxPositionsPerCoin: 1,
    maxCorrelatedPositions: 2,
  },
  marketFilter: {
    enabled: true,
    // The BTC-regime block/size was tested on 90d: it cut profitable rebound
    // trades in both sets (good 76.67→74.84, bad +6.59→−3.48), so the rule is
    // implemented but off by default; the quality checks below are active.
    btcRegimeMode: "off",
    btcDailyDropPct: 8,
    btcDrawdownPct: 12,
    btcWeakSizeFactor: 0.5,
    minTurnoverQuote: 1000000,
    minAtrPct: 2,
    maxAtrPct: 8,
    minCoinReturn30dPct: -10,
  },
  ai: { enabled: true, confirm: true, minConfidence: 0.6 },
  execution: { mode: "dry", entryOrder: "limit", takeProfitOrder: "limit" },
};

export function mergeConfig(raw: unknown): StrategyConfig {
  const cfg = typeof raw === "string" ? safeParse(raw) : raw;
  const base: StrategyConfig = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  if (!cfg || typeof cfg !== "object") return base;
  const src = cfg as Partial<StrategyConfig>;
  const kind =
    src.kind === "adaptive" || src.kind === "profile" || src.kind === "style"
      ? src.kind
      : "classic";
  const style = STYLES.includes(src.style as CoinStyle) ? (src.style as CoinStyle) : undefined;
  return {
    ...base,
    ...src,
    kind,
    style,
    symbols: Array.isArray(src.symbols) && src.symbols.length ? src.symbols.map(String) : base.symbols,
    timeframe: ENTRY_TIMEFRAME,
    indicators: {
      ema: { ...base.indicators.ema, ...(src.indicators?.ema || {}) },
      rsi: { ...base.indicators.rsi, ...(src.indicators?.rsi || {}) },
      macd: { ...base.indicators.macd, ...(src.indicators?.macd || {}) },
      bb: { ...base.indicators.bb, ...(src.indicators?.bb || {}) },
      volume: { ...base.indicators.volume, ...(src.indicators?.volume || {}) },
    trend: { ...base.indicators.trend, ...(src.indicators?.trend || {}) },
      atr: { ...base.indicators.atr, ...(src.indicators?.atr || {}) },
      adaptive: { ...base.indicators.adaptive, ...(src.indicators?.adaptive || {}) },
    },
    entry: { ...base.entry, ...(src.entry || {}) },
    exit: { 
      ...base.exit, 
      ...(src.exit || {}), 
      doubleExit: { ...base.exit.doubleExit, ...(src.exit?.doubleExit || {}) },
      breakoutExit: { ...base.exit.breakoutExit, ...(src.exit?.breakoutExit || {}) },
    },
    risk: { ...base.risk, ...(src.risk || {}) },
    marketFilter: { ...base.marketFilter, ...((src as { marketFilter?: Partial<MarketFilterConfig> }).marketFilter || {}) },
    ai: { ...base.ai, ...(src.ai || {}), enabled: true },
    execution: { ...base.execution, ...(src.execution || {}) },
  };
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
