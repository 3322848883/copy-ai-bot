"""交易所订单对账：修复响应丢失或进程中断造成的本地状态不一致。"""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone

from sqlalchemy import select

from api.core.config import get_settings
from api.exchange_clients.registry import get_adapter
from api.models.bot import CopyBot, CopyOrder
from api.models.signal import SourceSignal
from api.models.user import ApiKey
from api.services.apikeyvault.service import decrypt_credentials
from api.services.copyengine.service import CopyEngine
from api.services.executor.service import ExecResult
from api.workers.celery_app import celery_app

logger = logging.getLogger("signal-saas.order-reconcile")


@celery_app.task(name="order.reconcile_uncertain")
def reconcile_uncertain_orders() -> str:
    return asyncio.run(_reconcile_uncertain_orders())


async def _reconcile_uncertain_orders() -> str:
    from api.db.session import get_engine, get_session_factory

    factory = get_session_factory()
    checked = repaired = 0
    cutoff = datetime.now(timezone.utc) - timedelta(hours=24)
    try:
        async with factory() as db:
            rows = (
                await db.execute(
                    select(CopyOrder)
                    .join(CopyBot, CopyBot.id == CopyOrder.bot_id)
                    .where(
                        CopyBot.paper.is_(False),
                        CopyOrder.client_order_id.is_not(None),
                        CopyOrder.status.in_(("pending", "failed")),
                        CopyOrder.created_at >= cutoff,
                    )
                    .order_by(CopyOrder.id.asc())
                    .limit(200)
                )
            ).scalars().all()
            engine = CopyEngine(db)
            for order in rows:
                checked += 1
                try:
                    bot = await db.get(CopyBot, order.bot_id)
                    sig = await db.get(SourceSignal, order.signal_id)
                    api_row = await db.get(ApiKey, bot.api_key_id) if bot else None
                    if not bot or not sig or not api_row or api_row.status != "active":
                        continue
                    api_key, api_secret, passphrase = decrypt_credentials(
                        get_settings().vault_key_hex, api_row
                    )
                    adapter = get_adapter(bot.exchange)
                    lookup_id = order.exchange_order_id or order.client_order_id
                    # ★ OKX / Bitget 查单同样需要 passphrase；旧实现重复查询两次，
                    #   第二次漏传 passphrase，导致这两家对账恒失败。
                    result = await adapter.fetch_order(
                        lookup_id, api_key, api_secret,
                        symbol=sig.symbol, passphrase=passphrase,
                    )
                    if result is None:
                        continue
                    if result.status == "filled" and result.filled_qty > 0:
                        order.status = "filled"
                        order.filled_qty = result.filled_qty
                        order.avg_price = result.avg_price if result.avg_price > 0 else None
                        order.exchange_order_id = result.order_id or order.exchange_order_id
                        order.failure_category = None
                        order.fail_reason = None
                        order.executed_at = datetime.now(timezone.utc)
                        # ★ 保证金与仓位统一由机器人账本按成交量记账（此处不再手工加锁定量，
                        #   否则同一笔成交会被重复计入）
                        pos_side = None
                        if order.action in ("reduce", "close"):
                            from api.services.botledger.service import BotLedgerService

                            _ledger = BotLedgerService(db)
                            _wanted = "long" if (sig.side or "long") == "long" else "short"
                            _row = await _ledger.get_position(bot.id, sig.symbol, _wanted)
                            if _row is None:
                                _rows = await _ledger.open_positions(bot.id, sig.symbol)
                                _row = _rows[0] if len(_rows) == 1 else None
                            pos_side = _row.side if _row is not None else _wanted
                        await engine._sync_position(
                            bot,
                            sig,
                            ExecResult(
                                True,
                                order_id=result.order_id,
                                filled_qty=result.filled_qty,
                                avg_price=result.avg_price,
                            ),
                            leverage=order.leverage,
                            pos_side=pos_side,
                        )
                        await db.commit()
                        await CopyEngine._push_order_update(bot, sig, order)
                        repaired += 1
                    elif result.status == "cancelled" and order.status == "pending":
                        order.status = "failed"
                        order.failure_category = "other"
                        order.fail_reason = "交易所对账确认：订单未成交并已撤销"
                        order.exchange_order_id = result.order_id or order.exchange_order_id
                        await db.commit()
                        await CopyEngine._push_order_update(bot, sig, order)
                        repaired += 1
                except Exception:  # noqa: BLE001 单笔失败不影响其他用户订单
                    await db.rollback()
                    logger.exception("order reconcile failed: copy_order=%s", order.id)
    finally:
        await get_engine().dispose()
    return f"checked={checked}, repaired={repaired}"
