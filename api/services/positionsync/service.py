# 仓位同步（P0：手动仓位归属 + 立即同步）
# ★ 只读取交易所现有持仓并核对机器人账本，绝不下单、不做反向开仓。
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
from api.services.botledger.service import CLOSED, BotLedgerService
from api.services.copyengine.service import CopyEngine

logger = logging.getLogger("signal-saas.positionsync")


class PositionSyncService:
    """把交易所当前持仓归属到机器人（加入时同步 / 手动立即同步）。

    ★ 同一交易账户可能被多个机器人共享：交易所只返回账户级净持仓，无法区分归属。
      因此同步不再「按账户持仓覆盖每个机器人」，而是：
      - 机器人已有账本 → 只核对 + 刷新标记价，差额标记为未归属；
      - 机器人无账本但账户只有它 → 自动建账本；
      - 机器人无账本且账户还有其它机器人 → 暂停并提示人工校准。
    """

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
        merged = self._merge(remote)

        ledger = BotLedgerService(self.db)
        engine = CopyEngine(self.db)
        rows = await ledger.open_positions(bot.id)
        if not rows:
            return await self._bootstrap(bot, merged, ledger, engine)
        return await self._reconcile(bot, merged, rows, ledger, engine)

    # ── 无账本：初始化 / 暂停 ──
    async def _bootstrap(self, bot: CopyBot, merged: dict, ledger: BotLedgerService, engine: CopyEngine) -> dict:
        if not merged:
            closed = await self._close_snapshots(bot, set())
            await self.db.commit()
            return {
                "synced": 0, "closed": closed, "unattributed": [],
                "message": "账户与机器人账本均无持仓",
            }
        items = [
            {"symbol": s, "side": sd, "qty": round(v["qty"], 8), "entry_price": v["entry"]}
            for (s, sd), v in merged.items()
        ]
        others = await BotLedgerService.other_live_bot_count(self.db, bot.api_key_id, bot.id)
        if others > 0:
            # 同账户还有其它机器人：无法判断已有仓位归属，暂停并要求人工校准
            bot.status = "paused"
            await self.db.commit()
            try:
                from api.services.notification.service import NotificationService

                await NotificationService(self.db).push(
                    bot.user_id,
                    "bot_ledger_conflict",
                    "跟单机器人已暂停：共享账户持仓无法自动归属",
                    (
                        f"该交易账户同时被 {others + 1} 个跟单机器人使用，账户已有持仓无法判断属于哪个策略。"
                        f"机器人 #{bot.id} 已暂停跟单，请平掉冲突仓位或改用一个账户只跟一个策略后重新启用。"
                    ),
                )
            except Exception:  # noqa: BLE001 站内通知失败不影响同步结果
                logger.exception("bot %s ledger conflict notification failed", bot.id)
            logger.warning(
                "bot %s sync blocked: shared api_key with %s other bots, positions unattributed",
                bot.id, others,
            )
            return {
                "synced": 0, "closed": 0, "paused": True, "unattributed": items,
                "message": (
                    f"该交易账户同时被 {others + 1} 个机器人使用，无法自动归属已有持仓，"
                    "机器人已暂停；建议一个账户只跟一个策略，或人工校准后重新启用"
                ),
            }

        # 账户只有该机器人：把交易所持仓登记为机器人账本
        lev = max(int(bot.leverage or 1), 1)
        for (symbol, side), data in merged.items():
            face = await self._face(engine, bot.exchange, symbol)
            await ledger.adopt_position(
                bot=bot, symbol=symbol, side=side, qty=data["qty"],
                entry_price=data["entry"], mark_price=data["mark"],
                face=face, leverage=lev,
            )
        await ledger.recompute_locked(bot, lambda ex, sym: self._face(engine, ex, sym))
        await self.db.commit()
        logger.info("bot %s ledger bootstrapped: %s positions", bot.id, len(merged))
        return {
            "synced": len(merged), "closed": 0, "adopted": True, "unattributed": [],
            "virtual_locked_usdt": bot.virtual_locked_usdt, "items": items,
            "message": f"已把账户现有 {len(merged)} 个持仓登记为该机器人的仓位",
        }

    # ── 有账本：核对 ──
    async def _reconcile(
        self, bot: CopyBot, merged: dict, rows: list, ledger: BotLedgerService, engine: CopyEngine
    ) -> dict:
        unattributed: list[dict] = []
        ledger_closed: list[tuple[str, str]] = []
        keep: set[tuple[str, str]] = set()
        for row in rows:
            key = (row.symbol, row.side)
            data = merged.get(key)
            face = await self._face(engine, bot.exchange, row.symbol)
            if data is None:
                # ★ 交易所该方向已无持仓（手工平仓/强平）：按本机器人自己的数量与
                #   最近标记价结算已实现盈亏，关闭账本并释放预算。多个机器人共用
                #   账户时也只结算自己的部分，不会把别人的盈亏算进来。
                ledger_qty = float(row.qty or 0.0)
                snap = (
                    await self.db.execute(
                        select(PositionSnapshot).where(
                            PositionSnapshot.bot_id == bot.id,
                            PositionSnapshot.symbol == row.symbol,
                            PositionSnapshot.side == row.side,
                            PositionSnapshot.is_open == True,  # noqa: E712
                        ).limit(1)
                    )
                ).scalars().first()
                close_px = float(snap.mark_price if snap else 0.0) or float(row.entry_price or 0.0)
                await ledger.apply_fill(
                    bot=bot, symbol=row.symbol, side=row.side, action="close",
                    filled_qty=ledger_qty, fill_price=close_px, face=face,
                    leverage=max(int(bot.leverage or 1), 1),
                )
                row.status = CLOSED
                ledger_closed.append(key)
                unattributed.append({
                    "symbol": row.symbol, "side": row.side, "reason": "exchange_missing",
                    "action": "ledger_closed",
                    "ledger_qty": round(ledger_qty, 8), "exchange_qty": 0.0,
                    "settle_price": round(close_px, 8),
                })
                continue
            keep.add(key)
            # 只刷新标记价/浮盈；账本数量与均价是唯一真相，绝不按账户持仓覆盖
            await ledger.refresh_mark(
                bot=bot, row=row, mark_price=float(data["mark"] or 0.0), face=face,
            )
            if abs(float(data["qty"]) - float(row.qty or 0.0)) > 1e-6:
                unattributed.append({
                    "symbol": row.symbol, "side": row.side, "reason": "qty_mismatch",
                    "ledger_qty": round(float(row.qty or 0.0), 8),
                    "exchange_qty": round(float(data["qty"]), 8),
                })
        for (symbol, side), data in merged.items():
            if (symbol, side) not in keep:
                unattributed.append({
                    "symbol": symbol, "side": side, "reason": "unowned",
                    "ledger_qty": 0.0, "exchange_qty": round(float(data["qty"]), 8),
                })
        # 关闭账本后按剩余仓位重算锁定保证金（释放已平仓部分的预算）
        if ledger_closed:
            await ledger.recompute_locked(bot, lambda ex, sym: self._face(engine, ex, sym))
        # 账本已不存在的本地快照 → 关闭（避免幽灵仓位继续占用风控额度）
        closed = await self._close_snapshots(bot, keep)
        await self.db.commit()
        if ledger_closed:
            try:
                from api.services.notification.service import NotificationService

                symbols = "、".join(f"{s}:{sd}" for s, sd in ledger_closed)
                await NotificationService(self.db).push(
                    bot.user_id,
                    "bot_position_closed",
                    "检测到交易所持仓已不存在，已自动校准账本",
                    (
                        f"机器人 #{bot.id} 的 {symbols} 在交易所已无持仓，"
                        "系统已按最近标记价结算该机器人自己的已实现盈亏，并关闭账本、释放保证金预算。"
                        "若为手工平仓，实际成交价可能略有差异。"
                    ),
                )
            except Exception:  # noqa: BLE001 通知失败不影响同步
                logger.exception("bot %s auto-close notification failed", bot.id)
        if unattributed:
            logger.warning(
                "bot %s sync mismatch (%s items): %s", bot.id, len(unattributed), unattributed
            )
        return {
            "synced": len(rows), "closed": closed, "ledger_closed": len(ledger_closed),
            "unattributed": unattributed,
            "virtual_locked_usdt": bot.virtual_locked_usdt,
            "message": (
                f"账本核对完成：{len(rows) - len(ledger_closed)} 个机器人仓位"
                + (f"，{len(ledger_closed)} 个已无交易所持仓并自动关闭" if ledger_closed else "")
                + (f"，{len(unattributed)} 项未归属/不一致" if unattributed else "")
            ),
        }

    # ── 内部 ──
    @staticmethod
    def _merge(remote: list) -> dict[tuple[str, str], dict]:
        """按 symbol+side 合并交易所持仓（双向持仓可能返回多行）。"""
        merged: dict[tuple[str, str], dict] = {}
        for pos in remote:
            if pos.qty <= 0:
                continue
            symbol = (pos.symbol or "").replace("_", "").upper()
            key = (symbol, pos.side)
            cur = merged.get(key)
            if cur is None:
                merged[key] = {
                    "qty": float(pos.qty),
                    "entry_notional": float(pos.qty) * float(pos.entry_price or pos.mark_price or 0),
                    "mark": float(pos.mark_price or pos.entry_price or 0),
                    "pnl": float(pos.unrealized_pnl or 0.0),
                }
            else:
                cur["qty"] += float(pos.qty)
                cur["entry_notional"] += float(pos.qty) * float(pos.entry_price or pos.mark_price or 0)
                cur["mark"] = float(pos.mark_price or cur["mark"])
                cur["pnl"] += float(pos.unrealized_pnl or 0.0)
        for value in merged.values():
            qty = float(value["qty"])
            value["entry"] = float(value["entry_notional"]) / qty if qty > 0 else 0.0
        return merged
    async def _close_snapshots(self, bot: CopyBot, keep: set[tuple[str, str]]) -> int:
        rows = (
            await self.db.execute(
                select(PositionSnapshot).where(
                    PositionSnapshot.bot_id == bot.id,
                    PositionSnapshot.is_open == True,  # noqa: E712
                )
            )
        ).scalars().all()
        closed = 0
        for snap in rows:
            if (snap.symbol, snap.side) in keep:
                continue
            snap.is_open = False
            snap.qty = 0.0
            snap.notional_usdt = 0.0
            snap.unrealized_pnl = 0.0
            closed += 1
        return closed

    @staticmethod
    async def _face(engine: CopyEngine, exchange: str, symbol: str) -> float:
        contract = await engine._get_contract(exchange, symbol)
        if contract is not None and contract.face_value_usdt > 0:
            return float(contract.face_value_usdt)
        return 1.0
