# 仓位同步（P0：手动仓位归属 + 立即同步）
# ★ 只读取交易所现有持仓并写入 PositionSnapshot，绝不下单、不做反向开仓。
from __future__ import annotations

import logging

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from api.core.config import get_settings
from api.core.errors import ValidationError
from api.exchange_clients.registry import get_adapter, is_mock, registered_exchanges
from api.models.bot import CopyBot, PositionSnapshot
from api.models.user import ApiKey
from api.services.apikeyvault.service import decrypt_credentials
from api.services.copyengine.service import CopyEngine

logger = logging.getLogger("signal-saas.positionsync")


class PositionSyncService:
    """把交易所当前持仓归属到机器人（加入时同步 / 手动立即同步）。"""

    def __init__(self, db: AsyncSession) -> None:
        self.db = db

    async def sync_bot(self, bot: CopyBot) -> dict:
        if getattr(bot, "paper", False):
            raise ValidationError("模拟盘使用虚拟账本，不支持同步交易所持仓")
        if bot.api_key_id is None:
            raise ValidationError("该机器人未绑定 API Key，无法同步持仓")
        if bot.exchange not in registered_exchanges():
            raise ValidationError(f"{bot.exchange} 实盘适配器未启用，无法同步持仓")
        if is_mock(bot.exchange):
            raise ValidationError(
                f"{bot.exchange} 当前为 mock 模式（APP_ENV={get_settings().app_env}），无法同步真实持仓"
            )
        api_row = await self.db.get(ApiKey, bot.api_key_id)
        if api_row is None or api_row.user_id != bot.user_id or api_row.status != "active":
            raise ValidationError("API 凭据不存在、已停用或归属错误")

        api_key, secret, passphrase = decrypt_credentials(get_settings().vault_key_hex, api_row)
        adapter = get_adapter(bot.exchange)
        remote = await adapter.fetch_positions(api_key, secret, passphrase)

        # 同一 symbol+side 可能返回多行（双向持仓），先合并
        merged: dict[tuple[str, str], dict] = {}
        for pos in remote:
            if pos.qty <= 0:
                continue
            key = (pos.symbol, pos.side)
            cur = merged.get(key)
            if cur is None:
                merged[key] = {
                    "qty": pos.qty,
                    "entry_notional": pos.qty * (pos.entry_price or pos.mark_price or 0),
                    "mark": pos.mark_price or pos.entry_price or 0,
                    "pnl": pos.unrealized_pnl,
                }
            else:
                cur["qty"] += pos.qty
                cur["entry_notional"] += pos.qty * (pos.entry_price or pos.mark_price or 0)
                cur["mark"] = pos.mark_price or cur["mark"]
                cur["pnl"] += pos.unrealized_pnl

        engine = CopyEngine(self.db)
        leverage = max(int(bot.leverage or 1), 1)
        items: list[dict] = []
        for (symbol, side), data in merged.items():
            qty = float(data["qty"])
            entry = float(data["entry_notional"]) / qty if qty > 0 else 0.0
            mark = float(data["mark"]) or entry
            contract = await engine._get_contract(bot.exchange, symbol)
            face = contract.face_value_usdt if contract and contract.face_value_usdt > 0 else 1.0
            notional = qty * face * mark
            unrealized = float(data["pnl"])

            existing = (
                await self.db.execute(
                    select(PositionSnapshot).where(
                        PositionSnapshot.bot_id == bot.id,
                        PositionSnapshot.symbol == symbol,
                        PositionSnapshot.is_open == True,  # noqa: E712
                    )
                )
            ).scalars().first()
            if existing is not None:
                existing.side = side
                existing.qty = qty
                existing.entry_price = entry
                existing.mark_price = mark
                existing.notional_usdt = notional
                existing.unrealized_pnl = unrealized
                existing.face_value = face
            else:
                self.db.add(
                    PositionSnapshot(
                        bot_id=bot.id, symbol=symbol, side=side, qty=qty,
                        entry_price=entry, mark_price=mark, notional_usdt=notional,
                        unrealized_pnl=unrealized, realized_pnl=0.0,
                        face_value=face, is_open=True,
                    )
                )
            items.append(
                {
                    "symbol": symbol, "side": side, "qty": qty,
                    "entry_price": entry, "mark_price": mark,
                    "notional_usdt": round(notional, 2), "unrealized_pnl": unrealized,
                }
            )

        # 交易所已没有的本地持仓 → 关闭（避免幽灵仓位继续占用风控额度）
        remote_keys = set(merged)
        closed = 0
        local_rows = (
            await self.db.execute(
                select(PositionSnapshot).where(
                    PositionSnapshot.bot_id == bot.id,
                    PositionSnapshot.is_open == True,  # noqa: E712
                )
            )
        ).scalars().all()
        for snap in local_rows:
            if (snap.symbol, snap.side) in remote_keys:
                continue
            snap.is_open = False
            snap.qty = 0.0
            snap.notional_usdt = 0.0
            snap.unrealized_pnl = 0.0
            closed += 1

        await self.db.flush()
        open_rows = (
            await self.db.execute(
                select(PositionSnapshot).where(
                    PositionSnapshot.bot_id == bot.id,
                    PositionSnapshot.is_open == True,  # noqa: E712
                )
            )
        ).scalars().all()
        # 锁定保证金 = Σ 名义 / 杠杆（同步后重算，避免重复累加）
        bot.virtual_locked_usdt = round(
            sum((row.notional_usdt or 0.0) / leverage for row in open_rows), 6,
        )
        await self.db.commit()

        logger.info(
            "bot %s position sync: synced=%s closed=%s locked=%s",
            bot.id, len(merged), closed, bot.virtual_locked_usdt,
        )
        return {
            "synced": len(merged),
            "closed": closed,
            "virtual_locked_usdt": bot.virtual_locked_usdt,
            "items": items,
        }
