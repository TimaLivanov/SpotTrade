import { atrEma, ema, rsi, macd } from "./indicators";
import type { StrategyConfig, Candle } from "./types";

/**
 * Bulkowski Pattern-Based Exit Logic
 * 
 * This module implements exit strategies based on Tom Bulkowski's pattern research
 * from his books "Encyclopedia of Chart Patterns" and "Trading Classic Chart Patterns"
 */

export interface BulkowskiPattern {
  name: string;
  confidence: number; // 0-1
  patternType: "reversal" | "continuation";
  targetPrice?: number;
  stopPrice?: number;
  description: string;
}

export interface BulkowskiExitLevels {
  stop_loss: number;
  take_profit: number;
  partial_exit?: number;
  trailing_stop?: number;
  reasoning: string;
  patterns: BulkowskiPattern[];
}

/**
 * Bulkowski's measured move calculations for different pattern types
 */
export class BulkowskiPatterns {
  /**
   * Calculate target price based on pattern measurements
   */
  static calculateMeasuredMove(
    entryPrice: number,
    patternHigh: number,
    patternLow: number,
    breakoutPoint: number,
    patternType: "bullish" | "bearish"
  ): number {
    // Bulkowski's measured move formula
    const height = patternHigh - patternLow;
    
    if (patternType === "bullish") {
      // For bullish patterns, add height to breakout point
      return breakoutPoint + height;
    } else {
      // For bearish patterns, subtract height from breakout point
      return breakoutPoint - height;
    }
  }
  
  /**
   * Calculate stop loss based on pattern structure
   */
  static calculatePatternStop(
    patternLow: number,
    patternHigh: number,
    breakoutPoint: number,
    patternType: "bullish" | "bearish",
    atrValue: number,
    atrMultiplier: number = 1.5
  ): number {
    if (patternType === "bullish") {
      // For bullish patterns, stop is below pattern low or breakout point
      const patternStop = patternLow * 0.98; // 2% below pattern low
      const atrStop = breakoutPoint - (atrValue * atrMultiplier);
      return Math.min(patternStop, atrStop);
    } else {
      // For bearish patterns, stop is above pattern high
      const patternStop = patternHigh * 1.02; // 2% above pattern high
      const atrStop = breakoutPoint + (atrValue * atrMultiplier);
      return Math.max(patternStop, atrStop);
    }
  }
}

/**
 * Detect and analyze chart patterns based on Bulkowski's criteria
 */
export function detectBulkowskiPatterns(candles: Candle[]): BulkowskiPattern[] {
  const patterns: BulkowskiPattern[] = [];
  const recentCandles = candles.slice(-100); // Look at last 100 candles
  
  // Head and Shoulders Pattern
  const hsPattern = detectHeadAndShoulders(recentCandles);
  if (hsPattern) patterns.push(hsPattern);
  
  // Double Top/Bottom Pattern
  const doublePattern = detectDoubleTopBottom(recentCandles);
  if (doublePattern) patterns.push(doublePattern);
  
  // Triple Top/Bottom Pattern
  const triplePattern = detectTripleTopBottom(recentCandles);
  if (triplePattern) patterns.push(triplePattern);
  
  // Rounding Top/Bottom Pattern
  const roundingPattern = detectRoundingPattern(recentCandles);
  if (roundingPattern) patterns.push(roundingPattern);
  
  // Flag/Pennant Pattern
  const flagPattern = detectFlagPattern(recentCandles);
  if (flagPattern) patterns.push(flagPattern);
  
  // Wedge Pattern
  const wedgePattern = detectWedgePattern(recentCandles);
  if (wedgePattern) patterns.push(wedgePattern);
  
  return patterns;
}

/**
 * Detect Head and Shoulders pattern
 */
function detectHeadAndShoulders(candles: Candle[]): BulkowskiPattern | null {
  if (candles.length < 50) return null;
  
  // Find potential head and shoulders pattern
  const leftShoulderIdx = Math.floor(candles.length * 0.2);
  const headIdx = Math.floor(candles.length * 0.5);
  const rightShoulderIdx = Math.floor(candles.length * 0.8);
  
  const leftShoulder = candles[leftShoulderIdx];
  const head = candles[headIdx];
  const rightShoulder = candles[rightShoulderIdx];
  
  // Check pattern validity
  if (head.high > leftShoulder.high && head.high > rightShoulder.high &&
      Math.abs(leftShoulder.high - rightShoulder.high) / leftShoulder.high < 0.05) {
    
    const neckline = (leftShoulder.low + rightShoulder.low) / 2;
    const breakoutPoint = candles[candles.length - 1].close;
    
    // Calculate target using Bulkowski's measured move
    const patternHeight = head.high - neckline;
    const targetPrice = neckline + patternHeight;
    
    // Calculate stop
    const stopPrice = Math.min(leftShoulder.low, rightShoulder.low) * 0.98;
    
    return {
      name: "Head and Shoulders",
      confidence: 0.75,
      patternType: "reversal",
      targetPrice,
      stopPrice,
      description: `Head and Shoulders pattern detected with neckline at ${neckline.toFixed(6)}`
    };
  }
  
  return null;
}

