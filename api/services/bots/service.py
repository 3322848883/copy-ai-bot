# bots 模块（M3 T3.2：CopyBot CRUD + 跨所错配拦截）
from __future__ import annotations

import logging

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from api.core.errors import ConflictError, NotFoundError, PermissionDenied, ValidationError
from api.models.bot import BotPosition, CopyBot, CopyOrder, PositionSnapshot
from api.models.signal import Strategy
from api.models.user import ApiKey, Identity
from api.services.tradetracker.service import TradeTracker

logger = logging.getLogger("signal-saas.bots")

BOT_STATUSES = ("active", "paused", "stopped")


class BotService:
    """跟单机器人 CRUD：create / update / pause / resume / delete。"""

    def __init__(self, db: AsyncSession) -> None:
        self.db = db

    async def create(
        self,
        *,
        user_id: int,
        strategy_id: int,
        exchange: str,
        api_key_id: int | None = None,
        amount_mode: str = "percent",
        fixed_amount_usdt: float | None = None,
        percent: float | None = 20.0,
        leverage: int = 10,
        leverage_mode: str = "fixed",  # ★ fixed / follow / max
        sync_on_join: str = "new_only",  # ★ new_only / sync_existing
        margin_mode: str = "isolated",  # ★ G07
        max_total_position_usdt: float = 10_000.0,
        margin_budget_mode: str = "none",  # none / fixed / equity_pct
        margin_budget_value: float | None = None,
        paper: bool = False,  # ★ M6 T6.2 沙箱模拟盘
        paper_start_balance: float | None = None,
    ) -> CopyBot:
        # ★ M5 T5.10：订阅拦截（未订阅/已过期禁止建跟单）
        #   豁免：平台合作子账号（sub_account）；邀请码奖励已落为真实订阅
        from api.services.billing.service import BillingService

        sub = await BillingService(self.db).get_active_subscription(user_id)
        if sub is None:
            _ident = await self.db.get(Identity, user_id)
            _exempt = bool(_ident and _ident.identity_type == "sub_account")
            if not _exempt:
                if _ident and _ident.exchange_invite_code and _ident.exchange_invite_status == "pending":
                    raise PermissionDenied("交易所邀请码已提交，请等待管理员复核通过后即可跟单")
                raise PermissionDenied("无有效订阅，请先开通套餐，或绑定交易所邀请码并通过管理员复核")

        # ★ M4 修复（合规）：未确认风险揭示禁止建跟单（前端首次跟单弹窗 + 后端强制）
        from sqlalchemy import select as _select

        from api.models.user import User

        user = await self.db.scalar(_select(User).where(User.id == user_id))
        if user is None or not user.risk_disclosure_accepted:
            raise ValidationError("请先阅读并确认风险揭示后再开启跟单")

        # 校验策略存在且上架
        strategy = await self.db.get(Strategy, strategy_id)
        if strategy is None or strategy.status != "listed":
            raise NotFoundError("策略不存在或未上架")
        # ★ 跟单阀门上移后台管理员：管理员关闭跟单则该策略不可创建跟单机器人
        if not strategy.follow_enabled:
            raise ValidationError("该策略当前未开放跟单，敬请期待")
        # ★ 跨所错配拦截：策略所属交易所 vs 机器人交易所
        if strategy.source_exchange != exchange:
            raise ValidationError(
                f"跨所错配：策略来自 {strategy.source_exchange}，不能绑定到 {exchange} 交易所"
            )
        # ★ 模式A只做公开仓位（2026-08-23）：隐藏仓位的带单员公开渠道无方向
        #   （占比接口无 side、实时持仓接口对 is_hide 返回空），模式A open 信号
        #   回退 long 会反向开仓——技术保护（安全拦截，消息友好化）。
        #   模式B（跟单镜像）方向真实，隐藏带单员不受限。
        if strategy.source == "A":
            from api.models.signal import Trader

            trader = await self.db.get(Trader, strategy.trader_id)
            if trader is not None and trader.hide_position:
                raise ValidationError(
                    "该信号源当前为展示型（可查看历史业绩与画像），实时跟单能力接入后即可开启，敬请期待"
                )
        # API Key 归属校验（★ 模拟盘无需 Key；实盘必须绑定且归属正确）
        if paper:
            if api_key_id is not None:
                api_row = await self.db.get(ApiKey, api_key_id)
                if api_row is None or api_row.user_id != user_id:
                    raise ValidationError("API Key 不存在或不属于当前用户")
        else:
            if api_key_id is None:
                raise ValidationError("实盘跟单必须绑定 API Key；仅模拟盘可以免 Key")
            api_row = await self.db.get(ApiKey, api_key_id)
            if api_row is None or api_row.user_id != user_id:
                raise ValidationError("API Key 不存在或不属于当前用户")
            if api_row.exchange != exchange:
                raise ValidationError(f"API Key 属于 {api_row.exchange}，与所选交易所不符")

        # 同一策略不重复建 bot
        existing = await self.db.scalar(
            select(CopyBot).where(CopyBot.user_id == user_id, CopyBot.strategy_id == strategy_id)
        )
        if existing:
            raise ConflictError("该策略已创建跟单机器人")

        # ★ 订阅权益：不同套餐可同时监控的交易员数量不同，超限硬拦截并提示升级
        from api.services.billing.entitlements import assert_bot_quota

        await assert_bot_quota(self.db, user_id)

        if amount_mode == "fixed" and (not fixed_amount_usdt or fixed_amount_usdt <= 0):
            raise ValidationError("fixed 模式必须提供正数的 fixed_amount_usdt")
        if amount_mode in ("percent", "position_ratio") and (not percent or not 0 < percent <= 100):
            raise ValidationError("percent / position_ratio 模式必须提供 1-100 的兜底比例")
        if amount_mode not in ("fixed", "percent", "position_ratio"):
            raise ValidationError("amount_mode 必须为 fixed / percent / position_ratio")
        if leverage_mode not in ("fixed", "follow", "max"):
            raise ValidationError("leverage_mode 必须为 fixed / follow / max")
        if sync_on_join not in ("new_only", "sync_existing"):
            raise ValidationError("sync_on_join 必须为 new_only / sync_existing")
        if margin_mode not in ("isolated", "cross"):
            raise ValidationError("margin_mode 必须为 isolated / cross")
        if margin_budget_mode not in ("none", "fixed", "equity_pct"):
            raise ValidationError("margin_budget_mode 必须为 none / fixed / equity_pct")
        if margin_budget_mode == "fixed" and (margin_budget_value is None or margin_budget_value <= 0):
            raise ValidationError("固定保证金预算必须为正数")
        if margin_budget_mode == "equity_pct" and (
            margin_budget_value is None or not 0 < margin_budget_value <= 100
        ):
            raise ValidationError("权益百分比预算必须在 0-100 之间")
        # ★ 固定预算 + 固定名义价值：按当前杠杆折算的保证金不能大于预算
        if (
            amount_mode == "fixed"
            and margin_budget_mode == "fixed"
            and fixed_amount_usdt is not None
            and margin_budget_value is not None
            and fixed_amount_usdt / max(int(leverage or 1), 1) > margin_budget_value + 1e-9
        ):
            raise ValidationError("每笔名义价值按当前杠杆所需保证金超过机器人保证金预算")
        if paper_start_balance is not None and paper_start_balance <= 0:
            raise ValidationError("模拟盘初始资金必须为正数")

        bot = CopyBot(
            user_id=user_id,
            strategy_id=strategy_id,
            exchange=exchange,
            api_key_id=api_key_id,
            amount_mode=amount_mode,
            fixed_amount_usdt=fixed_amount_usdt if amount_mode == "fixed" else None,
            percent=percent,
            leverage=leverage,
            leverage_mode=leverage_mode,
            sync_on_join=sync_on_join,
            margin_mode=margin_mode,
            max_total_position_usdt=max_total_position_usdt,
            margin_budget_mode=margin_budget_mode,
            margin_budget_value=(margin_budget_value if margin_budget_mode != "none" else None),
            virtual_locked_usdt=0.0,
            status="active",
            paper=paper,
            paper_start_balance=paper_start_balance or 10_000.0,
        )
        self.db.add(bot)
        await self.db.commit()
        await self.db.refresh(bot)
        # ★ 加入时「同步当前已开仓位」：把交易所现有仓位归属到该机器人（不反向开仓）
        if not paper and sync_on_join == "sync_existing" and api_key_id:
            try:
                from api.services.positionsync.service import PositionSyncService

                await PositionSyncService(self.db).sync_bot(bot)
            except Exception:  # noqa: BLE001 同步失败不影响机器人创建，用户可手动点「立即同步」
                logger.exception("bot %s 加入时同步持仓失败（不影响创建）", bot.id)
        return bot

    async def list(self, user_id: int) -> list[dict]:
        bots = (
            await self.db.execute(select(CopyBot).where(CopyBot.user_id == user_id).order_by(CopyBot.id.desc()))
        ).scalars().all()
        out = []
        for bot in bots:
            strategy = await self.db.get(Strategy, bot.strategy_id)
            tracker = TradeTracker(self.db)
            pnl = await tracker.snapshot_pnl(bot)
            out.append(
                {
                    "id": bot.id,
                    "strategy_id": bot.strategy_id,
                    "strategy_name": strategy.display_name if strategy else "未知策略",
                    "exchange": bot.exchange,
                    "api_key_id": bot.api_key_id,
                    "amount_mode": bot.amount_mode,
                    "fixed_amount_usdt": bot.fixed_amount_usdt,
                    "percent": bot.percent,
                    "leverage": bot.leverage,
                    "leverage_mode": getattr(bot, "leverage_mode", "fixed"),
                    "sync_on_join": getattr(bot, "sync_on_join", "new_only"),
                    "margin_mode": bot.margin_mode,
                    "max_total_position_usdt": bot.max_total_position_usdt,
                    "margin_budget_mode": getattr(bot, "margin_budget_mode", "none"),
                    "margin_budget_value": getattr(bot, "margin_budget_value", None),
                    "virtual_locked_usdt": bot.virtual_locked_usdt,
                    "status": bot.status,
                    "paper": bot.paper,  # ★ M6 T6.2 沙箱模拟盘（list 序列化补漏）
                    "paper_start_balance": bot.paper_start_balance,
                    # ★ 模拟盘可用余额（实盘为 None，由交易所页面查询）
                    "free_balance": await self._paper_free_balance(bot),
                    "pnl": pnl,
                }
            )
        return out

    async def _paper_free_balance(self, bot: CopyBot) -> float | None:
        """模拟盘可用余额；实盘机器人返回 None（余额以交易所为准）。"""
        if not bot.paper:
            return None
        from api.services.paperbroker.service import PaperBroker

        return await PaperBroker(self.db).get_free_balance(bot.id)

    async def update_status(self, user_id: int, bot_id: int, status: str) -> CopyBot:
        if status not in BOT_STATUSES:
            raise ValidationError("status 非法")
        bot = await self.db.get(CopyBot, bot_id)
        if bot is None or bot.user_id != user_id:
            raise NotFoundError("机器人不存在")
        bot.status = status
        await self.db.commit()
        await self.db.refresh(bot)
        return bot

    async def update(
        self,
        user_id: int,
        bot_id: int,
        *,
        percent: float | None = None,
        leverage: int | None = None,
        margin_mode: str | None = None,
        max_total_position_usdt: float | None = None,
        amount_mode: str | None = None,
        fixed_amount_usdt: float | None = None,
        leverage_mode: str | None = None,
        margin_budget_mode: str | None = None,
        margin_budget_value: float | None = None,
    ) -> CopyBot:
        """修改机器人配置（M6 前端补全）：仅允许 active/paused 状态，参数校验与 create 一致。"""
        bot = await self.db.get(CopyBot, bot_id)
        if bot is None or bot.user_id != user_id:
            raise NotFoundError("机器人不存在")

        if amount_mode == "fixed" and (fixed_amount_usdt is None or fixed_amount_usdt <= 0):
            raise ValidationError("fixed 模式必须提供正数的 fixed_amount_usdt")
        if amount_mode in ("percent", "position_ratio") and (percent is None or not 0 < percent <= 100):
            raise ValidationError("percent / position_ratio 模式必须提供 1-100 的兜底比例")
        if amount_mode is not None and amount_mode not in ("fixed", "percent", "position_ratio"):
            raise ValidationError("amount_mode 必须为 fixed / percent / position_ratio")
        if leverage_mode is not None and leverage_mode not in ("fixed", "follow", "max"):
            raise ValidationError("leverage_mode 必须为 fixed / follow / max")
        if margin_mode is not None and margin_mode not in ("isolated", "cross"):
            raise ValidationError("margin_mode 必须为 isolated / cross")
        if leverage is not None and not 1 <= leverage <= 125:
            raise ValidationError("杠杆必须在 1-125 之间")
        if max_total_position_usdt is not None and max_total_position_usdt <= 0:
            raise ValidationError("单笔最大名义价值必须为正数")
        if margin_budget_mode is not None and margin_budget_mode not in ("none", "fixed", "equity_pct"):
            raise ValidationError("margin_budget_mode 必须为 none / fixed / equity_pct")
        _budget_mode = margin_budget_mode if margin_budget_mode is not None else (
            getattr(bot, "margin_budget_mode", "none") or "none"
        )
        _budget_value = (
            margin_budget_value if margin_budget_value is not None
            else getattr(bot, "margin_budget_value", None)
        )
        if _budget_mode == "fixed" and (_budget_value is None or _budget_value <= 0):
            raise ValidationError("固定保证金预算必须为正数")
        if _budget_mode == "equity_pct" and (_budget_value is None or not 0 < _budget_value <= 100):
            raise ValidationError("权益百分比预算必须在 0-100 之间")
        _amount_mode = amount_mode if amount_mode is not None else (bot.amount_mode or "percent")
        _fixed_amount = fixed_amount_usdt if fixed_amount_usdt is not None else bot.fixed_amount_usdt
        _leverage = int(leverage if leverage is not None else (bot.leverage or 1))
        if (
            _amount_mode == "fixed"
            and _budget_mode == "fixed"
            and _fixed_amount is not None
            and _budget_value is not None
            and _fixed_amount / max(_leverage, 1) > _budget_value + 1e-9
        ):
            raise ValidationError("每笔名义价值按当前杠杆所需保证金超过机器人保证金预算")

        if percent is not None:
            bot.percent = percent
        if leverage is not None:
            bot.leverage = leverage
        if margin_mode is not None:
            bot.margin_mode = margin_mode
        if max_total_position_usdt is not None:
            bot.max_total_position_usdt = max_total_position_usdt
        if amount_mode is not None:
            bot.amount_mode = amount_mode
        if fixed_amount_usdt is not None:
            bot.fixed_amount_usdt = fixed_amount_usdt
        if leverage_mode is not None:
            bot.leverage_mode = leverage_mode
        if margin_budget_mode is not None:
            bot.margin_budget_mode = margin_budget_mode
        if margin_budget_value is not None:
            bot.margin_budget_value = margin_budget_value
        if (bot.margin_budget_mode or "none") == "none":
            bot.margin_budget_value = None

        await self.db.commit()
        await self.db.refresh(bot)
        return bot

    async def delete(self, user_id: int, bot_id: int) -> None:
        bot = await self.db.get(CopyBot, bot_id)
        if bot is None or bot.user_id != user_id:
            raise NotFoundError("机器人不存在")
        # ★ 先清子表：copy_orders / position_snapshots 的外键没有 ON DELETE CASCADE，
        #   直接删机器人会触发 ForeignKeyViolation → 500，前端表现为「删除失败」。
        #   与确认弹窗文案一致：删除后持仓快照与历史订单记录一并移除。
        await self.db.execute(delete(CopyOrder).where(CopyOrder.bot_id == bot_id))
        await self.db.execute(delete(PositionSnapshot).where(PositionSnapshot.bot_id == bot_id))
        await self.db.execute(delete(BotPosition).where(BotPosition.bot_id == bot_id))
        await self.db.delete(bot)
        await self.db.commit()

    async def reset_paper(self, user_id: int, bot_id: int, balance: float | None = None) -> dict:
        """重置模拟盘：清空持仓快照与锁定，可指定新的初始资金。"""
        bot = await self.db.get(CopyBot, bot_id)
        if bot is None or bot.user_id != user_id:
            raise NotFoundError("机器人不存在")
        if not bot.paper:
            raise ValidationError("仅模拟盘机器人可以重置")
        if balance is not None:
            if balance <= 0:
                raise ValidationError("初始资金必须为正数")
            bot.paper_start_balance = float(balance)
        await self.db.execute(delete(PositionSnapshot).where(PositionSnapshot.bot_id == bot_id))
        await self.db.execute(delete(BotPosition).where(BotPosition.bot_id == bot_id))
        bot.virtual_locked_usdt = 0.0
        await self.db.commit()
        await self.db.refresh(bot)
        return {
            "id": bot.id,
            "paper_start_balance": bot.paper_start_balance,
            "virtual_locked_usdt": bot.virtual_locked_usdt,
            "free_balance": bot.paper_start_balance,
        }

    async def get_orders(self, user_id: int, bot_id: int, limit: int = 20) -> list[dict]:
        bot = await self.db.get(CopyBot, bot_id)
        if bot is None or bot.user_id != user_id:
            raise NotFoundError("机器人不存在")
        orders = (
            await self.db.execute(
                select(CopyOrder).where(CopyOrder.bot_id == bot_id).order_by(CopyOrder.id.desc()).limit(limit)
            )
        ).scalars().all()
        # ★ 执行透明度：一次查出信号源时间，拼出「信号→任务→委托→成交/失败」时间线
        signal_ids = [o.signal_id for o in orders if o.signal_id]
        signals: dict[int, object] = {}
        if signal_ids:
            from api.models.signal import SourceSignal

            rows = (
                await self.db.execute(select(SourceSignal).where(SourceSignal.id.in_(signal_ids)))
            ).scalars().all()
            signals = {r.id: r for r in rows}
        out = []
        for o in orders:
            sig = signals.get(o.signal_id)
            timeline = [
                {
                    "stage": "signal",
                    "label": "收到交易信号",
                    "at": (getattr(sig, "received_at", None) or o.created_at).isoformat()
                    if (getattr(sig, "received_at", None) or o.created_at) else None,
                    "status": "done",
                    "detail": f"{o.action} {getattr(sig, 'symbol', '')}".strip(),
                },
                {
                    "stage": "task",
                    "label": "生成等待任务" if o.status in ("waiting", "expired", "canceled") else "生成跟单任务",
                    "at": o.created_at.isoformat() if o.created_at else None,
                    "status": "done",
                    "detail": f"委托数量 {o.qty}",
                },
            ]
            # ★ 更优价等待入场：等待单不产生交易所委托，单独给出等待/结束阶段，避免误标为「提交交易所/失败」
            if o.status == "waiting":
                timeline.append(
                    {
                        "stage": "wait",
                        "label": "等待更优价入场",
                        "at": o.created_at.isoformat() if o.created_at else None,
                        "status": "pending",
                        "detail": (
                            f"锚价 {o.anchor_price} / 目标 {o.target_price} · 截止 "
                            f"{o.expires_at.isoformat() if o.expires_at else '—'}"
                            if o.anchor_price is not None
                            else (o.wait_reason or "等待价格回到锚价")
                        ),
                    }
                )
            elif o.status in ("expired", "canceled"):
                ended_at = o.executed_at or o.expires_at or o.created_at
                timeline.append(
                    {
                        "stage": "wait_end",
                        "label": "等待超时" if o.status == "expired" else "等待取消",
                        "at": ended_at.isoformat() if ended_at else None,
                        "status": "pending",
                        "detail": o.fail_reason or o.wait_reason or ("未触发更优价" if o.status == "expired" else "已取消等待"),
                    }
                )
            else:
                timeline.append(
                    {
                        "stage": "order",
                        "label": "提交交易所",
                        "at": (o.executed_at or o.created_at).isoformat() if (o.executed_at or o.created_at) else None,
                        "status": "done" if o.exchange_order_id else ("failed" if o.status == "failed" else "pending"),
                        "detail": o.exchange_order_id or "—",
                    }
                )
                timeline.append(
                    {
                        "stage": "fill" if o.status == "filled" else "error",
                        "label": "成交" if o.status == "filled" else "失败原因",
                        "at": (o.executed_at.isoformat() if o.executed_at else None),
                        "status": "done" if o.status == "filled" else "failed",
                        "detail": (
                            f"成交 {o.filled_qty} @ {o.avg_price}"
                            if o.status == "filled"
                            else (o.fail_reason or o.failure_category or "未成交")
                        ),
                    }
                )
            out.append(
                {
                    "id": o.id,
                    "action": o.action,
                    "qty": o.qty,
                    "filled_qty": o.filled_qty,
                    "avg_price": o.avg_price,
                    "anchor_price": o.anchor_price,
                    "target_price": o.target_price,
                    "expires_at": o.expires_at.isoformat() if o.expires_at else None,
                    "wait_reason": o.wait_reason,
                    "exchange_order_id": o.exchange_order_id,
                    "client_order_id": o.client_order_id,
                    "leverage": o.leverage,
                    "required_margin_usdt": o.required_margin_usdt,
                    "status": o.status,
                    "failure_category": o.failure_category,
                    "fail_reason": o.fail_reason,
                    "latency_ms": o.latency_ms,
                    "created_at": o.created_at.isoformat() if o.created_at else None,
                    "executed_at": o.executed_at.isoformat() if o.executed_at else None,
                    "signal_at": getattr(sig, "received_at", None).isoformat()
                    if getattr(sig, "received_at", None) else None,
                    "symbol": getattr(sig, "symbol", None),
                    "timeline": timeline,
                }
            )
        return out

    async def get_positions(self, user_id: int, bot_id: int) -> list[dict]:
        bot = await self.db.get(CopyBot, bot_id)
        if bot is None or bot.user_id != user_id:
            raise NotFoundError("机器人不存在")
        rows = (
            await self.db.execute(
                select(PositionSnapshot)
                .where(PositionSnapshot.bot_id == bot_id, PositionSnapshot.is_open == True)  # noqa: E712
            )
        ).scalars().all()
        return [
            {
                "symbol": r.symbol,
                "side": r.side,
                "qty": r.qty,
                "entry_price": r.entry_price,
                "mark_price": r.mark_price,
                "unrealized_pnl": r.unrealized_pnl,
                "notional_usdt": r.notional_usdt,
            }
            for r in rows
        ]
