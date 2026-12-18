import { groqChat, parseJsonObject } from "./ai";
import type { Env, StrategyConfig, Candle } from "./types";
import { atrEma, ema, rsi, macd } from "./indicators";

/**
 * Новая система тейк-профита и стоп-лосса на основе технического и фундаментального анализа
 */

interface TechnicalAnalysis {
  support: number[];
  resistance: number[];
  trend: "bullish" | "bearish" | "sideways";
  trend_strength: number;
  chart_patterns: string[];
  indicators: {
    rsi: number;
    macd: { signal: number; histogram: number };
    ema_fast: number;
    ema_slow: number;
    sma_20: number;
    sma_50: number;
  };
  volume_analysis: {
    volume_trend: "increasing" | "decreasing" | "stable";
    volume_spike: boolean;
    volume_level: "low" | "medium" | "high";
  };
}

interface FundamentalAnalysis {
  sentiment: "positive" | "neutral" | "negative";
  news_impact: number; // 0-1, где 1 = максимальное влияние
  market_regime: "bull" | "bear" | "sideways";
  liquidity: "low" | "medium" | "high";
  volatility: "low" | "medium" | "high";
}

interface RiskManagement {
  min_reward_risk_ratio: number;
  max_reward_risk_ratio: number;
  position_size_factor: number;
  stop_loss_factor: number;
  take_profit_factor: number;
}

interface MarketConditions {
  overall_trend: "bull" | "bear" | "sideways";
  volatility_level: number; // 0-1
  liquidity_level: number; // 0-1
  time_of_day: "asian" | "european" | "american" | "weekend";
}

/**
 * Настройки для разных монет с учетом их характеристик
 */
export function getCoinSettings(symbol: string): {
  technical: Record<string, any>;
  risk: RiskManagement;
} {
  const settings: Record<string, any> = {
    // Волатильные монеты (мемкоины)
    "PEPE/USDT": {
      technical: {
        rsi_overbought: 70,
        rsi_oversold: 30,
        atr_multiplier: 1.8,
        ema_period_fast: 9,
        ema_period_slow: 21,
        sma_period_20: 20,
        sma_period_50: 50,
        volume_weight: 0.7
      },
      risk: {
        min_reward_risk_ratio: 1.5,
        max_reward_risk_ratio: 2.5,
        position_size_factor: 0.8,
        stop_loss_factor: 1.5,
        take_profit_factor: 2.0
      }
    },
    "SHIB/USDT": {
      technical: {
        rsi_overbought: 70,
        rsi_oversold: 30,
        atr_multiplier: 1.8,
        ema_period_fast: 9,
        ema_period_slow: 21,
        sma_period_20: 20,
        sma_period_50: 50,
        volume_weight: 0.7
      },
      risk: {
        min_reward_risk_ratio: 1.5,
        max_reward_risk_ratio: 2.5,
        position_size_factor: 0.8,
        stop_loss_factor: 1.5,
        take_profit_factor: 2.0
      }
    },
    // Стабильные монеты
    "BTC/USDT": {
      technical: {
        rsi_overbought: 75,
        rsi_oversold: 25,
        atr_multiplier: 2.0,
        ema_period_fast: 12,
        ema_period_slow: 26,
        sma_period_20: 20,
        sma_period_50: 50,
        volume_weight: 0.5
      },
      risk: {
        min_reward_risk_ratio: 2.0,
        max_reward_risk_ratio: 3.0,
        position_size_factor: 1.0,
        stop_loss_factor: 2.0,
        take_profit_factor: 2.5
      }
    },
    "ETH/USDT": {
      technical: {
        rsi_overbought: 75,
        rsi_oversold: 25,
        atr_multiplier: 2.0,
        ema_period_fast: 12,
        ema_period_slow: 26,
        sma_period_20: 20,
        sma_period_50: 50,
        volume_weight: 0.5
      },
      risk: {
        min_reward_risk_ratio: 2.0,
        max_reward_risk_ratio: 3.0,
        position_size_factor: 1.0,
        stop_loss_factor: 2.0,
        take_profit_factor: 2.5
      }
    },
    // Средняя волатильность
    "STRK/USDT": {
      technical: {
        rsi_overbought: 70,
        rsi_oversold: 30,
        atr_multiplier: 2.0,
        ema_period_fast: 10,
        ema_period_slow: 25,
        sma_period_20: 20,
        sma_period_50: 50,
        volume_weight: 0.6
      },
      risk: {
        min_reward_risk_ratio: 2.0,
        max_reward_risk_ratio: 3.0,
        position_size_factor: 0.9,
        stop_loss_factor: 1.8,
        take_profit_factor: 2.3
      }
    },
    "ALGO/USDT": {
      technical: {
        rsi_overbought: 70,
        rsi_oversold: 30,
        atr_multiplier: 2.0,
        ema_period_fast: 10,
        ema_period_slow: 25,
        sma_period_20: 20,
        sma_period_50: 50,
        volume_weight: 0.6
      },
      risk: {
        min_reward_risk_ratio: 2.0,
        max_reward_risk_ratio: 3.0,
        position_size_factor: 0.9,
        stop_loss_factor: 1.8,
        take_profit_factor: 2.3
      }
    },
    "ZETA/USDT": {
      technical: {
        rsi_overbought: 70,
        rsi_oversold: 30,
        atr_multiplier: 2.0,
        ema_period_fast: 10,
        ema_period_slow: 25,
        sma_period_20: 20,
        sma_period_50: 50,
        volume_weight: 0.6
      },
      risk: {
        min_reward_risk_ratio: 2.0,
        max_reward_risk_ratio: 3.0,
        position_size_factor: 0.9,
        stop_loss_factor: 1.8,
        take_profit_factor: 2.3
      }
    }
  };

  // Возвращаем настройки для конкретной монеты или настройки по умолчанию
  return settings[symbol] || {
    technical: {
      rsi_overbought: 70,
      rsi_oversold: 30,
      atr_multiplier: 2.0,
      ema_period_fast: 12,
      ema_period_slow: 26,
      sma_period_20: 20,
      sma_period_50: 50,
      volume_weight: 0.6
    },
    risk: {
      min_reward_risk_ratio: 2.0,
      max_reward_risk_ratio: 3.0,
      position_size_factor: 1.0,
      stop_loss_factor: 2.0,
      take_profit_factor: 2.5
    }
  };
}

