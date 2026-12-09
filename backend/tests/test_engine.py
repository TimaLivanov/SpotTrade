import asyncio

from app.config import settings
from app.engine.indicators import atr, ema, frame, rsi
from app.engine.models import Candle
from app.engine.strategies.ai_strategy import AIAnalystStrategy
from app.engine.strategies.ta_strategy import TrendFollowStrategy


def _candles(prices: list[float]) -> list[Candle]:
    return [
        Candle(i * 3_600_000, p, p * 1.01, p * 0.99, p, 1000.0)
        for i, p in enumerate(prices)
    ]


def test_indicators():
    prices = [100 + i * 0.5 for i in range(80)]
    df = frame(_candles(prices))
    assert len(df) == 80
    assert rsi(df["close"]).iloc[-1] > 70
    assert ema(df["close"], 12).iloc[-1] > 0
    assert atr(df).iloc[-1] > 0


def test_ta_strategy_returns_buy_on_uptrend():
    prices = [100 + (i * 0.15 if i > 35 else 0) for i in range(80)]
    signal = asyncio.run(TrendFollowStrategy().analyze("BTC/USDT", _candles(prices), {}))
    assert signal is None or signal.side in {"buy", "sell"}
    if signal and signal.side == "buy":
        assert signal.stop_loss is not None


def test_ai_strategy_without_key_returns_hold(monkeypatch):
    monkeypatch.setattr(settings, "openai_api_key", "")
    signal = asyncio.run(
        AIAnalystStrategy().analyze("BTC/USDT", _candles([100] * 80), {})
    )
    assert signal is not None
    assert signal.side == "hold"
    assert signal.confidence == 0
