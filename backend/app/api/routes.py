from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.db.base import get_session
from app.db.models import Bot, CopyLeader, ExchangeAccount, Position, Signal, Strategy, Trade
from app.engine.models import TradeSignal
from app.engine.risk import RiskManager
from app.exchanges.gateway import SpotOnlyError
from app.exchanges.registry import get_gateway, invalidate
from app.schemas import (
    BotCreate,
    BotOut,
    CopyLeaderCreate,
    CopyLeaderOut,
    EventLogOut,
    ExchangeAccountCreate,
    ExchangeAccountOut,
    HealthOut,
    ParsedSignal,
    PortfolioSummary,
    PositionOut,
    SignalCreate,
    SignalParseRequest,
    StrategyCreate,
    StrategyOut,
    TradeOut,
)
from app.security import encrypt, require_api_key
from app.services.execution import execute_signal, record_event
from app.signals.parser import parse_signal

router = APIRouter(prefix="/api/v1")
SessionDep = Annotated[AsyncSession, Depends(get_session)]
Protected = Annotated[None, Depends(require_api_key)]


@router.get("/health", response_model=HealthOut, tags=["system"])
async def health() -> HealthOut:
    return HealthOut(
        status="ok",
        app=settings.app_name,
        spot_only=settings.is_spot_only,
        dry_run=settings.dry_run,
        exchanges=settings.exchange_list,
    )


# --- Exchange accounts -----------------------------------------------------

@router.get("/exchanges", response_model=list[ExchangeAccountOut], tags=["exchanges"])
async def list_exchanges(_: Protected, session: SessionDep):
    rows = (await session.execute(select(ExchangeAccount))).scalars().all()
    return rows


@router.post(
    "/exchanges",
    response_model=ExchangeAccountOut,
    status_code=status.HTTP_201_CREATED,
    tags=["exchanges"],
)
async def add_exchange(_: Protected, payload: ExchangeAccountCreate, session: SessionDep):
    if payload.exchange not in settings.exchange_list:
        raise HTTPException(400, f"Only {settings.exchange_list} are supported")
    row = ExchangeAccount(
        name=payload.name,
        exchange=payload.exchange,
        api_key_enc=encrypt(payload.api_key) or "",
        api_secret_enc=encrypt(payload.api_secret) or "",
        passphrase_enc=encrypt(payload.passphrase),
        is_testnet=payload.is_testnet,
    )
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return row


@router.delete("/exchanges/{account_id}", status_code=status.HTTP_204_NO_CONTENT, tags=["exchanges"])
async def delete_exchange(_: Protected, account_id: int, session: SessionDep):
    row = await session.get(ExchangeAccount, account_id)
    if row is None:
        raise HTTPException(404, "Exchange account not found")
    invalidate(account_id)
    await session.delete(row)
    await session.commit()


# --- Strategies ------------------------------------------------------------

@router.get("/strategies", response_model=list[StrategyOut], tags=["strategies"])
async def list_strategies(_: Protected, session: SessionDep):
    return (await session.execute(select(Strategy))).scalars().all()


@router.post(
    "/strategies",
    response_model=StrategyOut,
    status_code=status.HTTP_201_CREATED,
    tags=["strategies"],
)
async def create_strategy(_: Protected, payload: StrategyCreate, session: SessionDep):
    existing = (await session.execute(select(Strategy).where(Strategy.name == payload.name))).scalar_one_or_none()
    if existing:
        raise HTTPException(409, "Strategy with this name already exists")
    row = Strategy(**payload.model_dump())
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return row


@router.patch("/strategies/{strategy_id}", response_model=StrategyOut, tags=["strategies"])
async def toggle_strategy(_: Protected, strategy_id: int, is_active: bool, session: SessionDep):
    row = await session.get(Strategy, strategy_id)
    if row is None:
        raise HTTPException(404, "Strategy not found")
    row.is_active = is_active
    await session.commit()
    await session.refresh(row)
    return row


# --- Copy leaders ----------------------------------------------------------

@router.get("/leaders", response_model=list[CopyLeaderOut], tags=["copy"])
async def list_leaders(_: Protected, session: SessionDep):
    return (await session.execute(select(CopyLeader))).scalars().all()