/**
 * Технический анализ: уровни поддержки и сопротивления
 */
function calculateSupportResistance(candles: Candle[], lookback: number = 50): { support: number[]; resistance: number[] } {
  const recentCandles = candles.slice(-lookback);
  const highs = recentCandles.map(c => c.high);
  const lows = recentCandles.map(c => c.low);
  
  // Находим ключевые уровни (локальные максимумы и минимумы)
  const resistance: number[] = [];
  const support: number[] = [];
  
  // Поиск локальных максимумов (сопротивление)
  for (let i = 1; i < recentCandles.length - 1; i++) {
    if (recentCandles[i].high > recentCandles[i-1].high && 
        recentCandles[i].high > recentCandles[i+1].high) {
      resistance.push(recentCandles[i].high);
    }
  }
  
  // Поиск локальных минимумов (поддержка)
  for (let i = 1; i < recentCandles.length - 1; i++) {
    if (recentCandles[i].low < recentCandles[i-1].low && 
        recentCandles[i].low < recentCandles[i+1].low) {
      support.push(recentCandles[i].low);
    }
  }
  
  // Фильтруем близкие уровни
  const filteredResistance = filterCloseLevels(resistance);
  const filteredSupport = filterCloseLevels(support);
  
  return { support: filteredSupport, resistance: filteredResistance };
}

/**
 * Фильтрация близких уровней
 */
function filterCloseLevels(levels: number[], threshold: number = 0.02): number[] {
  if (levels.length === 0) return [];
  
  const sorted = [...levels].sort((a, b) => a - b);
  const filtered = [sorted[0]];
  
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i-1];
    const current = sorted[i];
    if (Math.abs(current - prev) / prev > threshold) {
      filtered.push(current);
    }
  }
  
  return filtered;
}

/**
 * Определение тренда на основе скользящих средних
 */
