from __future__ import annotations

import logging

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.interval import IntervalTrigger

from app.config import settings
from app.engine.orchestrator import run_engine_cycle
from app.services.copy_trading import run_copy_cycle

logger = logging.getLogger(__name__)

scheduler = AsyncIOScheduler()


async def _engine_job() -> None:
    try:
        await run_engine_cycle()
    except Exception as exc:
        logger.exception("Scheduled engine cycle failed: %s", exc)


async def _copy_job() -> None:
    try:
        await run_copy_cycle()
    except Exception as exc:
        logger.exception("Scheduled copy cycle failed: %s", exc)


def start_scheduler() -> None:
    if scheduler.running:
        return
    scheduler.add_job(
        _engine_job,
        IntervalTrigger(seconds=max(settings.scan_interval_seconds, 10)),
        id="engine-cycle",
        replace_existing=True,
        max_instances=1,
        coalesce=True,
    )
    scheduler.add_job(
        _copy_job,
        IntervalTrigger(seconds=max(settings.scan_interval_seconds, 30)),
        id="copy-cycle",
        replace_existing=True,
        max_instances=1,
        coalesce=True,
    )
    scheduler.start()
    logger.info("Scheduler started (spot-only, dry_run=%s)", settings.dry_run)


def shutdown_scheduler() -> None:
    if scheduler.running:
        scheduler.shutdown(wait=False)
