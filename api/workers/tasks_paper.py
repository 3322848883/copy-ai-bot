# 模拟盘 mark_price REST 兜底刷新（WS 实时通道断线时的保险）
from __future__ import annotations

import logging

from api.workers.celery_app import celery_app

logger = logging.getLogger("signal-saas.workers.paper")


async def run_update_marks() -> dict[str, int]:
    """REST 拉取全部模拟盘持仓最新价并刷新 mark_price/未实现盈亏。"""
    from sqlalchemy import select

    from api.db.session import get_session_factory
    from api.models.bot import CopyBot, PositionSnapshot
    from api.services.paperbroker.service import PaperBroker
    from api.services.prices import fetch_futures_prices

    factory = get_session_factory()
    async with factory() as db:
        rows = (
            await db.execute(
                select(PositionSnapshot.symbol, CopyBot.exchange)
                .join(CopyBot, CopyBot.id == PositionSnapshot.bot_id)
                .where(
                    CopyBot.paper == True,  # noqa: E712
                    PositionSnapshot.is_open == True,  # noqa: E712
                )
            )
        ).all()
        # ★ 按交易所分组取价：币安符号（代币化股票等）Gate 没有对应合约，
        #   统一用 Gate 行情会让这些持仓永远没有 mark、浮亏长期冻结。
        by_exchange: dict[str, set[str]] = {}
        for symbol, exchange in rows:
            by_exchange.setdefault((exchange or "gate").lower(), set()).add(symbol)
        if not by_exchange:
            return {"symbols": 0, "updated": 0}
        total_symbols = 0
        total_updated = 0
        for exchange, symbol_set in by_exchange.items():
            symbols = list(symbol_set)
            prices: dict[str, float] = {}
            try:
                from api.services.market.prices import get_prices

                prices = await get_prices(symbols, exchange=exchange)
            except Exception as exc:  # noqa: BLE001 单个交易所失败不影响其他
                logger.warning("paper marks 行情失败 exchange=%s: %s", exchange, exc)
            if not prices and exchange == "gate":
                prices = await fetch_futures_prices(symbols)
            total_symbols += len(symbols)
            total_updated += await PaperBroker(db).update_marks(prices, exchange=exchange)
        return {"symbols": total_symbols, "updated": total_updated}


@celery_app.task(name="paper.update_marks")
def update_marks() -> dict[str, int]:
    import asyncio

    return asyncio.run(run_update_marks())
