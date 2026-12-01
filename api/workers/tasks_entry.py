# 更优价等待入场：10s 扫描 waiting 单（过期/失效取消 + 达标成交）。
from __future__ import annotations

import logging

from api.workers.celery_app import celery_app

logger = logging.getLogger("signal-saas.workers.entry")


async def run_entry_sweep(limit: int = 200) -> dict[str, int]:
    """单 DB session 扫描等待单，逐条异常已在 watcher 内隔离。"""
    try:
        from api.db.session import get_session_factory
        from api.services.copyengine.entry_watch import EntryWaitWatcher

        factory = get_session_factory()
        async with factory() as db:
            return await EntryWaitWatcher(db).sweep(limit)
    except Exception as exc:  # noqa: BLE001 beat 任务不抛异常，避免堆积
        logger.warning("entry watch sweep failed: %s", exc)
        return {"waited": 0, "filled": 0, "expired": 0, "canceled": 0, "skip": 0, "failed": 0}


@celery_app.task(name="entry.watch")
def entry_watch() -> dict[str, int]:
    import asyncio

    return asyncio.run(run_entry_sweep())