@router.post(
    "/leaders",
    response_model=CopyLeaderOut,
    status_code=status.HTTP_201_CREATED,
    tags=["copy"],
)
async def add_leader(_: Protected, payload: CopyLeaderCreate, session: SessionDep):
    if payload.exchange not in settings.exchange_list:
        raise HTTPException(400, f"Only {settings.exchange_list} are supported")
    row = CopyLeader(
        name=payload.name,
        exchange=payload.exchange,
        api_key_enc=encrypt(payload.api_key) or "",
        api_secret_enc=encrypt(payload.api_secret) or "",
        passphrase_enc=encrypt(payload.passphrase),
        copy_amount_quote=payload.copy_amount_quote,
        max_positions=payload.max_positions,
    )
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return row


# --- Bots ------------------------------------------------------------------

@router.get("/bots", response_model=list[BotOut], tags=["bots"])
async def list_bots(_: Protected, session: SessionDep):
    return (await session.execute(select(Bot))).scalars().all()


@router.post("/bots", response_model=BotOut, status_code=status.HTTP_201_CREATED, tags=["bots"])
async def create_bot(_: Protected, payload: BotCreate, session: SessionDep):
    account = await session.get(ExchangeAccount, payload.exchange_account_id)
    if account is None or not account.is_active:
        raise HTTPException(400, "Exchange account not found or inactive")
    if payload.mode not in {"signal", "copy", "ai"}:
        raise HTTPException(400, "Invalid bot mode")
    if payload.mode == "ai" and payload.strategy_id is None:
        strategy = (await session.execute(select(Strategy).where(Strategy.name == "AI Analyst"))).scalar_one_or_none()
        if strategy:
            payload.strategy_id = strategy.id
    if payload.mode == "copy" and payload.leader_id is None:
        raise HTTPException(400, "Copy bots require leader_id")

    row = Bot(**payload.model_dump())
    session.add(row)
    await session.commit()
    await session.refresh(row)
    await record_event(session, f"Bot '{row.name}' created ({row.mode})", bot_id=row.id)
    await session.commit()
    return row


async def _set_bot_status(bot_id: int, session: AsyncSession, target: str) -> Bot:
    bot = await session.get(Bot, bot_id)
    if bot is None:
        raise HTTPException(404, "Bot not found")
    if target == "running":
        try:
            account = await session.get(ExchangeAccount, bot.exchange_account_id)
            if account is None:
                raise HTTPException(400, "Exchange account not found")
            await get_gateway(account)
        except HTTPException:
            raise
        except SpotOnlyError as exc:
            raise HTTPException(400, str(exc)) from exc
        except Exception as exc:
            raise HTTPException(400, f"Cannot connect to exchange: {type(exc).__name__}: {exc}") from exc
    bot.status = target
    await session.commit()
    await session.refresh(bot)
    await record_event(session, f"Bot '{bot.name}' {target}", bot_id=bot.id)
    await session.commit()
    return bot


@router.post("/bots/{bot_id}/start", response_model=BotOut, tags=["bots"])
async def start_bot(_: Protected, bot_id: int, session: SessionDep):
    return await _set_bot_status(bot_id, session, "running")


@router.post("/bots/{bot_id}/stop", response_model=BotOut, tags=["bots"])
async def stop_bot(_: Protected, bot_id: int, session: SessionDep):
    return await _set_bot_status(bot_id, session, "stopped")


@router.delete("/bots/{bot_id}", status_code=status.HTTP_204_NO_CONTENT, tags=["bots"])
async def delete_bot(_: Protected, bot_id: int, session: SessionDep):
    bot = await session.get(Bot, bot_id)
    if bot is None:
        raise HTTPException(404, "Bot not found")
    await session.delete(bot)
    await session.commit()


# --- Signals ---------------------------------------------------------------

@router.post("/signals/parse", response_model=dict, tags=["signals"])
async def parse_endpoint(_: Protected, payload: SignalParseRequest):
    parsed = parse_signal(payload.text)
    return {"raw": payload.text, "parsed": parsed.model_dump()}


