from __future__ import annotations

import json
import logging

from openai import AsyncOpenAI

from app.config import settings
from app.engine.indicators import atr, ema, frame, rsi
from app.engine.models import Candle, TradeSignal
from app.engine.strategies.base import Strategy

logger = logging.getLogger(__name__)

_SYSTEM_PROMPT = """You are a conservative crypto spot-trading analyst.
You receive numeric market features and must return ONLY a JSON object:
{"action": "buy" | "sell" | "hold", "confidence": 0.0-1.0,
 "stop_loss_pct": number, "take_profit_pct": number, "reason": "short explanation"}
Rules: never recommend leverage, shorting, margin or futures. A "sell" means exit an existing spot
position. Be cautious: prefer "hold" when signals are weak or contradictory. Keep confidence <= 0.85.
The final trade decision is always validated by a separate risk engine."""


class AIAnalystStrategy(Strategy):
    """LLM-based analysis of OHLCV-derived features. Advisory only — risk engine has final say."""

    name = "ai_analyst"
    _client: AsyncOpenAI | None = None

    @classmethod
    def _get_client(cls) -> AsyncOpenAI | None:
        if not settings.openai_api_key:
            return None
        if cls._client is None:
            cls._client = AsyncOpenAI(
                api_key=settings.openai_api_key,
                base_url=settings.openai_base_url,
                timeout=settings.ai_analysis_timeout_seconds,
                max_retries=1,
            )
        return cls._client

    async def analyze(
        self,
        symbol: str,
        candles: list[Candle],
        params: dict,
        timeframe: str = "1h",
    ) -> TradeSignal | None:
        client = self._get_client()
        if client is None:
            return TradeSignal(
                symbol=symbol,
                side="hold",
                reason="OPENAI_API_KEY is not configured",
                strategy=self.name,
                confidence=0.0,
            )
        if len(candles) < 60:
            return None

        df = frame(candles)
        close = df["close"]
        price = float(close.iloc[-1])
        current_rsi = float(rsi(close).iloc[-1])
        current_atr = float(atr(df).iloc[-1])
        fast = float(ema(close, 12).iloc[-1])
        slow = float(ema(close, 26).iloc[-1])
        volume_ratio = float(df["volume"].iloc[-1] / df["volume"].tail(20).mean())
        change_24 = float((price / close.iloc[-24] - 1) * 100) if len(candles) > 24 else 0.0

        features = {
            "symbol": symbol,
            "timeframe": timeframe,
            "price": round(price, 6),
            "rsi_14": round(current_rsi, 2),
            "atr_pct": round(current_atr / price * 100, 3),
            "ema12_vs_ema26_pct": round((fast / slow - 1) * 100, 3),
            "volume_vs_20avg": round(volume_ratio, 2),
            "change_24_candles_pct": round(change_24, 2),
            "last_30_closes": [round(float(x), 6) for x in close.tail(30)],
        }

        try:
            response = await client.chat.completions.create(
                model=params.get("model", settings.openai_model),
                response_format={"type": "json_object"},
                temperature=0.2,
                messages=[
                    {"role": "system", "content": _SYSTEM_PROMPT},
                    {"role": "user", "content": json.dumps(features)},
                ],
            )
            content = response.choices[0].message.content or "{}"
            data = json.loads(content)
        except Exception as exc:  # network, rate limits, malformed JSON
            logger.warning("AI analysis failed for %s: %s", symbol, exc)
            return TradeSignal(
                symbol=symbol,
                side="hold",
                reason=f"AI analysis failed: {type(exc).__name__}",
                strategy=self.name,
                confidence=0.0,
            )

        action = str(data.get("action", "hold")).lower()
        if action not in {"buy", "sell", "hold"}:
            action = "hold"
        confidence = max(0.0, min(float(data.get("confidence") or 0.0), 0.85))
        sl_pct = abs(float(data.get("stop_loss_pct") or 1.5))
        tp_pct = abs(float(data.get("take_profit_pct") or 3.0))
        sl_pct = min(sl_pct, 10.0)
        tp_pct = min(tp_pct, 20.0)

        return TradeSignal(
            symbol=symbol,
            side=action,
            reason=str(data.get("reason", "AI analysis"))[:500],
            strategy=self.name,
            confidence=confidence,
            timeframe=timeframe,
            entry=price,
            stop_loss=price * (1 - sl_pct / 100) if action == "buy" else price * (1 + sl_pct / 100),
            take_profit=price * (1 + tp_pct / 100) if action == "buy" else None,
            raw=features,
        )