function determineTrend(candles: Candle[], periodFast: number, periodSlow: number): { trend: "bullish" | "bearish" | "sideways"; strength: number } {
  if (candles.length < Math.max(periodFast, periodSlow)) {
    return { trend: "sideways", strength: 0.5 };
  }
  
  const closes = candles.map(c => c.close);
  const emaFast = ema(closes, periodFast);
  const emaSlow = ema(closes, periodSlow);
  
  const currentFast = emaFast[emaFast.length - 1];
  const currentSlow = emaSlow[emaSlow.length - 1];
  const prevFast = emaFast[emaFast.length - 2];
  const prevSlow = emaSlow[emaSlow.length - 2];
  
  if (currentFast === null || currentSlow === null || prevFast === null || prevSlow === null) {
    return { trend: "sideways", strength: 0.5 };
  }
  
  // Определяем направление тренда
  let trend: "bullish" | "bearish" | "sideways" = "sideways";
  
  if (currentFast > currentSlow && prevFast > prevSlow) {
    trend = "bullish";
  } else if (currentFast < currentSlow && prevFast < prevSlow) {
    trend = "bearish";
  }
  
  // Рассчитываем силу тренда
  const distance = Math.abs(currentFast - currentSlow) / currentSlow;
  const strength = Math.min(1, Math.max(0, distance * 10));
  
  return { trend, strength };
}

/**
 * Анализ объемов
 */
function analyzeVolume(candles: Candle[]): { trend: "increasing" | "decreasing" | "stable"; spike: boolean; level: "low" | "medium" | "high" } {
  if (candles.length < 20) {
    return { trend: "stable", spike: false, level: "medium" };
  }
  
  const recentCandles = candles.slice(-20);
  const volumes = recentCandles.map(c => c.volume);
  const avgVolume = volumes.reduce((a, b) => a + b, 0) / volumes.length;
  const currentVolume = volumes[volumes.length - 1];
  
  // Определяем тренд объемов
  let trend: "increasing" | "decreasing" | "stable" = "stable";
  const recentVolumes = volumes.slice(-10);
  const olderVolumes = volumes.slice(-20, -10);
  
  if (recentVolumes.length > 0 && olderVolumes.length > 0) {
    const recentAvg = recentVolumes.reduce((a, b) => a + b, 0) / recentVolumes.length;
    const olderAvg = olderVolumes.reduce((a, b) => a + b, 0) / olderVolumes.length;
    
    if (recentAvg > olderAvg * 1.2) {
      trend = "increasing";
    } else if (recentAvg < olderAvg * 0.8) {
      trend = "decreasing";
    }
  }
  
  // Проверяем всплеск объемов
  const spike = currentVolume > avgVolume * 2;
  
  // Определяем уровень объемов
  const maxVolume = Math.max(...volumes);
  const volumeLevel = maxVolume > avgVolume * 1.5 ? "high" : maxVolume > avgVolume * 1.2 ? "medium" : "low";
  
  return { trend, spike, level: volumeLevel };
}

/**
 * Технический анализ
 */
export async function technicalAnalysis(candles: Candle[], symbol: string): Promise<TechnicalAnalysis> {
  const settings = getCoinSettings(symbol).technical;
  
  // Расчет уровней поддержки и сопротивления
  const { support, resistance } = calculateSupportResistance(candles);
  
  // Определение тренда
  const trendData = determineTrend(candles, settings.ema_period_fast, settings.ema_period_slow);
  
  // Расчет индикаторов
  const closes = candles.map(c => c.close);
  const rsiValues = rsi(closes, 14);
  const macdValues = macd(closes, 12, 26, 9);
  const emaFastValues = ema(closes, settings.ema_period_fast);
  const emaSlowValues = ema(closes, settings.ema_period_slow);
  const sma20Values = ema(closes, settings.sma_period_20);
  const sma50Values = ema(closes, settings.sma_period_50);
  
  const rsiValue = rsiValues[rsiValues.length - 1];
  const macdValue = {
    signal: macdValues.signal[macdValues.signal.length - 1],
    histogram: macdValues.histogram[macdValues.histogram.length - 1]
  };
  const ema_fast = emaFastValues[emaFastValues.length - 1];
  const ema_slow = emaSlowValues[emaSlowValues.length - 1];
  const sma_20 = sma20Values[sma20Values.length - 1];
  const sma_50 = sma50Values[sma50Values.length - 1];
  
  // Анализ объемов
  const volumeAnalysis = analyzeVolume(candles);
  
  // Обнаружение фигур технического анализа (упрощенно)
  const chart_patterns: string[] = [];
  
  // Пример: голова и плечи
  if (candles.length >= 30) {
    const recent = candles.slice(-30);
    const middle = recent[Math.floor(recent.length / 2)];
    const left = recent[Math.floor(recent.length / 4)];
    const right = recent[Math.floor(recent.length * 3 / 4)];
    
    if (middle.high > left.high && middle.high > right.high && 
        left.high > right.high && Math.abs(left.high - right.high) < left.high * 0.05) {
      chart_patterns.push("Head and Shoulders");
    }
  }
  
  return {
    support,
    resistance,
    trend: trendData.trend,
    trend_strength: trendData.strength,
    chart_patterns,
    indicators: {
      rsi: rsiValue || 50,
      macd: macdValue,
      ema_fast: ema_fast || closes[closes.length - 1],
      ema_slow: ema_slow || closes[closes.length - 1],
      sma_20: sma_20 || closes[closes.length - 1],
      sma_50: sma_50 || closes[closes.length - 1]
    },
    volume_analysis: {
      volume_trend: volumeAnalysis.trend,
      volume_spike: volumeAnalysis.spike,
      volume_level: volumeAnalysis.level
    }
  };
}