@router.post("/signals", response_model=dict, tags=["signals"])
async def ingest_signal(_: Protected, payload: SignalCreate, session: SessionDep):
    if not payload.text and not payload.parsed:
        raise HTTPException(400, "text or parsed is required")
    parsed = (
        parse_signal(payload.text)
        if payload.text
        else ParsedSignal(**payload.parsed)
        if payload.parsed
        else None
    )

    signal_row = Signal(
        bot_id=payload.bot_id,
        source=payload.source,
        raw_text=payload.text,
        parsed=parsed.model_dump() if parsed else payload.parsed,
        status="pending",
    )
    session.add(signal_row)
    await session.flush()

    bot = await session.get(Bot, payload.bot_id) if payload.bot_id else None
    if bot is None:
        bot = (
            await session.execute(
                select(Bot).where(Bot.status == "running", Bot.mode == "signal")
            )
        ).scalar_one_or_none()

    if bot is None or bot.mode != "signal" or bot.status != "running":
        signal_row.status = "rejected"
        signal_row.error = "No running signal bot selected"
        await session.commit()
        return {"signal_id": signal_row.id, "status": "rejected", "error": signal_row.error}

    if parsed is None or not parsed.valid:
        signal_row.status = "rejected"
        signal_row.error = "; ".join(parsed.warnings) if parsed else "Unparseable signal"
        await session.commit()
        return {"signal_id": signal_row.id, "status": "rejected", "error": signal_row.error}

    trade_signal = TradeSignal(
        symbol=parsed.symbol or "",
        side=parsed.side or "hold",
        reason=(payload.text or "")[:300],
        strategy="telegram_signal",
        confidence=parsed.confidence or 0.8,
        entry=parsed.entry,
        stop_loss=parsed.stop_loss,
        take_profit=parsed.take_profits[0] if parsed.take_profits else None,
        source="telegram",
        raw={"leverage_detected": parsed.leverage_detected},
    )
    try:
        account = await session.get(ExchangeAccount, bot.exchange_account_id)
        if account is None:
            raise RuntimeError("Exchange account not found")
        gateway = await get_gateway(account)
        decision = await RiskManager(session, gateway).evaluate(bot, trade_signal)
        if not decision.approved:
            signal_row.status = "rejected"
            signal_row.error = decision.reason
            await session.commit()
            return {"signal_id": signal_row.id, "status": "rejected", "error": decision.reason}
        trade = await execute_signal(session, bot, trade_signal, decision, gateway)
        signal_row.status = "executed"
        parsed_dict = dict(signal_row.parsed or {})
        parsed_dict["trade_id"] = trade.id
        signal_row.parsed = parsed_dict
        await session.commit()
        return {"signal_id": signal_row.id, "status": "executed", "trade_id": trade.id}
    except Exception as exc:
        signal_row.status = "error"
        signal_row.error = f"{type(exc).__name__}: {exc}"
        await session.commit()
        return {"signal_id": signal_row.id, "status": "error", "error": signal_row.error}


# --- Read-only views -------------------------------------------------------

@router.get("/trades", response_model=list[TradeOut], tags=["portfolio"])
async def list_trades(_: Protected, session: SessionDep, limit: int = Query(100, ge=1, le=1000)):
    rows = (
        await session.execute(select(Trade).order_by(Trade.created_at.desc()).limit(limit))
    ).scalars().all()
    return rows


@router.get("/positions", response_model=list[PositionOut], tags=["portfolio"])
async def list_positions(_: Protected, session: SessionDep):
    return (await session.execute(select(Position).where(Position.amount > 0))).scalars().all()


@router.get("/logs", response_model=list[EventLogOut], tags=["portfolio"])
async def list_logs(_: Protected, session: SessionDep, limit: int = Query(50, ge=1, le=500)):
    return (
        await session.execute(select(EventLog).order_by(EventLog.created_at.desc()).limit(limit))
    ).scalars().all()


@router.get("/portfolio", response_model=PortfolioSummary, tags=["portfolio"])
async def portfolio(_: Protected, session: SessionDep):
    trades = (await session.execute(select(Trade))).scalars().all()
    positions = (await session.execute(select(Position).where(Position.amount > 0))).scalars().all()
    bots = (await session.execute(select(Bot))).scalars().all()
    closed = [t for t in trades if t.pnl is not None]
    wins = [t for t in closed if (t.pnl or 0) > 0]
    return PortfolioSummary(
        dry_run=settings.dry_run,
        open_positions=len(positions),
        total_trades=len(trades),
        winning_trades=len(wins),
        realized_pnl=round(sum(float(t.pnl or 0) for t in closed), 4),
        win_rate=round(len(wins) / len(closed) * 100, 1) if closed else 0.0,
        bot_count=len(bots),
        running_bots=sum(1 for b in bots if b.status == "running"),
    )
