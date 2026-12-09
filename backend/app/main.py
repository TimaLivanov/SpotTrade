from __future__ import annotations

import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import select

from app.api.routes import router
from app.config import settings
from app.db.base import SessionLocal, init_db
from app.db.models import Strategy
from app.worker import shutdown_scheduler, start_scheduler

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)

BUILTIN_STRATEGIES = [
    {
        "name": "Trend Following",
        "kind": "ta",
        "description": "EMA cross + RSI filter, ATR-based stop and target. No leverage.",
        "params": {"fast": 12, "slow": 26, "timeframe": "1h"},
    },
    {
        "name": "AI Analyst",
        "kind": "ai",
        "description": "LLM analysis of OHLCV features with JSON signal output. Advisory only — risk engine has final say.",
        "params": {"timeframe": "1h"},
    },
    {
        "name": "Manual Signals",
        "kind": "manual",
        "description": "Signals from Telegram channels or the dashboard. Executed after risk checks.",
        "params": {},
    },
]


async def seed_strategies() -> None:
    async with SessionLocal() as session:
        for item in BUILTIN_STRATEGIES:
            exists = (
                await session.execute(select(Strategy).where(Strategy.name == item["name"]))
            ).scalar_one_or_none()
            if exists is None:
                session.add(Strategy(**item))
        await session.commit()


@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_db()
    await seed_strategies()
    start_scheduler()
    logger.info("%s started (spot only, dry_run=%s)", settings.app_name, settings.dry_run)
    yield
    shutdown_scheduler()
    logger.info("%s stopped", settings.app_name)


app = FastAPI(title=settings.app_name, version="0.1.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.include_router(router)


@app.get("/", tags=["system"])
async def root():
    return {
        "app": settings.app_name,
        "docs": "/docs",
        "api": "/api/v1",
        "spot_only": settings.is_spot_only,
        "dry_run": settings.dry_run,
    }
