# 手续费定时对账：把按 0.05% 估算的订单替换为交易所实际手续费，并补差
from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone

from api.workers.celery_app import celery_app

logger = logging.getLogger("signal-saas.workers.fees")


async def run_reconcile_fees(limit: int = 200, factory=None) -> dict[str, int]:
    """扫描 fee_estimated=True 的成交订单，回查实际手续费并调整机器人盈亏。"""
    from sqlalchemy import select

    from api.core.config import get_settings
    from api.db.session import get_session_factory
    from api.exchange_clients.registry import get_adapter, is_mock
    from api.models.bot import BotPosition, CopyBot, CopyOrder, PositionSnapshot
    from api.models.signal import SourceSignal
    from api.models.user import ApiKey
    from api.services.apikeyvault.service import decrypt_credentials

    settings = get_settings()
    if factory is None:
        factory = get_session_factory()
    updated = failed = skipped = 0
    async with factory() as db:
        cutoff = datetime.now(timezone.utc) - timedelta(days=7)
        rows = (
            await db.execute(
                select(CopyOrder, CopyBot, SourceSignal, ApiKey)
                .join(CopyBot, CopyBot.id == CopyOrder.bot_id)
                .join(SourceSignal, SourceSignal.id == CopyOrder.signal_id)
                .join(ApiKey, ApiKey.id == CopyBot.api_key_id)
                .where(
                    CopyOrder.status == "filled",
                    CopyOrder.fee_estimated == True,  # noqa: E712
                    CopyOrder.exchange_order_id.is_not(None),
                    CopyOrder.created_at >= cutoff,
                    ApiKey.status == "active",
                )
                .order_by(CopyOrder.id.asc())
                .limit(limit)
            )
        ).all()
        creds: dict[int, tuple[str, str, str]] = {}
        for order, bot, sig, api_row in rows:
            try:
                if is_mock(bot.exchange):
                    skipped += 1
                    continue
                adapter = get_adapter(bot.exchange)
                getter = getattr(adapter, "fetch_order_fee", None)
                if getter is None:
                    skipped += 1
                    continue
                if api_row.id not in creds:
                    creds[api_row.id] = decrypt_credentials(
                        settings.vault_key_hex, api_row
                    )
                key, secret, passphrase = creds[api_row.id]
                actual = await getter(
                    sig.symbol, str(order.exchange_order_id), key, secret, passphrase
                )
                if actual is None:
                    # 成交明细仍未可查：保留估算，下一轮再试
                    skipped += 1
                    continue
                actual = abs(float(actual))
                diff = actual - float(order.fee_usdt or 0.0)
                order.fee_usdt = actual
                order.fee_estimated = False
                if abs(diff) > 1e-9:
                    # 估算时已扣过费用：只需补扣差额（正数=少扣，负数=多扣退回）
                    snap = (
                        await db.execute(
                            select(PositionSnapshot)
                            .where(
                                PositionSnapshot.bot_id == bot.id,
                                PositionSnapshot.symbol == sig.symbol,
                            )
                            .order_by(PositionSnapshot.id.desc())
                            .limit(1)
                        )
                    ).scalars().first()
                    if snap is not None:
                        snap.realized_pnl = float(snap.realized_pnl or 0.0) - diff
                    pos = (
                        await db.execute(
                            select(BotPosition)
                            .where(
                                BotPosition.bot_id == bot.id,
                                BotPosition.symbol == sig.symbol,
                            )
                            .order_by(BotPosition.id.desc())
                            .limit(1)
                        )
                    ).scalars().first()
                    if pos is not None:
                        pos.realized_pnl = float(pos.realized_pnl or 0.0) - diff
                updated += 1
            except Exception as exc:  # noqa: BLE001 单笔失败不影响其它订单
                failed += 1
                logger.warning("fee reconcile failed order=%s: %s", order.id, exc)
            if updated and updated % 50 == 0:
                await db.commit()
        await db.commit()
    return {"updated": updated, "failed": failed, "skipped": skipped}


@celery_app.task(name="fees.reconcile")
def reconcile_fees() -> dict[str, int]:
    import asyncio

    return asyncio.run(run_reconcile_fees())