/**
 * Фундаментальный анализ
 */
export async function fundamentalAnalysis(env: Env, symbol: string): Promise<FundamentalAnalysis> {
  try {
    // Получаем последние новости и анализ
    const prompt = `
    Проанализируй текущую ситуацию для монеты ${symbol}. 
    Ответь в формате JSON со следующими полями:
    - sentiment: "positive", "neutral" или "negative"
    - news_impact: число от 0 до 1 (0 = нет новостей, 1 = сильное влияние)
    - market_regime: "bull", "bear" или "sideways"
    - liquidity: "low", "medium" или "high"
    - volatility: "low", "medium" или "high"
    
    Учитывай:
    1. Последние новости в криптопространстве
    2. Общее настроение рынка
    3. Волатильность монеты
    4. Рыночные циклы
    5. Ликвидность рынка
    
    Пример ответа:
    {
      "sentiment": "positive",
      "news_impact": 0.3,
      "market_regime": "bull",
      "liquidity": "medium",
      "volatility": "medium"
    }
    `;

    const response = await groqChat(env, [
      { role: "system", content: "Ты - эксперт по криптовалютам. Анализируй рынок и давай объективные оценки." },
      { role: "user", content: prompt }
    ], { json: true });

    const result = parseJsonObject<FundamentalAnalysis>(response);
    return result || {
      sentiment: "neutral",
      news_impact: 0.5,
      market_regime: "sideways",
      liquidity: "medium",
      volatility: "medium"
    };
  } catch (error) {
    console.error("Ошибка фундаментального анализа:", error);
    return {
      sentiment: "neutral",
      news_impact: 0.5,
      market_regime: "sideways",
      liquidity: "medium",
      volatility: "medium"
    };
  }
}

/**
 * Анализ рыночных условий
 */
function analyzeMarketConditions(candles: Candle[]): MarketConditions {
  const currentCandle = candles[candles.length - 1];
  const now = new Date();
  const hour = now.getUTCHours();
  
  // Определяем время суток
  let time_of_day: "asian" | "european" | "american" | "weekend";
  if (hour >= 22 || hour < 8) {
    time_of_day = "asian";
  } else if (hour >= 8 && hour < 16) {
    time_of_day = "european";
  } else if (hour >= 16 && hour < 22) {
    time_of_day = "american";
  } else {
    time_of_day = "weekend";
  }
  
  // Определяем общий тренд на основе BTC
  const overall_trend: "bull" | "bear" | "sideways" = "sideways"; // В реальной реализации здесь анализ BTC
  
  // Рассчитываем волатильность
  const volatility = calculateVolatility(candles);
  
  // Оцениваем ликвидность на основе объема
  const liquidity = calculateLiquidity(candles);
  
  return {
    overall_trend,
    volatility_level: volatility,
    liquidity_level: liquidity,
    time_of_day
  };
}

/**
 * Расчет волатильности
 */
function calculateVolatility(candles: Candle[]): number {
  if (candles.length < 20) return 0.5;
  
  const recentCandles = candles.slice(-20);
  const returns = [];
  
  for (let i = 1; i < recentCandles.length; i++) {
    const returnRate = (recentCandles[i].close - recentCandles[i-1].close) / recentCandles[i-1].close;
    returns.push(Math.abs(returnRate));
  }
  
  const avgReturn = returns.reduce((a, b) => a + b, 0) / returns.length;
  return Math.min(1, Math.max(0, avgReturn * 50));
}