/**
 * Detect Double Top/Bottom pattern
 */
function detectDoubleTopBottom(candles: Candle[]): BulkowskiPattern | null {
  if (candles.length < 40) return null;
  
  // Find potential double top/bottom
  const firstPeakIdx = Math.floor(candles.length * 0.3);
  const secondPeakIdx = Math.floor(candles.length * 0.7);
  
  const firstPeak = candles[firstPeakIdx];
  const secondPeak = candles[secondPeakIdx];
  
  // Check if it's a double top or bottom
  const isDoubleTop = firstPeak.high > secondPeak.high && 
                     Math.abs(firstPeak.high - secondPeak.high) / firstPeak.high < 0.03;
  
  const isDoubleBottom = firstPeak.low < secondPeak.low && 
                        Math.abs(firstPeak.low - secondPeak.low) / firstPeak.low < 0.03;
  
  if (isDoubleTop || isDoubleBottom) {
    const neckline = isDoubleTop ? 
      Math.min(firstPeak.low, secondPeak.low) : 
      Math.max(firstPeak.high, secondPeak.high);
    
    const breakoutPoint = candles[candles.length - 1].close;
    
    // Calculate target using Bulkowski's measured move
    const patternHeight = isDoubleTop ? 
      firstPeak.high - neckline : 
      neckline - firstPeak.low;
    
    const targetPrice = isDoubleTop ? 
      neckline - patternHeight : 
      neckline + patternHeight;
    
    // Calculate stop
    const stopPrice = isDoubleTop ? 
      neckline * 1.02 : 
      neckline * 0.98;
    
    return {
      name: isDoubleTop ? "Double Top" : "Double Bottom",
      confidence: 0.70,
      patternType: "reversal",
      targetPrice,
      stopPrice,
      description: `${isDoubleTop ? "Double Top" : "Double Bottom"} pattern detected with neckline at ${neckline.toFixed(6)}`
    };
  }
  
  return null;
}

/**
 * Detect Triple Top/Bottom pattern
 */
function detectTripleTopBottom(candles: Candle[]): BulkowskiPattern | null {
  if (candles.length < 60) return null;
  
  // Find potential triple top/bottom
  const firstPeakIdx = Math.floor(candles.length * 0.25);
  const secondPeakIdx = Math.floor(candles.length * 0.5);
  const thirdPeakIdx = Math.floor(candles.length * 0.75);
  
  const firstPeak = candles[firstPeakIdx];
  const secondPeak = candles[secondPeakIdx];
  const thirdPeak = candles[thirdPeakIdx];
  
  // Check if it's a triple top or bottom
  const isTripleTop = firstPeak.high > secondPeak.high && firstPeak.high > thirdPeak.high &&
                      Math.abs(firstPeak.high - secondPeak.high) / firstPeak.high < 0.03 &&
                      Math.abs(firstPeak.high - thirdPeak.high) / firstPeak.high < 0.03;
  
  const isTripleBottom = firstPeak.low < secondPeak.low && firstPeak.low < thirdPeak.low &&
                         Math.abs(firstPeak.low - secondPeak.low) / firstPeak.low < 0.03 &&
                         Math.abs(firstPeak.low - thirdPeak.low) / firstPeak.low < 0.03;
  
  if (isTripleTop || isTripleBottom) {
    const neckline = isTripleTop ? 
      Math.min(firstPeak.low, secondPeak.low, thirdPeak.low) : 
      Math.max(firstPeak.high, secondPeak.high, thirdPeak.high);
    
    const breakoutPoint = candles[candles.length - 1].close;
    
    // Calculate target using Bulkowski's measured move
    const patternHeight = isTripleTop ? 
      firstPeak.high - neckline : 
      neckline - firstPeak.low;
    
    const targetPrice = isTripleTop ? 
      neckline - patternHeight : 
      neckline + patternHeight;
    
    // Calculate stop
    const stopPrice = isTripleTop ? 
      neckline * 1.02 : 
      neckline * 0.98;
    
    return {
      name: isTripleTop ? "Triple Top" : "Triple Bottom",
      confidence: 0.80,
      patternType: "reversal",
      targetPrice,
      stopPrice,
      description: `${isTripleTop ? "Triple Top" : "Triple Bottom"} pattern detected with neckline at ${neckline.toFixed(6)}`
    };
  }
  
  return null;
}

