from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass
class Candle:
    timestamp: int
    open: float
    high: float
    low: float
    close: float
    volume: float

    @classmethod
    def from_row(cls, row: list[Any]) -> "Candle":
        return cls(
            timestamp=int(row[0]),
            open=float(row[1]),
            high=float(row[2]),
            low=float(row[3]),
            close=float(row[4]),
            volume=float(row[5]),
        )


@dataclass
class TradeSignal:
    symbol: str
    side: str  # buy | sell | hold
    reason: str
    strategy: str
    confidence: float
    timeframe: str = "1h"
    entry: float | None = None
    stop_loss: float | None = None
    take_profit: float | None = None
    source: str = "engine"
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def actionable(self) -> bool:
        return self.side in {"buy", "sell"} and self.confidence > 0


@dataclass
class RiskDecision:
    approved: bool
    reason: str
    quote_amount: float = 0.0
    base_amount: float = 0.0
    stop_loss: float | None = None
    take_profit: float | None = None
