from __future__ import annotations

import logging
from dataclasses import asdict

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import Bot, EventLog, ExchangeAccount, Position, Signal, Trade
from app.engine.models import RiskDecision, TradeSignal
from app.exchanges.gateway import SpotGateway
from app.exchanges.registry import get_gateway

logger = logging.getLogger(__name__)


async def record_event(
    session: AsyncSession, message: str, level: str = "info", bot_id: int | None = None
) -> None:
    session.add(EventLog(level=level, message=message[:1000], bot_id=bot_id))


async def execute_signal(
    session: AsyncSession,
    bot: Bot,
    signal: TradeSignal,
    decision: RiskDecision,
    gateway: SpotGateway | None = None,
) -> Trade:
    """Execute an approved signal on the spot market and update local position state."""
    if gateway is None:
        account = await session.get(ExchangeAccount, bot.exchange_account_id)
        if account is None:
            raise RuntimeError(f"Exchange account {bot.exchange_account_id} is missing")
        gateway = await get_gateway(account)

    if signal.side == "buy":
        order = await gateway.create_market_buy(signal.symbol, decision.quote_amount)
    else:
        order = await gateway.create_market_sell(signal.symbol, decision.base_amount)

    price = float(order.get("price") or signal.entry or 0.0)
    amount = float(order.get("amount") or 0.0)
    if price <= 0 or amount <= 0:
        raise RuntimeError(f"Invalid order fill for {signal.symbol}: price={price} amount={amount}")

    status = "filled" if order.get("status") in {"filled", "closed"} else "new"
    pnl: float | None = None

    result = await session.execute(
        select(Position).where(
            Position.exchange_account_id == bot.exchange_account_id,
            Position.symbol == signal.symbol,
        )
    )
    position = result.scalar_one_or_none()

    if signal.side == "buy":
        if position is None:
            position = Position(
                exchange_account_id=bot.exchange_account_id,
                bot_id=bot.id,
                symbol=signal.symbol,
                amount=0.0,
                avg_price=0.0,
            )
            session.add(position)
        old_amount = float(position.amount)
        total = old_amount + amount
        position.avg_price = (
            (old_amount * float(position.avg_price) + amount * price) / total if total else price
        )
        position.amount = total
    else:
        if position is None:
            raise RuntimeError(f"Position missing for {signal.symbol} on sell")
        closed = min(amount, float(position.amount))
        pnl = (price - float(position.avg_price)) * closed
        position.amount = max(0.0, float(position.amount) - closed)
        amount = closed

    signal_row = Signal(
        bot_id=bot.id,
        source=signal.source,
        raw_text=f"{signal.strategy}: {signal.reason}"[:2000],
        parsed=asdict(signal),
        status="executed",
    )
    session.add(signal_row)
    await session.flush()

    trade = Trade(
        bot_id=bot.id,
        signal_id=signal_row.id,
        exchange_account_id=bot.exchange_account_id,
        symbol=signal.symbol,
        side=signal.side,
        amount=amount,
        price=price,
        status=status,
        exchange_order_id=str(order.get("id")) if order.get("id") else None,
        is_dry_run=bool((order.get("info") or {}).get("dry_run") or gateway.dry_run),
        pnl=pnl,
        reason=signal.reason[:500],
    )
    session.add(trade)
    await record_event(
        session,
        f"{'DRY ' if trade.is_dry_run else ''}{signal.side.upper()} {amount:.6f} {signal.symbol} @ {price:.6f} — {signal.reason}",
        bot_id=bot.id,
    )
    await session.commit()
    logger.info("Executed %s %s for bot %s", signal.side, signal.symbol, bot.id)
    return trade
