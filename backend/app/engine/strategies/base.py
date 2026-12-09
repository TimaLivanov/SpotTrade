from __future__ import annotations

from abc import ABC, abstractmethod

from app.engine.models import Candle, TradeSignal


class Strategy(ABC):
    name: str = "base"

    @abstractmethod
    async def analyze(
        self,
        symbol: str,
        candles: list[Candle],
        params: dict,
        timeframe: str = "1h",
    ) -> TradeSignal | None:
        """Return a trade signal or None when there is nothing to do."""
