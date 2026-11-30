"""机器人级仓位账本（bot_positions）。

同一交易所账户可能被多个跟单机器人共享：账户净持仓无法区分「谁开的仓」，
因此开平仓数量必须以本账本为准，交易所持仓只用于核对与外部仓位告警。
"""
from __future__ import annotations

import logging

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from api.models.bot import BotPosition, CopyBot, PositionSnapshot

logger = logging.getLogger("signal-saas.botledger")

OPEN, CLOSED = "open", "closed"


class BotLedgerService:
    def __init__(self, db: AsyncSession) -> None:
        self.db = db

    async def get_position(
        self, bot_id: int, symbol: str, side: str | None = None
    ) -> BotPosition | None:
        stmt = select(BotPosition).where(
            BotPosition.bot_id == bot_id,
            BotPosition.symbol == symbol,
            BotPosition.status == OPEN,
        )
        if side:
            stmt = stmt.where(BotPosition.side == side)
        return (await self.db.execute(stmt)).scalars().first()

    async def open_positions(self, bot_id: int, symbol: str | None = None) -> list[BotPosition]:
        stmt = select(BotPosition).where(
            BotPosition.bot_id == bot_id, BotPosition.status == OPEN
        )
        if symbol:
            stmt = stmt.where(BotPosition.symbol == symbol)
        return list((await self.db.execute(stmt)).scalars().all())

    async def apply_fill(
        self,
        *,
        bot: CopyBot,
        symbol: str,
        side: str,
        action: str,
        filled_qty: float,
        fill_price: float,
        face: float = 1.0,
        leverage: int = 1,
        fee_usdt: float | None = None,
    ) -> BotPosition | None:
        """按真实成交量更新账本，并同步刷新 PositionSnapshot。

        - open/add：qty 累加，入场价加权平均，margin_usdt 按成交价×数量/当次杠杆累计；
        - reduce/close：按成交量扣减，结算已实现盈亏，并按数量比例释放 margin_usdt；
          减到 0 关闭。释放不按平仓价重算，避免价格波动导致预算额度漂移。
        - 手续费：传入交易所实际费用时按实际扣；取不到（None）按名义额 0.05% 兜底。
        """
        filled_qty = float(filled_qty or 0.0)
        if filled_qty <= 0:
            return None
        px = float(fill_price or 0.0)
        lev = max(int(leverage or 1), 1)
        face = float(face or 1.0)

        row = await self.get_position(bot.id, symbol, side)
        if px <= 0:
            # 成交价缺失时不要凭空结算盈亏：平/减仓按入场价处理（盈亏 0）
            px = float((row.entry_price if row is not None else 0.0) or 0.0)
        # ★ 交易所返回了实际手续费就用实际值；没有则按名义额 0.05% 兜底
        fee = (
            abs(float(fee_usdt))
            if fee_usdt is not None
            else filled_qty * face * px * 0.0005
        )
        realized_delta = 0.0
        if action in ("open", "add"):
            if row is None:
                row = BotPosition(
                    bot_id=bot.id, exchange=bot.exchange, symbol=symbol, side=side,
                    qty=0.0, entry_price=0.0, realized_pnl=0.0, status=OPEN,
                )
                self.db.add(row)
                await self.db.flush()
            new_qty = float(row.qty or 0.0) + filled_qty
            if new_qty > 0 and px > 0:
                row.entry_price = (
                    float(row.entry_price or 0.0) * float(row.qty or 0.0) + px * filled_qty
                ) / new_qty
            row.qty = new_qty
            row.status = OPEN
            # ★ 记录本仓实际占用保证金（成交价/当次实际杠杆）
            margin_delta = filled_qty * face * px / lev
            row.margin_usdt = float(row.margin_usdt or 0.0) + margin_delta
            bot.virtual_locked_usdt = round(
                float(bot.virtual_locked_usdt or 0.0) + margin_delta, 6
            )
            # ★ 开仓手续费立即计入已实现盈亏（负值）
            realized_delta = -fee
            row.realized_pnl = float(row.realized_pnl or 0.0) + realized_delta
        elif action in ("reduce", "close"):
            if row is None:
                logger.warning(
                    "ledger missing on %s: bot=%s %s %s", action, bot.id, symbol, side
                )
                return None
            qty_before = float(row.qty or 0.0)
            cut = min(filled_qty, qty_before)
            sign = 1.0 if row.side == "long" else -1.0
            realized_delta = (px - float(row.entry_price or px)) * cut * face * sign - fee
            row.realized_pnl = float(row.realized_pnl or 0.0) + realized_delta
            row.qty = max(qty_before - cut, 0.0)
            # ★ 按数量比例释放实际占用保证金；不按平仓价重算，避免预算漂移
            release = float(row.margin_usdt or 0.0) * (cut / qty_before) if qty_before > 0 else 0.0
            row.margin_usdt = max(float(row.margin_usdt or 0.0) - release, 0.0)
            bot.virtual_locked_usdt = round(
                max(float(bot.virtual_locked_usdt or 0.0) - release, 0.0), 6
            )
            if row.qty <= 1e-12:
                row.qty = 0.0
                row.margin_usdt = 0.0
                row.status = CLOSED

        await self.db.flush()
        await self._upsert_snapshot(bot, row, px, face, realized_delta)
        return row

    async def adopt_position(
        self,
        *,
        bot: CopyBot,
        symbol: str,
        side: str,
        qty: float,
        entry_price: float,
        mark_price: float,
        face: float = 1.0,
        leverage: int = 1,
    ) -> BotPosition:
        """把交易所已有仓位登记为机器人账本（仅在账户只有该机器人时使用）。"""
        row = await self.get_position(bot.id, symbol, side)
        if row is None:
            row = BotPosition(
                bot_id=bot.id, exchange=bot.exchange, symbol=symbol, side=side,
                qty=0.0, entry_price=0.0, margin_usdt=0.0,
                realized_pnl=0.0, status=OPEN,
            )
            self.db.add(row)
        row.qty = float(qty)
        row.entry_price = float(entry_price or 0.0)
        row.margin_usdt = float(qty) * float(face or 1.0) * float(entry_price or 0.0) / max(
            int(leverage or 1), 1
        )
        row.status = OPEN
        await self.db.flush()
        await self._upsert_snapshot(bot, row, float(mark_price or entry_price or 0.0), face)
        return row

    async def refresh_mark(
        self, *, bot: CopyBot, row: BotPosition, mark_price: float, face: float = 1.0
    ) -> None:
        """仅刷新快照标记价/浮盈，绝不改账本数量与均价。"""
        snap = await self._snapshot(bot.id, row.symbol, row.side)
        if snap is None:
            return
        mark = float(mark_price or 0.0)
        if mark <= 0:
            return
        sign = 1.0 if row.side == "long" else -1.0
        entry = float(row.entry_price or mark)
        snap.mark_price = mark
        snap.qty = float(row.qty)
        snap.entry_price = entry
        snap.notional_usdt = float(row.qty) * face * mark
        snap.face_value = face
        snap.unrealized_pnl = (mark - entry) * float(row.qty) * face * sign

    async def recompute_locked(self, bot: CopyBot, face_resolver) -> float:
        """按账本重算机器人锁定保证金（Σ 每仓实际 margin_usdt）。

        旧数据没有 margin_usdt（迁移前建仓）→ 用 qty×face×entry/当前杠杆兜底。
        """
        lev = max(int(bot.leverage or 1), 1)
        total = 0.0
        for row in await self.open_positions(bot.id):
            margin = float(row.margin_usdt or 0.0)
            if margin <= 0:
                face = await face_resolver(bot.exchange, row.symbol)
                margin = float(row.qty or 0.0) * float(face or 1.0) * float(row.entry_price or 0.0) / lev
            total += margin
        bot.virtual_locked_usdt = round(total, 6)
        return bot.virtual_locked_usdt

    @staticmethod
    async def account_open_margin(db: AsyncSession, api_key_id: int | None) -> float:
        """同一 API Key（同一交易所账户）下所有机器人已占用保证金之和。"""
        if api_key_id is None:
            return 0.0
        val = await db.scalar(
            select(func.coalesce(func.sum(CopyBot.virtual_locked_usdt), 0.0)).where(
                CopyBot.api_key_id == api_key_id,
                CopyBot.paper == False,  # noqa: E712
                CopyBot.status != "stopped",
            )
        )
        return float(val or 0.0)

    @staticmethod
    async def other_live_bot_count(
        db: AsyncSession, api_key_id: int | None, exclude_bot_id: int
    ) -> int:
        if api_key_id is None:
            return 0
        return int(
            await db.scalar(
                select(func.count(CopyBot.id)).where(
                    CopyBot.api_key_id == api_key_id,
                    CopyBot.paper == False,  # noqa: E712
                    CopyBot.status != "stopped",
                    CopyBot.id != exclude_bot_id,
                )
            )
            or 0
        )

    # ── 内部 ──
    async def _snapshot(
        self, bot_id: int, symbol: str, side: str
    ) -> PositionSnapshot | None:
        return (
            await self.db.execute(
                select(PositionSnapshot).where(
                    PositionSnapshot.bot_id == bot_id,
                    PositionSnapshot.symbol == symbol,
                    PositionSnapshot.side == side,
                    PositionSnapshot.is_open == True,  # noqa: E712
                )
            )
        ).scalars().first()

    async def _upsert_snapshot(
        self, bot: CopyBot, row: BotPosition, mark: float, face: float,
        realized_delta: float = 0.0,
    ) -> None:
        """维护快照。realized_pnl 只累计「本快照生命周期」的已实现盈亏，
        避免把 BotPosition 的终身累计值重复写入多个快照导致收益统计翻倍。"""
        snap = await self._snapshot(bot.id, row.symbol, row.side)
        qty = float(row.qty or 0.0)
        if qty <= 1e-12:
            if snap is not None:
                snap.is_open = False
                snap.qty = 0.0
                snap.notional_usdt = 0.0
                snap.unrealized_pnl = 0.0
                snap.realized_pnl = float(snap.realized_pnl or 0.0) + realized_delta
            elif abs(realized_delta) > 1e-12:
                # 快照缺失也要保留已实现盈亏，否则收益统计会漏账
                self.db.add(PositionSnapshot(
                    bot_id=bot.id, symbol=row.symbol, side=row.side, qty=0.0,
                    entry_price=float(row.entry_price or 0.0), mark_price=mark,
                    notional_usdt=0.0, unrealized_pnl=0.0,
                    realized_pnl=realized_delta, face_value=face, is_open=False,
                ))
            return
        entry = float(row.entry_price or mark)
        sign = 1.0 if row.side == "long" else -1.0
        unrealized = (mark - entry) * qty * face * sign if mark > 0 else 0.0
        notional = qty * face * (mark if mark > 0 else entry)
        if snap is None:
            snap = PositionSnapshot(
                bot_id=bot.id, symbol=row.symbol, side=row.side, qty=qty,
                entry_price=entry, mark_price=mark or entry,
                notional_usdt=notional, unrealized_pnl=unrealized,
                realized_pnl=realized_delta, face_value=face, is_open=True,
            )
            self.db.add(snap)
        else:
            snap.qty = qty
            snap.entry_price = entry
            snap.mark_price = mark or entry
            snap.notional_usdt = notional
            snap.unrealized_pnl = unrealized
            snap.realized_pnl = float(snap.realized_pnl or 0.0) + realized_delta
            snap.face_value = face
            snap.is_open = True
