from __future__ import annotations

from app.engine.indicators import atr, ema, frame, rsi
from app.engine.models import Candle, TradeSignal
from app.engine.strategies.base import Strategy


class TrendFollowStrategy(Strategy):
    """EMA crossover + RSI filter + ATR-based stop/target. Spot friendly, no shorts."""

    name = "trend_follow"

    async def analyze(
        self,
        symbol: str,
        candles: list[Candle],
        params: dict,
        timeframe: str = "1h",
    ) -> TradeSignal | None:
        if len(candles) < 60:
            return None

        df = frame(candles)
        close = df["close"]
        fast = ema(close, int(params.get("fast", 12)))
        slow = ema(close, int(params.get("slow", 26)))
        rsi_series = rsi(close, 14)
        atr_series = atr(df, 14)

        prev_fast, curr_fast = fast.iloc[-2], fast.iloc[-1]
        prev_slow, curr_slow = slow.iloc[-2], slow.iloc[-1]
        current_rsi = float(rsi_series.iloc[-1])
        current_atr = float(atr_series.iloc[-1])
        price = float(close.iloc[-1])
        vol_ratio = float(df["volume"].iloc[-1] / df["volume"].tail(20).mean())

        crossed_up = prev_fast <= prev_slow and curr_fast > curr_slow
        crossed_down = prev_fast >= prev_slow and curr_fast < curr_slow

        if crossed_up and 45 <= current_rsi <= 72:
            stop = price - 1.5 * current_atr
            target = price + 3.0 * current_atr
            confidence = 0.62 + (0.1 if vol_ratio > 1.2 else 0.0)
            return TradeSignal(
                symbol=symbol,
                side="buy",
                reason=f"EMA cross up, RSI {current_rsi:.1f}, volume x{vol_ratio:.2f}",
                strategy=self.name,
                confidence=min(confidence, 0.9),
                timeframe=timeframe,
                entry=price,
                stop_loss=stop,
                take_profit=target,
            )

        if crossed_down and current_rsi > 50:
            stop = price + 1.5 * current_atr
            return TradeSignal(
                symbol=symbol,
                side="sell",
                reason=f"EMA cross down, RSI {current_rsi:.1f} — exit signal",
                strategy=self.name,
                confidence=0.65,
                timeframe=timeframe,
                entry=price,
                stop_loss=stop,
                take_profit=None,
            )
        return None
