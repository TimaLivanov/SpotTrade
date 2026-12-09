from __future__ import annotations

import logging

from sqlalchemy import select
from sqlalchemy.orm import selectinload

from app.config import settings
from app.db.base import SessionLocal
from app.db.models import Bot, CopyLeader, CopyMirror, ExchangeAccount
from app.engine.models import RiskDecision, TradeSignal
from app.engine.risk import RiskManager
from app.exchanges.gateway import SpotGateway
from app.exchanges.registry import get_gateway
from app.security import decrypt
from app.services.execution import execute_signal, record_event

logger = logging.getLogger(__name__)


async def run_copy_cycle() -> None:
    """Mirror new spot trades from leader accounts to follower bots.

    Requires read-only API keys for the leader. Exchange-native "lead trader"
    private feeds are usually not public, so this uses CCXT my_trades polling.
    """
    async with SessionLocal() as session:
        bots = (
            await session.execute(
                select(Bot)
                .options(selectinload(Bot.account))
                .where(Bot.status == "running", Bot.mode == "copy")
            )
        ).scalars().all()
        if not bots:
            return

        for bot in bots:
            leader = await session.get(CopyLeader, bot.leader_id) if bot.leader_id else None
            if leader is None or not leader.is_active:
                await record_event(session, "Copy bot has no active leader", "warning", bot.id)
                continue

            leader_gateway = None
            try:
                leader_gateway = await SpotGateway(
                    exchange_id=leader.exchange,
                    api_key=decrypt(leader.api_key_enc) or "",
                    api_secret=decrypt(leader.api_secret_enc) or "",
                    password=decrypt(leader.passphrase_enc),
                    is_testnet=False,
                    dry_run=True,  # leader gateway is strictly read-only
                ).connect()
                account = await session.get(ExchangeAccount, bot.exchange_account_id)
                if account is None:
                    await record_event(session, "Follower account missing", "error", bot.id)
                    continue
                follower_gateway = await get_gateway(account)
                risk = RiskManager(session, follower_gateway)

                mirrored = set(
                    (
                        await session.execute(
                            select(CopyMirror.leader_trade_id).where(
                                CopyMirror.leader_id == leader.id
                            )
                        )
                    ).scalars().all()
                )

                for symbol in bot.symbols or settings.symbol_list:
                    try:
                        leader_trades = await leader_gateway.fetch_recent_trades(symbol, limit=50)
                    except Exception as exc:
                        await record_event(
                            session,
                            f"Leader trades unavailable for {symbol}: {type(exc).__name__}",
                            "warning",
                            bot.id,
                        )
                        continue

                    for trade in leader_trades:
                        trade_id = str(trade.get("id") or "")
                        if not trade_id or trade_id in mirrored:
                            continue
                        side = str(trade.get("side", "")).lower()
                        if side not in {"buy", "sell"}:
                            continue
                        price = float(trade.get("price") or 0)
                        if price <= 0:
                            continue

                        signal = TradeSignal(
                            symbol=symbol,
                            side=side,
                            reason=f"Copy {leader.name} trade {trade_id}",
                            strategy="copy_leader",
                            confidence=1.0,
                            entry=price,
                            source="copy",
                            raw={"leader_trade_id": trade_id, "leader_id": leader.id},
                        )
                        decision: RiskDecision = await risk.evaluate(bot, signal)
                        if decision.approved and side == "buy":
                            decision.quote_amount = min(
                                decision.quote_amount, float(leader.copy_amount_quote)
                            )
                        if decision.approved:
                            try:
                                await execute_signal(
                                    session, bot, signal, decision, follower_gateway
                                )
                                status = "mirrored"
                            except Exception as exc:
                                status = f"error: {type(exc).__name__}"
                                await record_event(
                                    session,
                                    f"Copy execution failed {trade_id}: {exc}",
                                    "error",
                                    bot.id,
                                )
                        else:
                            status = f"skipped: {decision.reason}"
                            await record_event(
                                session,
                                f"Copy trade {trade_id} skipped: {decision.reason}",
                                "warning",
                                bot.id,
                            )

                        session.add(
                            CopyMirror(
                                leader_id=leader.id,
                                leader_trade_id=trade_id,
                                bot_id=bot.id,
                                status=status[:100],
                            )
                        )
                        mirrored.add(trade_id)
                        await session.commit()
                await session.commit()
            except Exception as exc:
                await session.rollback()
                await record_event(
                    session,
                    f"Copy cycle error on bot {bot.id}: {type(exc).__name__}: {exc}",
                    "error",
                    bot.id,
                )
                await session.commit()
                logger.exception("Copy cycle failed for bot %s", bot.id)
            finally:
                if leader_gateway is not None:
                    await leader_gateway.close()