/**
 * Detect Rounding Top/Bottom pattern
 */
function detectRoundingPattern(candles: Candle[]): BulkowskiPattern | null {
  if (candles.length < 50) return null;
  
  // Look for rounding pattern by checking the curvature
  const recentCandles = candles.slice(-30);
  let isRoundingTop = true;
  let isRoundingBottom = true;
  
  // Check for rounding top (gradual peak formation)
  for (let i = 1; i < recentCandles.length - 1; i++) {
    if (recentCandles[i].high < recentCandles[i-1].high) {
      isRoundingTop = false;
      break;
    }
  }
  
  // Check for rounding bottom (gradual trough formation)
  for (let i = 1; i < recentCandles.length - 1; i++) {
    if (recentCandles[i].low > recentCandles[i-1].low) {
      isRoundingBottom = false;
      break;
    }
  }
  
  if (isRoundingTop || isRoundingBottom) {
    const patternHigh = Math.max(...recentCandles.map(c => c.high));
    const patternLow = Math.min(...recentCandles.map(c => c.low));
    const breakoutPoint = candles[candles.length - 1].close;
    
    // Calculate target
    const targetPrice = isRoundingTop ? 
      patternLow * 0.95 : // 5% below pattern low
      patternHigh * 1.05; // 5% above pattern high
    
    // Calculate stop
    const stopPrice = isRoundingTop ? 
      patternHigh * 1.02 : // 2% above pattern high
      patternLow * 0.98;  // 2% below pattern low
    
    return {
      name: isRoundingTop ? "Rounding Top" : "Rounding Bottom",
      confidence: 0.65,
      patternType: "reversal",
      targetPrice,
      stopPrice,
      description: `${isRoundingTop ? "Rounding Top" : "Rounding Bottom"} pattern detected`
    };
  }
  
  return null;
}

/**
 * Detect Flag/Pennant pattern
 */
function detectFlagPattern(candles: Candle[]): BulkowskiPattern | null {
  if (candles.length < 40) return null;
  
  // Look for flag/pennant pattern (sharp move followed by consolidation)
  const poleEndIdx = Math.floor(candles.length * 0.4);
  const poleStartIdx = Math.floor(candles.length * 0.1);
  
  const poleCandles = candles.slice(poleStartIdx, poleEndIdx);
  const flagCandles = candles.slice(poleEndIdx);
  
  // Check if there was a sharp move (pole)
  const poleHeight = Math.abs(poleCandles[poleCandles.length - 1].close - poleCandles[0].close);
  const poleAvgHeight = poleCandles.reduce((sum, c) => sum + (c.high - c.low), 0) / poleCandles.length;
  
  if (poleHeight > poleAvgHeight * 2) {
    // Check for consolidation (flag)
    const flagVolatility = flagCandles.reduce((sum, c) => sum + (c.high - c.low), 0) / flagCandles.length;
    const isConsolidation = flagVolatility < poleAvgHeight * 0.5;
    
    if (isConsolidation && flagCandles.length > 5) {
      const poleDirection = poleCandles[poleCandles.length - 1].close > poleCandles[0].close ? "bullish" : "bearish";
      const breakoutPoint = candles[candles.length - 1].close;
      
      // Calculate target using measured move
      const targetPrice = BulkowskiPatterns.calculateMeasuredMove(
        poleCandles[0].close,
        poleCandles[poleCandles.length - 1].close,
        poleCandles[0].close,
        breakoutPoint,
        poleDirection
      );
      
      // Calculate stop
      const stopPrice = BulkowskiPatterns.calculatePatternStop(
        Math.min(...poleCandles.map(c => c.low)),
        Math.max(...poleCandles.map(c => c.high)),
        breakoutPoint,
        poleDirection,
        0.001 // Placeholder ATR value
      );
      
      return {
        name: poleDirection === "bullish" ? "Bull Flag" : "Bear Flag",
        confidence: 0.70,
        patternType: "continuation",
        targetPrice,
        stopPrice,
        description: `${poleDirection === "bullish" ? "Bull" : "Bear"} Flag pattern detected`
      };
    }
  }
  
  return null;
}

/**
 * Detect Wedge pattern
 */
