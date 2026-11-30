# 实盘机器人定时持仓同步：刷新交易所浮盈、校准手工平仓、释放预算
from __future__ import annotations

import logging

from api.workers.celery_app import celery_app

logger = logging.getLogger("signal-saas.workers.positions")


async def run_sync_live(limit: int = 100) -> dict[str, int]:
    """逐个同步实盘机器人（串行 + 轻量间隔，避免触发交易所限频）。"""
    import asyncio

    from sqlalchemy import select

    from api.db.session import get_session_factory
    from api.exchange_clients.registry import is_mock, registered_exchanges
    from api.models.bot import CopyBot
    from api.models.user import ApiKey
    from api.services.funding.service import FundingSyncService
    from api.services.positionsync.service import PositionSyncService

    factory = get_session_factory()
    synced = failed = skipped = 0
    async with factory() as db:
        bots = (
            await db.execute(
                select(CopyBot)
                .where(
                    CopyBot.paper == False,  # noqa: E712
                    CopyBot.status == "active",
                    CopyBot.api_key_id.is_not(None),
                )
                .limit(limit)
            )
        ).scalars().all()
        for bot in bots:
            try:
                if bot.exchange not in registered_exchanges() or is_mock(bot.exchange):
                    skipped += 1
                    continue
                await PositionSyncService(db).sync_bot(bot)
                synced += 1
            except Exception as exc:  # noqa: BLE001 单个机器人失败不阻塞其它机器人
                await db.rollback()
                failed += 1
                logger.warning("live position sync failed bot=%s: %s", bot.id, exc)
            await asyncio.sleep(0.2)

        # ★ 资金费分摊：同一 API Key 只拉一次流水，再按各机器人持仓占比分摊
        key_ids = sorted(
            {
                bot.api_key_id
                for bot in bots
                if bot.api_key_id
                and bot.exchange in registered_exchanges()
                and not is_mock(bot.exchange)
            }
        )
        funding_ok = funding_failed = 0
        for key_id in key_ids:
            try:
                api_row = await db.get(ApiKey, key_id)
                if api_row is None:
                    continue
                result = await FundingSyncService(db).sync_api_key(api_row)
                if result.get("status") == "ok":
                    funding_ok += 1
            except Exception as exc:  # noqa: BLE001
                await db.rollback()
                funding_failed += 1
                logger.warning("funding allocation failed api_key=%s: %s", key_id, exc)
    return {
        "synced": synced, "failed": failed, "skipped": skipped,
        "funding_ok": funding_ok, "funding_failed": funding_failed,
    }


@celery_app.task(name="positions.sync_live")
def sync_live_positions() -> dict[str, int]:
    import asyncio

    return asyncio.run(run_sync_live())
