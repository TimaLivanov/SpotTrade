from __future__ import annotations

import logging

from sqlalchemy import select
from sqlalchemy.orm import selectinload

from app.config import settings
from app.db.base import SessionLocal
from app.db.models import Bot, Strategy
from app.engine.models import Candle, TradeSignal
from app.engine.risk import RiskManager
from app.engine.strategies.ai_strategy import AIAnalystStrategy
from app.engine.strategies.ta_strategy import TrendFollowStrategy
from app.exchanges.registry import get_gateway
from app.services.execution import execute_signal, record_event

logger = logging.getLogger(__name__)


async def run_engine_cycle() -> None:
    """Scan running AI / auto-signal bots once and execute approved signals."""
    async with SessionLocal() as session:
        bots = (
            await session.execute(
                select(Bot)
                .options(selectinload(Bot.account))
                .where(
                    Bot.status == "running",
                    Bot.mode.in_(["ai", "signal"]),
                )
            )
        ).scalars().all()

        for bot in bots:
            if bot.mode == "signal" and not (bot.config or {}).get("auto_signals"):
                continue  # signal bots react to incoming signals via POST /signals
            try:
                strategy_row = (
                    await session.get(Strategy, bot.strategy_id) if bot.strategy_id else None
                )
                if strategy_row and not strategy_row.is_active:
                    continue

                use_ai = bot.mode == "ai" or (strategy_row and strategy_row.kind == "ai")
                strategy = AIAnalystStrategy() if use_ai else TrendFollowStrategy()
                params = dict(strategy_row.params) if strategy_row else {}
                timeframe = str(params.pop("timeframe", "1h"))
                gateway = await get_gateway(bot.account)
                risk = RiskManager(session, gateway)

                for symbol in bot.symbols or settings.symbol_list:
                    try:
                        candles = [
                            Candle.from_row(row)
                            for row in await gateway.fetch_ohlcv(symbol, timeframe, 200)
                        ]
                        signal: TradeSignal | None = await strategy.analyze(
                            symbol, candles, params, timeframe
                        )
                        if signal is None:
                            continue
                        decision = await risk.evaluate(bot, signal)
                        if decision.approved:
                            await execute_signal(session, bot, signal, decision, gateway)
                        else:
                            await record_event(
                                session,
                                f"Rejected {symbol} ({signal.strategy}): {decision.reason}",
                                "warning",
                                bot.id,
                            )
                    except Exception as exc:
                        await record_event(
                            session,
                            f"Scan error {symbol}: {type(exc).__name__}: {exc}",
                            "error",
                            bot.id,
                        )
                        logger.exception("Engine scan failed for %s / %s", bot.id, symbol)
                await session.commit()
            except Exception as exc:
                await session.rollback()
                await record_event(
                    session,
                    f"Engine error on bot {bot.id}: {type(exc).__name__}: {exc}",
                    "error",
                    bot.id,
                )
                await session.commit()
                logger.exception("Engine cycle failed for bot %s", bot.id)