function detectWedgePattern(candles: Candle[]): BulkowskiPattern | null {
  if (candles.length < 50) return null;
  
  // Look for wedge pattern (converging trendlines)
  const wedgeStartIdx = Math.floor(candles.length * 0.2);
  const wedgeEndIdx = candles.length - 1;
  
  const wedgeCandles = candles.slice(wedgeStartIdx, wedgeEndIdx);
  
  // Check for converging trendlines
  const highs = wedgeCandles.map(c => c.high);
  const lows = wedgeCandles.map(c => c.low);
  
  // Calculate trendlines
  const highTrend = calculateTrendLine(highs);
  const lowTrend = calculateTrendLine(lows);
  
  // Check if trendlines are converging
  if (highTrend && lowTrend) {
    const highSlope = highTrend.slope;
    const lowSlope = lowTrend.slope;
    const isConverging = Math.abs(highSlope - lowSlope) > 0.0001;
    
    if (isConverging) {
      const wedgeType = highSlope > lowSlope ? "Rising Wedge" : "Falling Wedge";
      const breakoutPoint = candles[candles.length - 1].close;
      
      // Calculate target
      const patternHeight = Math.abs(highs[highs.length - 1] - lows[lows.length - 1]);
      const targetPrice = wedgeType === "Rising Wedge" ? 
        breakoutPoint - patternHeight : 
        breakoutPoint + patternHeight;
      
      // Calculate stop
      const stopPrice = wedgeType === "Rising Wedge" ? 
        Math.min(...lows) * 0.98 : 
        Math.max(...highs) * 1.02;
      
      return {
        name: wedgeType,
        confidence: 0.65,
        patternType: "reversal",
        targetPrice,
        stopPrice,
        description: `${wedgeType} pattern detected`
      };
    }
  }
  
  return null;
}

/**
 * Helper function to calculate trendline
 */
function calculateTrendLine(values: number[]): { slope: number; intercept: number } | null {
  if (values.length < 2) return null;
  
  const n = values.length;
  const sumX = (n * (n - 1)) / 2;
  const sumY = values.reduce((sum, val) => sum + val, 0);
  const sumXY = values.reduce((sum, val, i) => sum + (i * val), 0);
  const sumX2 = (n * (n - 1) * (2 * n - 1)) / 6;
  
  const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);
  const intercept = (sumY - slope * sumX) / n;
  
  return { slope, intercept };
}

/**
 * Calculate exit levels based on Bulkowski patterns
 */
export function calculateBulkowskiExitLevels(
  candles: Candle[],
  entryPrice: number,
  currentPrice: number,
  config: StrategyConfig
): BulkowskiExitLevels {
  const patterns = detectBulkowskiPatterns(candles);
  
  // Calculate ATR for additional context
  const atrSeries = atrEma(candles, 14);
  const atrValue = atrSeries[atrSeries.length - 1] || 0.001;
  
  let stopLoss = entryPrice - (atrValue * 2); // Default 2x ATR stop
  let takeProfit = entryPrice + (atrValue * 4); // Default 4x ATR target
  let partialExit: number | undefined;
  let trailingStop: number | undefined;
  
  let reasoning = "No significant patterns detected, using standard ATR-based levels";
  
  // If patterns are detected, use them to adjust levels
  if (patterns.length > 0) {
    reasoning = `Detected patterns: ${patterns.map(p => p.name).join(", ")}. Using pattern-based exit levels.`;
    
    // Sort patterns by confidence
    patterns.sort((a, b) => b.confidence - a.confidence);
    
    // Use the most confident pattern
    const primaryPattern = patterns[0];
    
    if (primaryPattern.stopPrice) {
      stopLoss = primaryPattern.stopPrice;
    }
    
    if (primaryPattern.targetPrice) {
      takeProfit = primaryPattern.targetPrice;
    }
    
    // For continuation patterns, set partial exit at 50% of target
    if (primaryPattern.patternType === "continuation") {
      partialExit = entryPrice + (takeProfit - entryPrice) * 0.5;
    }
    
    // Set trailing stop based on pattern type
    if (primaryPattern.patternType === "continuation") {
      trailingStop = currentPrice - (atrValue * 1.5);
    }
  }
  
  // Apply risk management constraints
  const maxStopLoss = entryPrice * 0.12; // Max 12% stop loss
  const minStopLoss = entryPrice * 0.005; // Min 0.5% stop loss
  
  stopLoss = Math.max(minStopLoss, Math.min(maxStopLoss, stopLoss));
  
  // Ensure minimum reward:risk ratio
  const rewardRiskRatio = (takeProfit - entryPrice) / (entryPrice - stopLoss);
  if (rewardRiskRatio < 1.5) {
    takeProfit = entryPrice + (entryPrice - stopLoss) * 1.5;
  }
  
  return {
    stop_loss: stopLoss,
    take_profit: takeProfit,
    partial_exit: partialExit,
    trailing_stop: trailingStop,
    reasoning,
    patterns
  };
}