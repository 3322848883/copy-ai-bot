# CopyEngine（M3 T3.2/T3.3：机器人匹配 + G03 action 路由 + 执行链）
from __future__ import annotations

import logging
import hashlib
from datetime import datetime, timezone
from decimal import ROUND_FLOOR, Decimal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from api.core.config import get_settings
from api.core.errors import ValidationError
from api.exchange_clients.registry import get_adapter
from api.models.bot import CopyBot, CopyOrder, PositionSnapshot
from api.models.exchange import ContractSpec
from api.models.signal import SourceSignal, Strategy, Trader
from api.models.user import ApiKey
from api.services.copyengine.sizer import Contract, InsufficientBalance, PositionSizer
from api.services.executor.service import ExecResult, OrderRouter
from api.services.riskengine.service import OrderIntent, RiskEngine

logger = logging.getLogger("signal-saas.copyengine")

# ★ 合约规格进程内缓存（exchange, symbol → Contract）：contract_specs 表为空时靠
#   G08 回退兜底逐单拉接口（~200ms/次）；worker 进程常驻，缓存后同符号零开销。
#   不落库：并发插入撞唯一约束会毒化整轮事务。
_CONTRACT_CACHE: dict[tuple[str, str], "Contract"] = {}


class CopyEngine:
    """信号 → 活跃机器人 → 换算 → 风控 → 下单 → CopyOrder 落库。

    ★ G03：按 action 路由（OPEN/ADD/REDUCE/CLOSE）
    ★ G10：订阅过期拦截（risk-engine 前置）
    ★ G07：set_margin_mode + set_leverage（OrderRouter 内部）
    """

    def __init__(self, db: AsyncSession, risk: RiskEngine | None = None, router: OrderRouter | None = None) -> None:
        self.db = db
        self.settings = get_settings()
        self.risk = risk or RiskEngine()
        self.router = router or OrderRouter()
        # ★ M5 T5.8：紧急制动/每日亏损限额从 Redis 读取（后台风控面板可配置）
        self.risk.register_hook(self._load_global_risk)

    def _load_global_risk(self, intent: OrderIntent) -> None:
        """运行时从 Redis 注入紧急制动与每日亏损限额。"""
        try:
            from redis import Redis

            r = Redis.from_url(
                get_settings().redis_url, decode_responses=True,
                socket_connect_timeout=0.3, socket_timeout=0.3,
            )
            intent.emergency_stop = r.get("risk:emergency_stop") == "1"
            limit = r.get("risk:daily_loss_limit")
            if limit:
                intent.daily_loss_limit = -abs(float(limit))
        except Exception:  # noqa: BLE001 Redis 不可用时保持默认
            pass

    # ── T3.3 信号 → 机器人匹配 ──
    async def match_bots(self, exchange: str, trader_id: str) -> list[CopyBot]:
        """按策略（trader）拉取 active 机器人（★ G10：跳过订阅已过期用户）。"""
        stmt = (
            select(CopyBot)
            .join(Strategy, Strategy.id == CopyBot.strategy_id)
            .where(
                CopyBot.status == "active",
                Strategy.source_exchange == exchange,
                Strategy.trader_id.in_(
                    select(Trader.id).where(Trader.trader_id == trader_id)
                ),
            )
        )
        bots = (await self.db.execute(stmt)).scalars().all()
        return list(bots)

    # ── 处理单条信号（完整执行链）──
    async def handle_signal(self, sig: SourceSignal) -> list[CopyOrder]:
        """处理一条新信号：匹配 → 每 bot 换算 → 风控 → 执行 → 落库。"""
        bots = await self.match_bots(sig.exchange, sig.source_trader_id)
        if not bots:
            logger.warning(
                "signal %s has no active bots: exchange=%s trader=%s symbol=%s action=%s",
                sig.id, sig.exchange, sig.source_trader_id, sig.symbol, sig.action,
            )
        orders: list[CopyOrder] = []
        # 命中机器人主人（用于订单生成后扇出外部推送，best-effort）
        notify_user_ids: list[int] = []
        user_status: dict[int, tuple[bool, str | None]] = {}
        for bot in bots:
            already_processed = await self.db.scalar(
                select(CopyOrder.id).where(
                    CopyOrder.bot_id == bot.id,
                    CopyOrder.signal_id == sig.id,
                ).limit(1)
            )
            if already_processed is not None:
                logger.info("duplicate signal notification/execution skipped: bot=%s signal=%s", bot.id, sig.id)
                continue
            # ★ M6 T5.19：signal.new 实时推送（通知匹配该策略的机器人主人）
            try:
                from api.ws.broker import publish_user_event

                await publish_user_event(
                    bot.user_id,
                    "signal.new",
                    {
                        "signal_id": sig.id,
                        "strategy_id": bot.strategy_id,
                        "symbol": sig.symbol,
                        "side": sig.side,
                        "action": sig.action,
                        "percent": sig.percent,
                        "source_mode": sig.source_mode,
                    },
                )
            except Exception:  # noqa: BLE001
                pass
            try:
                order = await self._process_bot(bot, sig)
            except Exception as exc:  # noqa: BLE001
                # 单个用户的凭证、网络或交易所异常不能中断同一信号下其他机器人，
                # 更不能让 source_signal + 已处理订单整批回滚而后台毫无记录。
                logger.exception("bot %s unhandled execution failure for signal %s", bot.id, sig.id)
                reason = f"执行链异常: {type(exc).__name__}: {exc}"[:255]
                order = self._fail_order(bot, sig, "other", reason)
                self.db.add(order)
                await self.db.commit()
            if order is not None:
                orders.append(order)
                if bot.user_id not in notify_user_ids:
                    notify_user_ids.append(bot.user_id)
                ok = order.status == "filled"
                prev = user_status.get(bot.user_id)
                # 同一用户多个机器人：任一失败即以失败展示
                user_status[bot.user_id] = (
                    ok if prev is None else (prev[0] and ok),
                    None if ok else (prev[1] if prev and prev[1] else order.fail_reason),
                )
                await self._push_order_update(bot, sig, order)
        # 订单事务已提交：外部推送（飞书/企微/TG/邮件/微信）失败只记日志，绝不影响下单
        if notify_user_ids:
            try:
                from api.services.notification.fanout import NotifyFanoutService

                leader_name = await self._leader_name(sig)
                await NotifyFanoutService(self.db).notify_signal(
                    sig, notify_user_ids, leader_name, user_status=user_status
                )
            except Exception:  # noqa: BLE001
                logger.exception("signal %s 外部推送失败（已忽略）", sig.id)
        return orders

    async def _leader_name(self, sig: SourceSignal) -> str:
        """带单员展示名（取不到时回退 trader_id）。"""
        try:
            trader = await self.db.scalar(
                select(Trader).where(
                    Trader.exchange == sig.exchange,
                    Trader.trader_id == sig.source_trader_id,
                )
            )
            if trader is not None and trader.name:
                return trader.name
        except Exception:  # noqa: BLE001 名称查询失败不影响推送
            pass
        return sig.source_trader_id

    @staticmethod
    async def _push_order_update(bot, sig, order: CopyOrder) -> None:
        """所有成功/失败路径统一推送，避免前置风控失败在前端静默。"""
        from api.ws.broker import publish_user_event

        await publish_user_event(
            bot.user_id,
            "bot.order",
            {
                "order_id": order.id,
                "bot_id": bot.id,
                "strategy_id": bot.strategy_id,
                "action": order.action,
                "symbol": sig.symbol,
                "qty": order.qty,
                "filled_qty": getattr(order, "filled_qty", 0.0),
                "avg_price": getattr(order, "avg_price", None),
                "exchange_order_id": getattr(order, "exchange_order_id", None),
                "status": order.status,
                "failure_category": order.failure_category,
                "fail_reason": order.fail_reason,
                "latency_ms": order.latency_ms,
            },
        )
        if order.status == "filled":
            await publish_user_event(
                bot.user_id,
                "bot.position",
                {
                    "bot_id": bot.id,
                    "symbol": sig.symbol,
                    "action": sig.action,
                    "virtual_locked_usdt": bot.virtual_locked_usdt,
                },
            )

    @staticmethod
    def _gray_allowed(strategy_id: int, user_id: int, gray_pct: int) -> bool:
        """★ M6 T6.1：稳定哈希放量，同一用户对同一策略结果恒定。
        用 hashlib + 固定 seed 而非内建 hash()：内建 hash() 受 PYTHONHASHSEED 随机化，
        跨进程/重启/多副本会导致同一用户放量结果不稳定。
        """
        import hashlib

        if gray_pct >= 100:
            return True
        if gray_pct <= 0:
            return False
        digest = hashlib.sha256(f"gray:{strategy_id}:{user_id}".encode()).hexdigest()
        bucket = int(digest[:8], 16) % 100
        return bucket < gray_pct

    async def _process_bot(self, bot: CopyBot, sig: SourceSignal) -> CopyOrder | None:
        """单个机器人的处理链。"""
        # Celery 重投或重复消费时，同一机器人不得再次执行同一信号。
        existing_order = await self.db.scalar(
            select(CopyOrder).where(
                CopyOrder.bot_id == bot.id,
                CopyOrder.signal_id == sig.id,
            ).order_by(CopyOrder.id.asc())
        )
        if existing_order is not None:
            logger.info("duplicate execution skipped: bot=%s signal=%s", bot.id, sig.id)
            return None
        # ★ M6 T6.1 灰度发布：strategy.gray_pct < 100 时按 user 哈希放量
        from api.models.signal import Strategy

        strategy = await self.db.get(Strategy, bot.strategy_id)
        if strategy is None:
            return None
        if sig.action in ("open", "add") and (
            strategy.status != "listed" or not strategy.follow_enabled
        ):
            return await self._fail_persist(
                bot, sig, "risk", "策略已暂停、下架或关闭跟单，禁止开仓/加仓",
            )
        from api.models.user import Identity as _Identity, User as _User

        user_row = await self.db.get(_User, bot.user_id)
        ident = await self.db.get(_Identity, bot.user_id)
        if sig.action in ("open", "add") and (
            user_row is None
            or not user_row.is_active
            or user_row.is_frozen
            or bool(ident and ident.locked)
        ):
            return await self._fail_persist(
                bot, sig, "risk", "用户账号未激活、已冻结或身份已锁定，禁止开仓/加仓",
            )
        if not self._gray_allowed(strategy.id, bot.user_id, strategy.gray_pct):
            logger.info("bot %s gray-skipped: strategy %s pct=%s", bot.id, strategy.id, strategy.gray_pct)
            return None

        # 跨所错配拦截（T3.2 前置）
        if bot.exchange != sig.exchange:
            order = self._fail_order(bot, sig, "symbol", "跨所错配: 机器人交易所与信号不一致")
            self.db.add(order)
            await self.db.commit()
            return order

        # 拉取 API 凭据（★ 模拟盘不触达交易所，无需 API Key）
        api_key_row = None
        api_secret = ""
        if getattr(bot, "paper", False):
            if bot.api_key_id is not None:
                # 兼容：模拟盘若绑定过 Key 仍校验归属，解密失败不影响撮合
                candidate = await self.db.get(ApiKey, bot.api_key_id)
                if candidate is not None and candidate.user_id == bot.user_id:
                    api_key_row = candidate
                    try:
                        api_secret = self._decrypt_secret(candidate)
                    except Exception:  # noqa: BLE001 模拟盘无需凭据，解密失败忽略
                        api_key_row = None
                        api_secret = ""
        else:
            api_key_row = await self.db.get(ApiKey, bot.api_key_id)
            if api_key_row is None:
                order = self._fail_order(bot, sig, "permission", "API 凭据不存在（实盘跟单必须绑定 API Key）")
                self.db.add(order)
                await self.db.commit()
                return order
            if (
                api_key_row.status != "active"
                or api_key_row.user_id != bot.user_id
                or api_key_row.exchange != bot.exchange
            ):
                order = self._fail_order(bot, sig, "permission", "API 凭据已停用、归属错误或交易所不匹配")
                self.db.add(order)
                await self.db.commit()
                return order
            api_secret = self._decrypt_secret(api_key_row)

        # ★ 实盘防假成交/未启用拦截：6 家均为官方真实适配器，
        #   dev 下 Gate 仍可能处于 mock 模式（其余交易所真实调用），一律不让「实盘机器人」产生假订单
        if not getattr(bot, "paper", False):
            from api.exchange_clients.registry import is_mock, registered_exchanges

            if bot.exchange not in registered_exchanges():
                return await self._fail_persist(
                    bot, sig, "permission", f"{bot.exchange} 实盘适配器未启用，已阻止下单",
                )
            if is_mock(bot.exchange):
                # ★ 真实适配器也可能处于 dev mock 模式（Gate），必须同样拦截
                return await self._fail_persist(
                    bot, sig, "permission",
                    f"{bot.exchange} 当前为 mock 模式（APP_ENV={get_settings().app_env}），"
                    "已阻止假成交；实盘请以 APP_ENV=prod 运行，或改用模拟盘",
                )

        # ★ G03 action 路由
        if sig.action == "close":
            return await self._exec_close(bot, sig, api_key_row, api_secret)
        if sig.action == "reduce":
            return await self._exec_reduce(bot, sig, api_key_row, api_secret)
        return await self._exec_open_add(bot, sig, api_key_row, api_secret)

    @staticmethod
    def _decrypt_secret(api_row) -> str:
        """解密凭证并回填 api_key / api_passphrase 属性，返回 secret。"""
        from api.services.apikeyvault.service import decrypt_credentials

        api_key_plain, api_secret, passphrase = decrypt_credentials(
            get_settings().vault_key_hex, api_row
        )
        api_row.api_key = api_key_plain  # 供执行使用
        api_row.api_secret = api_secret
        api_row.api_passphrase = passphrase
        return api_secret

    # ── OPEN/ADD ──
    async def _exec_open_add(self, bot: CopyBot, sig: SourceSignal, api_row, api_secret: str) -> CopyOrder:
        contract = await self._get_contract(sig.exchange, sig.symbol)
        if contract is None:
            return await self._fail_persist(bot, sig, "symbol", f"合约规格缺失: {sig.symbol}")

        balance = await self._get_free_balance(bot, api_row, api_secret)
        # ★ 下单张数换算需当前价（名义 = qty×face×price）。信号自带成交价优先，
        #   否则按信号所属交易所取公开行情（此前固定拉 Gate，币安代币化股票在 Gate
        #   无对应合约 → 开仓直接失败）。
        price = getattr(sig, "_price", None)
        if not price or price <= 0:
            try:
                price = await self._market_price(sig.exchange, sig.symbol)
            except ValidationError as exc:
                return await self._fail_persist(bot, sig, "price", exc.message)
        sizer = PositionSizer(contract)
        # ★ 杠杆三模式：跟随交易员 / 固定 / 该币种最大（服务层解析）
        leverage = await self._resolve_leverage(bot, sig, api_row)
        try:
            intent = sizer.compute(
                amount_mode="percent" if bot.amount_mode == "position_ratio" else bot.amount_mode,
                fixed_amount_usdt=self._effective_fixed_amount(bot, sig),
                percent=self._effective_percent(bot, sig),
                account_free_usdt=balance,
                leverage=leverage,
                price=price,
            )
        except InsufficientBalance as exc:
            return await self._fail_persist(bot, sig, "balance", exc.message)
        except ValidationError as exc:
            return await self._fail_persist(bot, sig, "min_size" if "名义" in exc.message else "other", exc.message)

        # 风控
        # ★ 隐藏仓位上下文（2026-08-23）：仅模式A open/add 需要（风控 hidden_position
        #   规则）；模式B 镜像方向真实，跳过查询
        trader_hidden = False
        if (sig.source_mode or "A") == "A":
            from api.models.signal import Trader

            trader_row = await self.db.scalar(
                select(Trader).where(
                    Trader.exchange == sig.exchange, Trader.trader_id == sig.source_trader_id
                )
            )
            trader_hidden = bool(trader_row and trader_row.hide_position)
        # ★ 订阅/身份上下文：真实注入 identity_type 与交易所邀请码绑定状态
        #   （此前 identity_type 硬编码 normal，sub_account 免订阅永不生效）
        from api.models.user import Identity as _Identity

        ident = await self.db.get(_Identity, bot.user_id)
        risk_res = await self.risk.evaluate(
            OrderIntent(
                user_id=bot.user_id,
                bot_id=bot.id,
                strategy_id=bot.strategy_id,
                exchange=bot.exchange,
                symbol=sig.symbol,
                action=sig.action,
                margin_usdt=intent.margin_usdt,
                # 延迟红线必须从带单员源时间计算。旧实现使用 received_at（本机发现时间），
                # 95 分钟前的仓位即使刚被补采，也会被误认为 0ms 新信号并追价开仓。
                signal_received_at=self._risk_timestamp(sig),
                source_mode=sig.source_mode,
                subscription_active=await self._subscription_active(bot.user_id),
                identity_type=(ident.identity_type if ident else "normal") or "normal",
                exchange_invite_bound=bool(
                    ident and ident.exchange_invite_code and ident.exchange_invite_status == "approved"
                ),
                bot_virtual_locked=bot.virtual_locked_usdt,
                bot_max_total_position=bot.max_total_position_usdt,
                # ★ P1 修复：激活死规则——此前恒为默认值，全局并发节流与当日亏损熔断永不触发
                global_concurrent_now=await self._count_open_positions(),
                today_realized_pnl=await self._user_open_pnl(bot.user_id),
                extra={"trader_hide_position": trader_hidden},
            )
        )
        # ★ M6 T6.2 指标：风控决策
        try:
            from api.core import metrics as M

            M.risk_decisions_total.labels(decision="approved" if not risk_res.rejected else "rejected").inc()
            M.signal_received_total.labels(exchange=bot.exchange, source=sig.source_mode or "A").inc()
        except Exception:  # noqa: BLE001
            pass
        if risk_res.rejected:
            return await self._fail_persist(bot, sig, "risk", f"{risk_res.rule}: {risk_res.reason}", latency=risk_res.latency_ms)

        side = "buy" if sig.side == "long" else "sell"
        pending = await self._reserve_order(bot, sig, intent.qty, intent.margin_usdt, leverage)
        exec_res = await self._execute_order(
            bot=bot, sig=sig, side=side, qty=intent.qty,
            leverage=leverage, margin_mode=bot.margin_mode, reduce_only=False,
            api_key=getattr(api_row, "api_key", "") or "", api_secret=api_secret,
            passphrase=getattr(api_row, "api_passphrase", "") or "",
        )
        return await self._finalize(
            bot, sig, intent.qty, intent.margin_usdt, exec_res, api_row,
            order=pending, leverage=leverage,
        )

    # ── REDUCE：按比例减仓 ──
    async def _exec_reduce(self, bot: CopyBot, sig: SourceSignal, api_row, api_secret: str) -> CopyOrder | None:
        pos = await self._current_position(bot, api_row, api_secret, sig.symbol)
        if pos is None or pos["qty"] <= 0:
            return await self._fail_persist(
                bot, sig, "no_position", f"无持仓可减: {sig.symbol}（带单员减仓时本账户无该仓位，常见于中途开始跟单）"
            )
        ratio = getattr(sig, "percent", None)
        try:
            ratio = float(ratio) if ratio is not None else 0.5
        except (TypeError, ValueError):
            ratio = 0.5
        if ratio <= 0:
            logger.info("reduce 比例为 0，跳过: bot=%s %s", bot.id, sig.symbol)
            return None
        reduce_qty = pos["qty"] * max(0.0, min(ratio, 1.0))
        # ★ 数量精度/最小下单量：减仓量此前直接按比例相乘（如 3.7 张），
        #   Gate 合约只接受整数张会被交易所拒单；低于 min_size 时按剩余全平处理。
        contract = await self._get_contract(sig.exchange, sig.symbol)
        if contract is not None:
            step = Decimal(1).scaleb(-int(contract.size_precision))
            reduce_qty = float(Decimal(str(reduce_qty)).quantize(step, rounding=ROUND_FLOOR))
            if 0 < reduce_qty < contract.min_size:
                reduce_qty = min(float(contract.min_size), float(pos["qty"]))
        reduce_qty = min(reduce_qty, float(pos["qty"]))
        if reduce_qty <= 0:
            logger.info("reduce 数量不足最小步长，跳过: bot=%s %s ratio=%s", bot.id, sig.symbol, ratio)
            return None
        side = self._closing_side(pos, sig)
        leverage = await self._resolve_leverage(bot, sig, api_row)
        pending = await self._reserve_order(bot, sig, reduce_qty, 0.0, leverage)
        exec_res = await self._execute_order(
            bot=bot, sig=sig, side=side, qty=reduce_qty,
            leverage=leverage, margin_mode=bot.margin_mode, reduce_only=True,
            api_key=getattr(api_row, "api_key", "") or "", api_secret=api_secret,
            passphrase=getattr(api_row, "api_passphrase", "") or "",
        )
        return await self._finalize(
            bot, sig, reduce_qty, 0.0, exec_res, api_row, order=pending, leverage=leverage,
        )

    # ── CLOSE：全部平仓 ──
    async def _exec_close(self, bot: CopyBot, sig: SourceSignal, api_row, api_secret: str) -> CopyOrder:
        pos = await self._current_position(bot, api_row, api_secret, sig.symbol)
        if pos is None or pos["qty"] <= 0:
            return await self._fail_persist(
                bot, sig, "no_position", f"无持仓可平: {sig.symbol}（带单员平仓时本账户无该仓位，常见于中途开始跟单）"
            )
        side = self._closing_side(pos, sig)
        leverage = await self._resolve_leverage(bot, sig, api_row)
        pending = await self._reserve_order(bot, sig, pos["qty"], 0.0, leverage)
        exec_res = await self._execute_order(
            bot=bot, sig=sig, side=side, qty=pos["qty"],
            leverage=leverage, margin_mode=bot.margin_mode, reduce_only=True,
            api_key=getattr(api_row, "api_key", "") or "", api_secret=api_secret,
            passphrase=getattr(api_row, "api_passphrase", "") or "",
        )
        return await self._finalize(
            bot, sig, pos["qty"], 0.0, exec_res, api_row, order=pending, leverage=leverage,
        )

    @staticmethod
    def _closing_side(pos: dict, sig: SourceSignal) -> str:
        """平仓方向（2026-08-23）：以本账户实际持仓方向为准，回退信号方向。

        ★ 模式A open 方向已真实化（可为 short），但信号方向仍可能滞后/错位
        （基线 sides 缺失、隐藏带单员兜底 long）——reduce_only 反向单方向错了
        交易所直接拒单（no position to reduce），持仓会卡死无法关闭。
        实际持仓是唯一可信源：PaperBroker 快照有 side；Gate 真实接口
        返回带符号 size（正=多，负=空）。
        """
        s = pos.get("side")
        if s in ("long", "short"):
            return "sell" if s == "long" else "buy"
        size = pos.get("size")
        if size is not None:
            try:
                return "sell" if float(size) >= 0 else "buy"
            except (TypeError, ValueError):
                pass
        return "sell" if sig.side == "long" else "buy"

    # ── helpers ──
    @staticmethod
    def _effective_percent(bot, sig) -> float:
        """★ qty 换算：按带单员持仓占比缩放下单比例（percent × 保证金）。

        - 真实 feed 信号带 leader 占比 percent∈[0,1]（如 0.20=20%），
          下单比例 = bot.percent × leader_percent，镜像带单员组合分配；
        - 批量/WS 信号无占比（None）→ 用 bot.percent（保持原行为）。
        仅对 open 生效；add/reduce/close 走既有持仓路径，不缩放。

        ★ 「按仓位比例」(amount_mode=position_ratio)：不再乘用户自设比例，
          直接按带单员该仓位占其组合的比例建仓（等价 bot.percent=100）。
        """
        percent = float(bot.percent or 0)
        if sig.action not in ("open", "add"):
            return percent
        leader = getattr(sig, "percent", None)
        if getattr(bot, "amount_mode", None) == "position_ratio":
            if leader is None:
                # 无仓位占比信息（批量/WS 信号）→ 回退用户设置的兜底比例
                return percent or 10.0
            try:
                return round(max(0.0, min(1.0, float(leader))) * 100.0, 6)
            except (TypeError, ValueError):
                return percent or 10.0
        if leader is None:
            return percent
        try:
            leader = max(0.0, min(1.0, float(leader)))  # 截断到 [0,1]
        except (TypeError, ValueError):
            return percent
        return round(percent * leader, 6)

    async def _resolve_leverage(self, bot, sig, api_row) -> int:
        """杠杆三模式：fixed=机器人固定杠杆；follow=跟随交易员信号杠杆；max=该币种最大杠杆。"""
        mode = getattr(bot, "leverage_mode", "fixed") or "fixed"
        base = max(int(bot.leverage or 1), 1)
        if mode == "follow":
            try:
                lev = int(getattr(sig, "leverage", 0) or 0)
            except (TypeError, ValueError):
                lev = 0
            # 信号默认 leverage=1 表示「未采集到」，不能当成交易员真的用 1 倍
            return min(max(lev, 1), 125) if lev > 1 else base
        if mode == "max":
            if getattr(bot, "paper", False):
                # 模拟盘不触达交易所，直接使用固定杠杆
                return base
            try:
                adapter = get_adapter(bot.exchange)
                lev = await adapter.get_max_leverage(
                    sig.symbol,
                    getattr(api_row, "api_key", "") or "",
                    getattr(api_row, "api_secret", "") or "",
                    getattr(api_row, "api_passphrase", "") or "",
                )
                if lev and int(lev) > 0:
                    return min(int(lev), 125)
            except Exception as exc:  # noqa: BLE001 取不到最大杠杆时回退固定值
                logger.warning("获取 %s %s 最大杠杆失败，回退 %sx: %s", bot.exchange, sig.symbol, base, exc)
        return base

    @staticmethod
    def _effective_fixed_amount(bot, sig) -> float | None:
        """固定金额表示每一笔 open/add 委托使用的保证金，不随带单员比例缩放。"""
        return getattr(bot, "fixed_amount_usdt", None)

    @staticmethod
    def _risk_timestamp(sig) -> datetime:
        """开仓/加仓使用源事件时间，平仓类保留接收时间（且延迟规则本就豁免）。"""
        at = (
            getattr(sig, "opened_at", None)
            if getattr(sig, "action", None) in {"open", "add"}
            else getattr(sig, "received_at", None)
        )
        if at is None:
            at = getattr(sig, "received_at", None) or datetime.now(timezone.utc)
        if at.tzinfo is None:
            at = at.replace(tzinfo=timezone.utc)
        return at.astimezone(timezone.utc)

    def _fail_order(self, bot, sig, category: str, reason: str, latency: int = 0) -> CopyOrder:
        logger.warning("bot %s fail(%s): %s", bot.id, category, reason)
        return CopyOrder(
            bot_id=bot.id, signal_id=sig.id, action=sig.action, qty=0,
            leverage=bot.leverage, required_margin_usdt=0, status="failed",
            failure_category=category, fail_reason=reason[:255], latency_ms=latency,
        )

    async def _fail_persist(self, bot, sig, category: str, reason: str, latency: int = 0) -> CopyOrder:
        """失败订单落库：_exec_* 路径的失败必须留痕（此前合约缺失等失败对象被静默丢弃，
        copy_orders=0 但信号已消费——用户以为在跟单实际一笔未下）。"""
        order = self._fail_order(bot, sig, category, reason, latency)
        self.db.add(order)
        await self.db.commit()
        return order

    async def _reserve_order(
        self, bot, sig, qty: float, margin: float, leverage: int | None = None
    ) -> CopyOrder:
        """先提交 pending 再触达交易所，进程崩溃后仍可按 client_order_id 对账。"""
        order = CopyOrder(
            bot_id=bot.id,
            signal_id=sig.id,
            action=sig.action,
            qty=qty,
            filled_qty=0.0,
            client_order_id=self._client_order_id(bot.id, sig.id),
            leverage=leverage or bot.leverage,
            required_margin_usdt=margin,
            status="pending",
        )
        self.db.add(order)
        await self.db.commit()
        await self.db.refresh(order)
        return order

    async def _finalize(
        self, bot, sig, qty: float, margin: float, exec_res: ExecResult, api_row,
        *, order: CopyOrder | None = None, leverage: int | None = None,
    ) -> CopyOrder:
        status = "filled" if exec_res.success else "failed"
        if order is None:
            order = CopyOrder(
                bot_id=bot.id, signal_id=sig.id, action=sig.action, qty=qty,
                leverage=leverage or bot.leverage, required_margin_usdt=margin,
                client_order_id=self._client_order_id(bot.id, sig.id),
            )
            self.db.add(order)
        elif leverage:
            order.leverage = leverage
        order.status = status
        order.filled_qty = exec_res.filled_qty if exec_res.success else 0.0
        order.avg_price = exec_res.avg_price if exec_res.success and exec_res.avg_price > 0 else None
        order.exchange_order_id = exec_res.order_id or None
        order.failure_category = None if exec_res.success else (exec_res.failure_category or "other")
        order.fail_reason = None if exec_res.success else (exec_res.reason or "")[:255]
        order.latency_ms = exec_res.latency_ms
        order.executed_at = datetime.now(timezone.utc) if exec_res.success else None
        if exec_res.success:
            # 更新虚拟账本锁定（open/add 增加；reduce/close 的释放在 _sync_position
            # 按该 symbol 现有持仓名义价值精确递减——★ P1 修复：此前 close 一律清零，
            # 多 symbol 持仓的 bot 其他仓位锁定被误清，position_limit 风控严重低估敞口）
            if sig.action in ("open", "add"):
                bot.virtual_locked_usdt = bot.virtual_locked_usdt + margin
            await self._sync_position(bot, sig, exec_res, leverage=leverage)
        await self.db.commit()
        await self.db.refresh(order)
        return order

    async def _sync_position(
        self, bot: CopyBot, sig: SourceSignal, exec_res: ExecResult, *, leverage: int | None = None
    ) -> None:
        """T3.7 TradeTracker 简化版：更新 PositionSnapshot。"""
        lev = int(leverage or bot.leverage or 1)
        existing = (
            await self.db.execute(
                select(PositionSnapshot).where(
                    PositionSnapshot.bot_id == bot.id,
                    PositionSnapshot.symbol == sig.symbol,
                    PositionSnapshot.is_open == True,  # noqa: E712
                )
            )
        ).scalars().first()
        # ★ 合约面值：名义价值 = qty × face（此前误用 qty × mark 导致名义价值虚高数亿，
        #   模拟盘余额/锁定全部失真）。取不到合约时回退 face=1（与旧行为一致）。
        face = 1.0
        contract = await self._get_contract(sig.exchange, sig.symbol)
        if contract is not None and contract.face_value_usdt > 0:
            face = contract.face_value_usdt

        if sig.action == "close":
            if existing:
                # ★ 按实际成交量结算：市价单也可能只部分成交（IOC/余额不足），
                #   旧逻辑无视 filled_qty 直接把整个仓位标记平掉，剩余敞口会失去跟踪。
                side_sign = 1.0 if (existing.side or "long") == "long" else -1.0
                close_price = exec_res.avg_price or existing.mark_price
                cut = min(float(exec_res.filled_qty or 0.0), existing.qty)
                if cut <= 0:
                    return
                released = cut * face * close_price / lev if lev else 0.0
                bot.virtual_locked_usdt = max(bot.virtual_locked_usdt - released, 0.0)
                # 已实现盈亏：平仓价 = 成交均价，按实际持仓方向结算（乘合约面值）
                existing.realized_pnl = (existing.realized_pnl or 0.0) + (
                    (close_price - (existing.entry_price or close_price)) * cut * face * side_sign
                )
                existing.qty = max(existing.qty - cut, 0.0)
                existing.mark_price = close_price
                if existing.qty <= 1e-12:
                    existing.is_open = False
                    existing.unrealized_pnl = 0.0
                    existing.notional_usdt = 0.0
                else:
                    # 部分成交 → 剩余仓位继续跟踪，不能当作已平
                    existing.notional_usdt = existing.qty * face * close_price
                    existing.unrealized_pnl = (
                        (close_price - (existing.entry_price or close_price)) * existing.qty * face * side_sign
                    )
            return
        if existing:
            mark = exec_res.avg_price or existing.mark_price
            side_sign = 1.0 if (existing.side or "long") == "long" else -1.0
            if sig.action == "reduce":
                # ★ P1 修复：reduce 误走加仓分支——qty 只减不加，按减掉数量释放对应锁定
                cut = min(exec_res.filled_qty, existing.qty)
                # ★ 2026-08-24：释放保证金 = cut × face × mark / leverage（此前漏乘 face）
                released = cut * face * mark / lev if lev else 0.0
                bot.virtual_locked_usdt = max(bot.virtual_locked_usdt - released, 0.0)
                # ★ 已实现盈亏：减仓部分按减仓价结算（同样乘合约面值）
                existing.realized_pnl = (existing.realized_pnl or 0.0) + (
                    (mark - (existing.entry_price or mark)) * cut * face * side_sign
                )
                existing.qty = max(existing.qty - cut, 0.0)
            else:
                existing.qty += exec_res.filled_qty
                if exec_res.avg_price and existing.qty > 0:
                    # 加权平均入场价
                    existing.entry_price = (
                        (existing.entry_price or 0.0) * (existing.qty - exec_res.filled_qty)
                        + exec_res.avg_price * exec_res.filled_qty
                    ) / existing.qty
            existing.mark_price = mark
            # ★ 2026-08-24：名义价值 = qty × face × price（此前漏乘 price，BTC 名义虚小 7.7 万倍）
            existing.notional_usdt = existing.qty * face * mark
            existing.face_value = face
            # ★ P1 修复：不再写死 0——按 (mark-entry)×qty×face 实时估算未实现盈亏
            if existing.qty <= 1e-12:
                # 减仓减到 0 等同平仓，必须关闭仓位，否则后续开仓会与幽灵仓位混算
                existing.unrealized_pnl = 0.0
                existing.is_open = False
                existing.notional_usdt = 0.0
            else:
                entry = existing.entry_price or mark
                existing.unrealized_pnl = (mark - entry) * existing.qty * face * side_sign
        else:
            self.db.add(
                PositionSnapshot(
                    bot_id=bot.id, symbol=sig.symbol, side=sig.side,
                    qty=exec_res.filled_qty, entry_price=exec_res.avg_price,
                    mark_price=exec_res.avg_price,
                    notional_usdt=exec_res.filled_qty * face * (exec_res.avg_price or 0),
                    unrealized_pnl=0.0, realized_pnl=0.0,
                    face_value=face,
                    is_open=True,
                )
            )

    async def _get_contract(self, exchange: str, symbol: str) -> Contract | None:
        cached = _CONTRACT_CACHE.get((exchange, symbol))
        if cached is not None:
            return cached
        row = (
            await self.db.execute(
                select(ContractSpec).where(ContractSpec.exchange == exchange, ContractSpec.symbol == symbol)
            )
        ).scalars().first()
        if row is not None:
            contract = Contract(
                exchange=row.exchange, symbol=row.symbol,
                face_value_usdt=row.face_value_usdt, min_size=row.min_size,
                size_precision=row.size_precision,
            )
            _CONTRACT_CACHE[(exchange, symbol)] = contract
            return contract
        # ★ G08 回退兜底：adapter.fetch_contract_spec（成功后进程内缓存）
        #   币安在生产环境不注册 mock adapter，必须直接走公共 exchangeInfo 取规格，
        #   否则币安策略会一律「合约规格缺失」无法开仓。
        try:
            if exchange == "binance":
                from api.exchange_clients.binance import fetch_contract_spec_binance

                spec = await fetch_contract_spec_binance(symbol)
            else:
                adapter = get_adapter(exchange)
                spec = await adapter.fetch_contract_spec(symbol)
            contract = Contract(exchange=exchange, symbol=symbol, **spec)
            _CONTRACT_CACHE[(exchange, symbol)] = contract
            return contract
        except Exception:
            return None

    async def _market_price(self, exchange: str, symbol: str) -> float:
        """按交易所取公开最新价（信号缺价时兜底）；取不到抛 ValidationError。"""
        # Gate：保持旧价格服务为主（同一数据源，历史行为/单测口径一致）
        if exchange == "gate":
            try:
                from api.services.prices import fetch_futures_price

                price = await fetch_futures_price(symbol)
                if price and price > 0:
                    return float(price)
            except Exception:  # noqa: BLE001
                pass
        # 交易所感知的公共行情（币安 fapi / Gate v4，均带 5s 快照缓存与代理）
        try:
            from api.services.market.prices import get_prices

            got = await get_prices([symbol], exchange=exchange)
            if got:
                return float(next(iter(got.values())))
        except Exception as exc:  # noqa: BLE001 行情服务异常时继续兜底
            logger.warning("交易所行情取价失败 exchange=%s symbol=%s: %s", exchange, symbol, exc)
        raise ValidationError(f"无法获取当前行情价: {exchange}:{symbol}")

    async def _get_free_balance(self, bot, api_row, api_secret: str) -> float:
        if getattr(bot, "paper", False):
            from api.services.paperbroker.service import PaperBroker

            return await PaperBroker(self.db).get_free_balance(bot.id)
        adapter = get_adapter(bot.exchange)
        items = await adapter.fetch_balance(
            api_row.api_key, api_secret, getattr(api_row, "api_passphrase", "") or ""
        )
        for item in items:
            if item.asset == "USDT":
                return item.free
        return 0.0

    async def _current_position(self, bot, api_row, api_secret, symbol: str) -> dict | None:
        """查询持仓：paper 走虚拟快照，真实走交易所；mock 返回 size 字段 → 归一化为 qty。"""
        if getattr(bot, "paper", False):
            from api.services.paperbroker.service import PaperBroker

            return await PaperBroker(self.db).get_position(bot.id, symbol)
        adapter = get_adapter(bot.exchange)
        key = getattr(api_row, "api_key", None) or ""
        pos = await adapter.get_position(
            symbol, key, api_secret, getattr(api_row, "api_passphrase", "") or ""
        )
        if pos is not None and "qty" not in pos and "size" in pos:
            pos["qty"] = abs(float(pos["size"]))
        return pos

    async def _execute_order(
        self, *, bot, sig, side: str, qty: float, leverage: int, margin_mode: str, reduce_only: bool,
        api_key: str = "", api_secret: str = "", passphrase: str = "",
    ) -> ExecResult:
        """★ M6 T6.2：paper bot 走 PaperBroker 模拟撮合，否则真实交易所。"""
        if getattr(bot, "paper", False):
            from api.services.paperbroker.service import PaperBroker

            signal_price = getattr(sig, "_price", None)
            limit_price = None
            if signal_price and signal_price > 0:
                # 与实盘 OrderRouter 完全一致的保护价（买上浮 / 卖下浮）
                factor = 1 + (self.router.slippage_bps / 10_000) * (1 if side == "buy" else -1)
                limit_price = round(signal_price * factor, 12)
            return await PaperBroker(self.db).execute(
                bot=bot, symbol=sig.symbol, side=side, qty=qty,
                leverage=leverage, margin_mode=margin_mode,
                reduce_only=reduce_only, signal_price=signal_price,
                limit_price=limit_price,
            )
        client_order_id = self._client_order_id(bot.id, sig.id)
        if not self._claim_live_execution(client_order_id):
            return ExecResult(
                False, "other",
                "重复或并发信号已被幂等锁拦截，未再次发送交易所订单",
            )
        return await self.router.execute(
            exchange=bot.exchange,
            symbol=sig.symbol,
            side=side,
            qty=qty,
            leverage=leverage,
            margin_mode=margin_mode,
            reduce_only=reduce_only,
            signal_price=getattr(sig, "_price", None),
            api_key=api_key,
            api_secret=api_secret,
            client_order_id=client_order_id,
            passphrase=passphrase,
        )

    @staticmethod
    def _client_order_id(bot_id: int, signal_id: int) -> str:
        """生成稳定 Gate text：同一 bot+signal 永远得到相同值，且满足 t-/28 字符限制。"""
        digest = hashlib.sha256(f"{bot_id}:{signal_id}".encode()).hexdigest()[:20]
        return f"t-cp{digest}"

    def _claim_live_execution(self, client_order_id: str) -> bool:
        """Redis 原子占位 7 天；Redis 故障时停止真实下单，避免并发重复成交。"""
        try:
            from redis import Redis

            r = Redis.from_url(
                self.settings.redis_url,
                decode_responses=True,
                socket_connect_timeout=0.3,
                socket_timeout=0.3,
            )
            claimed = bool(r.set(f"copy:execute:{client_order_id}", "1", nx=True, ex=7 * 86400))
            r.close()
            return claimed
        except Exception as exc:  # noqa: BLE001
            logger.error("live execution idempotency claim failed; order blocked: %s", exc)
            return False

    async def _count_open_positions(self) -> int:
        """全局并发持仓数（distinct bot，规则 3 全局节流的数据源）。"""
        from sqlalchemy import func

        from api.models.bot import PositionSnapshot

        return int(
            (
                await self.db.execute(
                    select(func.count(func.distinct(PositionSnapshot.bot_id))).where(
                        PositionSnapshot.is_open == True  # noqa: E712
                    )
                )
            ).scalar()
            or 0
        )

    async def _user_open_pnl(self, user_id: int) -> float:
        """用户当前全部未实现盈亏之和（规则 4 当日亏损熔断的近似数据源）。

        平台暂无逐笔已实现盈亏账本，以持仓浮亏作下限估计——浮亏超过熔断线同样应停止开仓。
        """
        from sqlalchemy import func

        from api.models.bot import CopyBot, PositionSnapshot

        val = (
            await self.db.execute(
                select(func.coalesce(func.sum(PositionSnapshot.unrealized_pnl), 0.0))
                .join(CopyBot, CopyBot.id == PositionSnapshot.bot_id)
                .where(CopyBot.user_id == user_id, PositionSnapshot.is_open == True)  # noqa: E712
            )
        ).scalar()
        return float(val or 0.0)

    async def _subscription_active(self, user_id: int) -> bool:
        """★ G10 + M5 T5.10：真实订阅校验（active 且未过期）。

        ★ P1 修复：fail-closed——DB 异常时返回 False 拦截 open/add。
        此前 fail-open，订阅闸门在数据库故障时对未订阅用户放行真实下单。
        """
        from api.services.billing.service import BillingService

        try:
            sub = await BillingService(self.db).get_active_subscription(user_id)
            return sub is not None
        except Exception:  # noqa: BLE001
            logger.warning("subscription check failed for user %s, blocking open/add", user_id)
            return False