/**
 * Расчет ликвидности
 */
function calculateLiquidity(candles: Candle[]): number {
  if (candles.length < 20) return 0.5;
  
  const recentCandles = candles.slice(-20);
  const volumes = recentCandles.map(c => c.volume);
  const avgVolume = volumes.reduce((a, b) => a + b, 0) / volumes.length;
  
  // Нормализуем до диапазона 0-1
  return Math.min(1, Math.max(0, avgVolume / 1000000));
}

/**
 * Расчет стоп-лосса и тейк-профита на основе технического и фундаментального анализа
 */
export async function calculateTechnicalTarget(
  env: Env,
  symbol: string,
  entryPrice: number,
  currentPrice: number,
  candles: Candle[],
  config: StrategyConfig
): Promise<{ stop_loss: number; take_profit: number; reasoning: string }> {
  
  try {
    // Получаем настройки для монеты
    const settings = getCoinSettings(symbol);
    const risk = settings.risk;
    const technical = settings.technical;
    
    // Технический анализ
    const ta = await technicalAnalysis(candles, symbol);
    
    // Фундаментальный анализ
    const fa = await fundamentalAnalysis(env, symbol);
    
    // Анализ рыночных условий
    const market = analyzeMarketConditions(candles);
    
    // Расчет стоп-лосса
    let stop_loss: number;
    
    // 1. Стоп-лосс на основе ATR
    const atrSeries = atrEma(candles, 14);
    const atrValue = atrSeries[atrSeries.length - 1];
    
    if (atrValue) {
      const atrStop = currentPrice - (atrValue * technical.atr_multiplier * risk.stop_loss_factor);
      stop_loss = atrStop;
    } else {
      // Резервный вариант на основе процента
      stop_loss = entryPrice - (entryPrice * 0.02 * risk.stop_loss_factor);
    }
    
    // 2. Корректировка стоп-лосса на основе уровней поддержки/сопротивления
    const nearestSupport = ta.support.sort((a, b) => Math.abs(a - currentPrice) - Math.abs(b - currentPrice))[0];
    const nearestResistance = ta.resistance.sort((a, b) => Math.abs(a - currentPrice) - Math.abs(b - currentPrice))[0];
    
    if (nearestSupport && Math.abs(nearestSupport - currentPrice) < currentPrice * 0.05) {
      // Если цена близка к поддержке, ставим стоп чуть ниже
      stop_loss = Math.min(stop_loss, nearestSupport * 0.995);
    }
    
    // Расчет тейк-профита
    let take_profit: number;
    
    // 1. Базовый расчет на основе риска
    const riskDistance = entryPrice - stop_loss;
    const baseRewardRisk = Math.max(risk.min_reward_risk_ratio, Math.min(risk.max_reward_risk_ratio, 2.5));
    const baseRewardDistance = riskDistance * baseRewardRisk;
    
    // 2. Корректировка на основе тренда
    let trendMultiplier = 1.0;
    if (ta.trend === "bullish" && market.overall_trend === "bull") {
      trendMultiplier = 1.3; // В сильном бычьем тренде - агрессивнее
    } else if (ta.trend === "bearish" || market.overall_trend === "bear") {
      trendMultiplier = 0.8; // В медвежьем тренде - консервативнее
    }
    
    // 3. Корректировка на основе фундаментального анализа
    let fundamentalMultiplier = 1.0;
    if (fa.sentiment === "positive" && fa.news_impact > 0.5) {
      fundamentalMultiplier = 1.2;
    } else if (fa.sentiment === "negative" && fa.news_impact > 0.5) {
      fundamentalMultiplier = 0.8;
    }
    
    // 4. Корректировка на волатильность
    let volatilityMultiplier = 1.0;
    if (fa.volatility === "high") {
      volatilityMultiplier = 1.2; // При высокой волатильности - дальше
    } else if (fa.volatility === "low") {
      volatilityMultiplier = 0.9; // При низкой волатильности - ближе
    }
    
    // 5. Корректировка на ликвидность
    let liquidityMultiplier = 1.0;
    if (market.liquidity_level > 0.7) {
      liquidityMultiplier = 1.1; // При высокой ликвидности - дальше
    } else if (market.liquidity_level < 0.3) {
      liquidityMultiplier = 0.9; // При низкой ликвидности - ближе
    }
    
    // Финальный расчет тейк-профита: множитель применяется к расстоянию,
    // а не к цене целиком (иначе +1.2 превращалось в +20 % к цене).
    const finalMultiplier = trendMultiplier * fundamentalMultiplier * volatilityMultiplier * liquidityMultiplier;
    take_profit = entryPrice + baseRewardDistance * finalMultiplier;
    
    // Ограничиваем тейк-профит на основе индикаторов
    if (ta.indicators.rsi > 70 && ta.trend === "bearish") {
      // Если перекупленность и медвежий тренд - консервативнее
      take_profit = Math.min(take_profit, entryPrice + baseRewardDistance * 0.9);
    } else if (ta.indicators.rsi < 30 && ta.trend === "bullish") {
      // Если перепроданность и бычий тренд - агрессивнее
      take_profit = Math.max(take_profit, entryPrice + baseRewardDistance * 1.1);
    }
    
    // Формируем объяснение
    const reasoning = `
    Расчет стоп-лосса и тейк-профита для ${symbol}:
    - Входная цена: ${entryPrice.toFixed(6)}
    - Текущая цена: ${currentPrice.toFixed(6)}
    - Технический тренд: ${ta.trend} (сила: ${ta.trend_strength.toFixed(2)})
    - Уровни поддержки: ${ta.support.map(s => s.toFixed(6)).join(', ')}
    - Уровни сопротивления: ${ta.resistance.map(r => r.toFixed(6)).join(', ')}
    - RSI: ${ta.indicators.rsi.toFixed(2)}
    - MACD: сигнал ${ta.indicators.macd.signal.toFixed(6)}, гистограмма ${ta.indicators.macd.histogram.toFixed(6)}
    - Объемы: ${ta.volume_analysis.volume_trend}, уровень ${ta.volume_analysis.volume_level}
    - Фундаментальный настрой: ${fa.sentiment}
    - Влияние новостей: ${fa.news_impact.toFixed(2)}
    - Рыночный режим: ${fa.market_regime}
    - Ликвидность: ${fa.liquidity}
    - Волатильность: ${fa.volatility}
    - Общий тренд рынка: ${market.overall_trend}
    - Время суток: ${market.time_of_day}
    - Базовое соотношение риск/прибыль: ${baseRewardRisk.toFixed(2)}:1
    - Множитель тренда: ${trendMultiplier.toFixed(2)}
    - Множитель фундаментального анализа: ${fundamentalMultiplier.toFixed(2)}
    - Множитель волатильности: ${volatilityMultiplier.toFixed(2)}
    - Множитель ликвидности: ${liquidityMultiplier.toFixed(2)}
    - Финальное соотношение: ${(baseRewardRisk * finalMultiplier).toFixed(2)}:1
    - Стоп-лосс: ${stop_loss.toFixed(6)}
    - Тейк-профит: ${take_profit.toFixed(6)}
    `;
    
    return {
      stop_loss: Math.round(stop_loss * 1000000) / 1000000,
      take_profit: Math.round(take_profit * 1000000) / 1000000,
      reasoning
    };
    
  } catch (error) {
    console.error("Ошибка расчета технического тейк-профита:", error);
    // В случае ошибки используем стандартный расчет
    const riskDistance = entryPrice * 0.02;
    const stop_loss = entryPrice - riskDistance;
    const take_profit = entryPrice + (riskDistance * 2.5);
    
    return {
      stop_loss,
      take_profit,
      reasoning: "Ошибка расчета, использован стандартный метод"
    };
  }
}

/**
 * Обновление конфигурации с улучшенными настройками
 */
export function enhanceConfigWithDefaults(config: StrategyConfig): StrategyConfig {
  const enhanced = { ...config };
  
  // Устанавливаем улучшенные настройки по умолчанию
  enhanced.exit = {
    ...enhanced.exit,
    doubleExit: {
      ...enhanced.exit.doubleExit,
      adaptiveTarget: {
        enabled: true,
        useTechnicalAnalysis: true,
        baseRewardRisk: 2.5,
        atrMultiplier: 2.0,
        trendInfluence: 0.3,
        volatilityInfluence: 0.2,
        ...enhanced.exit.doubleExit?.adaptiveTarget
      }
    }
  };
  
  return enhanced;
}