from __future__ import annotations

import logging
from datetime import datetime, timedelta

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.db.models import Bot, Position, Trade
from app.engine.models import RiskDecision, TradeSignal
from app.exchanges.gateway import SpotGateway

logger = logging.getLogger(__name__)


class RiskManager:
    """Final gate before any order. Enforces spot-only sizing and exposure limits."""

    def __init__(self, session: AsyncSession, gateway: SpotGateway) -> None:
        self.session = session
        self.gateway = gateway

    async def evaluate(self, bot: Bot, signal: TradeSignal) -> RiskDecision:
        if not signal.actionable:
            return RiskDecision(False, f"Signal is not actionable ({signal.side})")
        if signal.raw.get("leverage_detected") or signal.raw.get("leverage"):
            return RiskDecision(False, "Leverage signals are rejected in spot mode")
        if bot.symbols and signal.symbol not in bot.symbols:
            return RiskDecision(False, f"{signal.symbol} is not in bot symbol list")

        config = bot.config or {}
        min_confidence = float(config.get("min_confidence", settings.min_confidence))
        if signal.confidence < min_confidence:
            return RiskDecision(
                False, f"Confidence {signal.confidence:.2f} < {min_confidence:.2f}"
            )

        positions = (
            await self.session.execute(
                select(Position).where(
                    Position.exchange_account_id == bot.exchange_account_id,
                    Position.amount > 0,
                )
            )
        ).scalars().all()
        position_by_symbol = {p.symbol: p for p in positions}
        max_open = int(config.get("max_open_trades", settings.max_open_trades))

        free_quote = await self.gateway.refresh_balance()
        demo_equity = float(config.get("demo_equity", 1000.0))
        equity = free_quote if free_quote > 0 else demo_equity

        # Daily loss limit ( UTC day )
        day_start = datetime.utcnow().replace(hour=0, minute=0, second=0, microsecond=0)
        daily_pnl = (
            await self.session.execute(
                select(func.coalesce(func.sum(Trade.pnl), 0.0)).where(
                    Trade.exchange_account_id == bot.exchange_account_id,
                    Trade.created_at >= day_start - timedelta(seconds=1),
                )
            )
        ).scalar_one()
        loss_limit = equity * float(config.get("daily_loss_limit_pct", settings.daily_loss_limit_pct)) / 100
        if float(daily_pnl) <= -loss_limit:
            return RiskDecision(False, f"Daily loss limit reached ({float(daily_pnl):.2f})")

        if signal.side == "sell":
            position = position_by_symbol.get(signal.symbol)
            if position is None or position.amount <= 0:
                return RiskDecision(False, "No spot position to sell")
            return RiskDecision(
                True,
                "Closing spot position",
                base_amount=float(position.amount),
                stop_loss=signal.stop_loss,
                take_profit=signal.take_profit,
            )

        if len(positions) >= max_open:
            return RiskDecision(False, f"Max open positions reached ({max_open})")

        entry = signal.entry or await self.gateway.ticker_price(signal.symbol)
        if signal.stop_loss and entry:
            stop_distance = abs(entry - signal.stop_loss) / entry
        else:
            stop_distance = 0.02
        stop_distance = max(0.005, min(stop_distance, 0.2))

        risk_pct = float(config.get("risk_per_trade_pct", settings.default_risk_per_trade_pct))
        max_position_pct = float(
            config.get("max_position_quote_pct", settings.max_position_quote_pct)
        )
        risk_amount = equity * risk_pct / 100
        quote_by_risk = risk_amount / stop_distance
        quote_cap = equity * max_position_pct / 100
        available = free_quote if free_quote > 0 else quote_cap
        quote_amount = min(quote_by_risk, quote_cap, available)

        if quote_amount < 10:
            return RiskDecision(False, f"Position size too small ({quote_amount:.2f} quote)")

        return RiskDecision(
            True,
            f"Risk {risk_pct:.2f}% | size {quote_amount:.2f} quote | stop {stop_distance * 100:.2f}%",
            quote_amount=quote_amount,
            stop_loss=signal.stop_loss,
            take_profit=signal.take_profit,
        )
