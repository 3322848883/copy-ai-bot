# CopyEngine（M3 T3.2/T3.3：机器人匹配 + G03 action 路由 + 执行链）
from __future__ import annotations

import logging
import hashlib
import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from decimal import ROUND_FLOOR, Decimal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from api.core.config import get_settings
from api.core.errors import ValidationError
from api.exchange_clients.registry import get_adapter
from api.models.bot import BotPosition, CopyBot, CopyOrder, PositionSnapshot
from api.models.exchange import ContractSpec
from api.models.signal import SourceSignal, Strategy, Trader
from api.models.user import ApiKey
from api.services.botledger.service import BotLedgerService
from api.services.copyengine.entry_wait import decide_entry, load_entry_wait_config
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

        # ★ 带单员平仓/减仓时同步取消或缩减等待中的入场意图
        await self._adjust_waiting_on_release(bot, sig)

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

        # ★ 多机器人共享交易账户：杠杆/保证金模式是币种级设置，配置不一致会互相覆盖 → 拒单
        conflict = await self._check_account_consistency(bot)
        if conflict:
            return await self._fail_persist(bot, sig, "risk", conflict)

        # ★ 同账户下单串行化：避免两个机器人同时读到同一份余额后同时满仓开仓
        async with self._account_lock(bot) as locked:
            if not locked:
                return await self._fail_persist(
                    bot, sig, "other",
                    "同一交易账户已有下单在执行，本次已跳过（避免并发叠加仓位）",
                )
            return await self._open_add_locked(bot, sig, api_row, api_secret, contract)

    async def _open_add_locked(
        self, bot: CopyBot, sig: SourceSignal, api_row, api_secret: str, contract
    ) -> CopyOrder:
        balance, equity = await self._get_balances(bot, api_row, api_secret)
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
        # ★ 累计保证金预算：本机器人最多占用这么多保证金，用完不再开新仓
        budget = self._bot_margin_budget(bot, equity)
        remaining_budget: float | None = None
        if budget is not None:
            used = float(bot.virtual_locked_usdt or 0.0)
            # ★ 等待入场意图同样占用预算（仅预留扣减，不占账户敞口）
            pending_wait = await self._pending_wait_margin(bot.id)
            remaining_budget = max(budget - used - pending_wait, 0.0)
            if remaining_budget <= 0:
                return await self._fail_persist(
                    bot, sig, "risk",
                    f"本机器人保证金预算已用完（预算 {budget:.2f} USDT，"
                    f"已占用 {used:.2f} USDT），不再开新仓",
                )
        # ★ 有预算时的两层百分比：
        #   - percent 模式：开仓比例 = 用户设定值，基数 = 机器人预算（不再乘带单员占比）
        #   - position_ratio：仍按带单员该仓位占其组合的比例，基数 = 机器人预算
        #   无预算时保持原行为（基数 = 账户可用余额，percent 模式乘带单员占比）。
        amount_mode = "percent" if bot.amount_mode == "position_ratio" else bot.amount_mode
        if budget is not None and (bot.amount_mode or "percent") == "percent":
            percent_value = float(bot.percent or 0.0)
        else:
            percent_value = self._effective_percent(bot, sig)
        try:
            intent = sizer.compute(
                amount_mode=amount_mode,
                fixed_amount_usdt=self._effective_fixed_amount(bot, sig),
                percent=percent_value,
                account_free_usdt=balance,
                leverage=leverage,
                price=price,
                max_margin_usdt=remaining_budget,
                percent_base_usdt=budget,
            )
        except InsufficientBalance as exc:
            return await self._fail_persist(bot, sig, "balance", exc.message)
        except ValidationError as exc:
            category = "risk" if "预算" in exc.message else ("min_size" if "名义" in exc.message else "other")
            return await self._fail_persist(bot, sig, category, exc.message)

        # ★ 更优价等待入场：当前价劣化超过追价容忍时先生成等待意图，成交时再统一重评风控
        anchor = self._signal_anchor(sig)
        if anchor is not None:
            cfg = load_entry_wait_config()
            if cfg.enabled and cfg.wait_seconds > 0:
                market: float | None = None
                try:
                    market = await self._market_price(sig.exchange, sig.symbol)
                except ValidationError:
                    market = None  # 行情取不到 → 退回立即执行，不误挂等待
                now = datetime.now(timezone.utc)
                opened_at = getattr(sig, "opened_at", None) or now
                if opened_at.tzinfo is None:
                    opened_at = opened_at.replace(tzinfo=timezone.utc)
                anchor_age_s = (now - opened_at).total_seconds()
                decision = decide_entry(
                    side=sig.side, anchor=anchor, market=market,
                    anchor_age_s=anchor_age_s, cfg=cfg,
                )
                if decision == "wait":
                    return await self._create_waiting_order(
                        bot, sig, anchor=anchor, qty=intent.qty,
                        margin=intent.margin_usdt, leverage=leverage, cfg=cfg,
                    )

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
        # ★ 订阅/身份上下文：真实注入 identity_type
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
                bot_virtual_locked=bot.virtual_locked_usdt,
                bot_max_total_position=bot.max_total_position_usdt,
                # ★ 账户级敞口：同一 API Key 下所有机器人共享账户权益
                account_equity=0.0 if getattr(bot, "paper", False) else equity,
                account_open_margin=(
                    0.0 if getattr(bot, "paper", False)
                    else await BotLedgerService.account_open_margin(self.db, bot.api_key_id)
                ),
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
            pos_side="long" if sig.side == "long" else "short",
        )
    # ── REDUCE：按比例减仓（以本机器人账本数量为基准）──
    async def _exec_reduce(self, bot: CopyBot, sig: SourceSignal, api_row, api_secret: str) -> CopyOrder | None:
        ratio = getattr(sig, "percent", None)
        try:
            ratio = float(ratio) if ratio is not None else 0.5
        except (TypeError, ValueError):
            ratio = 0.5
        if ratio <= 0:
            logger.info("reduce 比例为 0，跳过: bot=%s %s", bot.id, sig.symbol)
            return None

        async with self._account_lock(bot) as locked:
            if not locked:
                return await self._fail_persist(
                    bot, sig, "other", "同一交易账户已有下单在执行，本次减仓已跳过",
                )
            ledger_row = await self._ledger_position_for_signal(bot, sig)
            if ledger_row is None:
                return await self._fail_persist(
                    bot, sig, "no_position",
                    f"无持仓可减: {sig.symbol}（本机器人账本无该方向仓位，常见于中途开始跟单）",
                )
            reduce_qty = float(ledger_row.qty) * max(0.0, min(ratio, 1.0))
            # ★ 数量精度/最小下单量：Gate 合约只接受整数张；低于 min_size 时按剩余全平处理。
            contract = await self._get_contract(sig.exchange, sig.symbol)
            if contract is not None:
                step = Decimal(1).scaleb(-int(contract.size_precision))
                reduce_qty = float(Decimal(str(reduce_qty)).quantize(step, rounding=ROUND_FLOOR))
                if 0 < reduce_qty < contract.min_size:
                    reduce_qty = min(float(contract.min_size), float(ledger_row.qty))
            reduce_qty = min(reduce_qty, float(ledger_row.qty))
            if reduce_qty <= 0:
                logger.info("reduce 数量不足最小步长，跳过: bot=%s %s ratio=%s", bot.id, sig.symbol, ratio)
                return None
            # ★ 交易所该方向实际持仓是硬上限：减仓量不能超过账户真实仓位
            reduce_qty = await self._cap_by_account(
                bot, api_row, api_secret, sig.symbol, ledger_row.side, reduce_qty
            )
            if reduce_qty <= 0:
                return await self._fail_persist(
                    bot, sig, "no_position",
                    f"交易所该方向已无持仓: {sig.symbol}（可能被手动平仓或该账户其他操作消耗）",
                )
            order_side = "sell" if ledger_row.side == "long" else "buy"
            leverage = await self._resolve_leverage(bot, sig, api_row)
            pending = await self._reserve_order(bot, sig, reduce_qty, 0.0, leverage)
            exec_res = await self._execute_order(
                bot=bot, sig=sig, side=order_side, qty=reduce_qty,
                leverage=leverage, margin_mode=bot.margin_mode, reduce_only=True,
                api_key=getattr(api_row, "api_key", "") or "", api_secret=api_secret,
                passphrase=getattr(api_row, "api_passphrase", "") or "",
            )
            return await self._finalize(
                bot, sig, reduce_qty, 0.0, exec_res, api_row, order=pending, leverage=leverage,
                pos_side=ledger_row.side,
            )

    # ── CLOSE：全部平仓（只平本机器人账本的数量）──
    async def _exec_close(self, bot: CopyBot, sig: SourceSignal, api_row, api_secret: str) -> CopyOrder:
        async with self._account_lock(bot) as locked:
            if not locked:
                return await self._fail_persist(
                    bot, sig, "other", "同一交易账户已有下单在执行，本次平仓已跳过",
                )
            ledger_row = await self._ledger_position_for_signal(bot, sig)
            if ledger_row is None:
                return await self._fail_persist(
                    bot, sig, "no_position",
                    f"无持仓可平: {sig.symbol}（本机器人账本无该方向仓位，常见于中途开始跟单）",
                )
            qty = await self._cap_by_account(
                bot, api_row, api_secret, sig.symbol, ledger_row.side, float(ledger_row.qty)
            )
            if qty <= 0:
                return await self._fail_persist(
                    bot, sig, "no_position",
                    f"交易所该方向已无持仓: {sig.symbol}（可能被手动平仓或该账户其他操作消耗）",
                )
            order_side = "sell" if ledger_row.side == "long" else "buy"
            leverage = await self._resolve_leverage(bot, sig, api_row)
            pending = await self._reserve_order(bot, sig, qty, 0.0, leverage)
            exec_res = await self._execute_order(
                bot=bot, sig=sig, side=order_side, qty=qty,
                leverage=leverage, margin_mode=bot.margin_mode, reduce_only=True,
                api_key=getattr(api_row, "api_key", "") or "", api_secret=api_secret,
                passphrase=getattr(api_row, "api_passphrase", "") or "",
            )
            return await self._finalize(
                bot, sig, qty, 0.0, exec_res, api_row, order=pending, leverage=leverage,
                pos_side=ledger_row.side,
            )

    # ── 更优价等待入场 ──
    @staticmethod
    def _signal_anchor(sig) -> float | None:
        """锚价：带单员该笔成交价（持久化列优先，回退瞬时属性）。"""
        for value in (getattr(sig, "price", None), getattr(sig, "_price", None)):
            try:
                if value and float(value) > 0:
                    return float(value)
            except (TypeError, ValueError):
                pass
        return None

    async def _pending_wait_margin(self, bot_id: int, *, exclude_id: int | None = None) -> float:
        """本机器人等待中订单占用的保证金合计（仅预算预留，不占账户敞口）。"""
        from sqlalchemy import func

        stmt = select(func.coalesce(func.sum(CopyOrder.required_margin_usdt), 0.0)).where(
            CopyOrder.bot_id == bot_id,
            CopyOrder.status == "waiting",
        )
        if exclude_id is not None:
            stmt = stmt.where(CopyOrder.id != exclude_id)
        return float((await self.db.execute(stmt)).scalar() or 0.0)

    async def _create_waiting_order(
        self, bot, sig: SourceSignal, *, anchor: float, qty: float, margin: float,
        leverage: int | None, cfg,
    ) -> CopyOrder:
        """生成等待意图；同 bot+symbol+side 已有等待单时合并到旧单。

        ★ 被合并的新行保留为 canceled：_process_bot 依赖 (bot_id, signal_id)
          做同信号幂等，不落行时 Celery 重投会把同一信号重复合并。
        """
        now = datetime.now(timezone.utc)
        order = CopyOrder(
            bot_id=bot.id,
            signal_id=sig.id,
            action=sig.action,
            qty=qty,
            filled_qty=0.0,
            client_order_id=self._client_order_id(bot.id, sig.id),
            leverage=leverage or bot.leverage,
            required_margin_usdt=margin,
            status="waiting",
            anchor_price=anchor,
            target_price=anchor,
            expires_at=now + timedelta(seconds=float(cfg.wait_seconds)),
            wait_reason="等待更优价入场",
        )
        self.db.add(order)
        await self.db.flush()
        old = await self.db.scalar(
            select(CopyOrder)
            .join(SourceSignal, SourceSignal.id == CopyOrder.signal_id)
            .where(
                CopyOrder.bot_id == bot.id,
                SourceSignal.symbol == sig.symbol,
                SourceSignal.side == sig.side,
                CopyOrder.status == "waiting",
                CopyOrder.id != order.id,
            )
            .order_by(CopyOrder.id.asc())
            .limit(1)
        )
        if old is not None:
            old_qty = float(old.qty or 0.0)
            new_qty_value = float(qty or 0.0)
            total_qty = old_qty + new_qty_value
            old_anchor = float(old.anchor_price or anchor)
            merged_anchor = (
                (old_qty * old_anchor + new_qty_value * anchor) / total_qty
                if total_qty > 0 else anchor
            )
            old.qty = total_qty
            old.required_margin_usdt = (
                float(old.required_margin_usdt or 0.0) + float(margin or 0.0)
            )
            old.anchor_price = merged_anchor
            old.target_price = merged_anchor
            # 时区 normalize 后取较晚的截止时间（DB 可能回读为 naive）
            old_expires = old.expires_at
            if old_expires is not None and old_expires.tzinfo is None:
                old_expires = old_expires.replace(tzinfo=timezone.utc)
            if old_expires is None or order.expires_at > old_expires:
                old.expires_at = order.expires_at
            old.wait_reason = "等待更优价入场（多笔加仓合并）"
            order.status = "canceled"
            order.failure_category = None
            order.fail_reason = f"已合并至 #{old.id}"
            order.wait_reason = "等待更优价入场（多笔加仓合并）"
        await self.db.commit()
        await self.db.refresh(order)
        if old is not None:
            await self.db.refresh(old)
            return old
        return order

    async def execute_waiting(self, order_id: int) -> CopyOrder | None:
        """watcher 调用：等待单达到锚价后按原计划 IOC 入场（成交前统一重评风控）。"""
        order = await self.db.get(CopyOrder, order_id)
        if order is None or order.status != "waiting":
            return None
        bot = await self.db.get(CopyBot, order.bot_id)
        if bot is None or bot.status != "active":
            return await self._cancel_wait(order, "机器人已停止，取消等待入场")

        from api.models.signal import Strategy
        from api.models.user import Identity as _Identity, User as _User

        strategy = await self.db.get(Strategy, bot.strategy_id)
        user_row = await self.db.get(_User, bot.user_id)
        ident = await self.db.get(_Identity, bot.user_id)
        if (
            strategy is None
            or strategy.status != "listed"
            or not strategy.follow_enabled
            or user_row is None
            or not user_row.is_active
            or user_row.is_frozen
            or bool(ident and ident.locked)
        ):
            return await self._cancel_wait(order, "策略或账号状态变化，取消等待入场")

        # 凭据加载：模拟盘复用 _process_bot 的 paper 分支（有 api_key_id 才加载）
        api_row = None
        api_secret = ""
        if getattr(bot, "paper", False):
            if bot.api_key_id is not None:
                candidate = await self.db.get(ApiKey, bot.api_key_id)
                if candidate is not None and candidate.user_id == bot.user_id:
                    api_row = candidate
                    try:
                        api_secret = self._decrypt_secret(candidate)
                    except Exception:  # noqa: BLE001 模拟盘无需凭据，解密失败忽略
                        api_row = None
                        api_secret = ""
        else:
            api_row = await self.db.get(ApiKey, bot.api_key_id)
            if api_row is None:
                order.status = "failed"
                order.failure_category = "permission"
                order.fail_reason = "API 凭据不存在（实盘跟单必须绑定 API Key）"
                await self.db.commit()
                return order
            if (
                api_row.status != "active"
                or api_row.user_id != bot.user_id
                or api_row.exchange != bot.exchange
            ):
                order.status = "failed"
                order.failure_category = "permission"
                order.fail_reason = "API 凭据已停用、归属错误或交易所不匹配"
                await self.db.commit()
                return order
            api_secret = self._decrypt_secret(api_row)

        sig = await self.db.get(SourceSignal, order.signal_id)
        if sig is None:
            order.status = "failed"
            order.failure_category = "symbol"
            order.fail_reason = f"信号不存在: #{order.signal_id}"[:255]
            await self.db.commit()
            return order
        contract = await self._get_contract(sig.exchange, sig.symbol)
        if contract is None:
            order.status = "failed"
            order.failure_category = "symbol"
            order.fail_reason = f"合约规格缺失: {sig.symbol}"[:255]
            await self.db.commit()
            return order

        conflict = await self._check_account_consistency(bot)
        if conflict:
            order.status = "failed"
            order.failure_category = "risk"
            order.fail_reason = conflict[:255]
            await self.db.commit()
            return order

        async with self._account_lock(bot) as locked:
            if not locked:
                # 同一交易账户正在下单：本轮跳过，不改状态，下轮重试
                return None
            await self.db.refresh(order)
            if order.status != "waiting":
                return None
            return await self._submit_waiting_locked(
                order, bot, sig, api_row, api_secret, contract
            )

    async def _submit_waiting_locked(
        self, order: CopyOrder, bot, sig: SourceSignal, api_row, api_secret: str, contract,
    ) -> CopyOrder:
        """锁内执行等待单：重验预算/风控 → IOC 下单 → 落账本。"""
        _balance, equity = await self._get_balances(bot, api_row, api_secret)
        budget = self._bot_margin_budget(bot, equity)
        if budget is not None:
            pending_other = await self._pending_wait_margin(bot.id, exclude_id=order.id)
            if (
                float(bot.virtual_locked_usdt or 0.0)
                + pending_other
                + float(order.required_margin_usdt or 0.0)
                > budget
            ):
                return await self._cancel_wait(order, "保证金预算不足，已放弃等待入场")

        leverage = await self._resolve_leverage(bot, sig, api_row)

        # ★ 隐藏仓位上下文（与 _open_add_locked 一致）
        trader_hidden = False
        if (sig.source_mode or "A") == "A":
            trader_row = await self.db.scalar(
                select(Trader).where(
                    Trader.exchange == sig.exchange, Trader.trader_id == sig.source_trader_id
                )
            )
            trader_hidden = bool(trader_row and trader_row.hide_position)
        from api.models.user import Identity as _Identity

        ident = await self.db.get(_Identity, bot.user_id)
        # ★ 等待单在成交时才做风控：延迟红线从「本次执行时刻」起算，避免等待时长误杀
        now = datetime.now(timezone.utc)
        sig._risk_received_at = now
        risk_res = await self.risk.evaluate(
            OrderIntent(
                user_id=bot.user_id,
                bot_id=bot.id,
                strategy_id=bot.strategy_id,
                exchange=bot.exchange,
                symbol=sig.symbol,
                action=sig.action,
                margin_usdt=order.required_margin_usdt,
                signal_received_at=now,
                source_mode=sig.source_mode,
                subscription_active=await self._subscription_active(bot.user_id),
                identity_type=(ident.identity_type if ident else "normal") or "normal",
                bot_virtual_locked=bot.virtual_locked_usdt,
                bot_max_total_position=bot.max_total_position_usdt,
                account_equity=0.0 if getattr(bot, "paper", False) else equity,
                account_open_margin=(
                    0.0 if getattr(bot, "paper", False)
                    else await BotLedgerService.account_open_margin(self.db, bot.api_key_id)
                ),
                global_concurrent_now=await self._count_open_positions(),
                today_realized_pnl=await self._user_open_pnl(bot.user_id),
                extra={"trader_hide_position": trader_hidden},
            )
        )
        if risk_res.rejected:
            order.status = "failed"
            order.failure_category = "risk"
            order.fail_reason = f"{risk_res.rule}: {risk_res.reason}"[:255]
            await self.db.commit()
            return order

        # 按锚价成交（PaperBroker 与实盘 OrderRouter 都读 sig._price 作为 signal_price）
        sig._price = order.anchor_price
        order.status = "pending"
        order.leverage = leverage
        await self.db.commit()
        side = "buy" if sig.side == "long" else "sell"
        exec_res = await self._execute_order(
            bot=bot, sig=sig, side=side, qty=order.qty,
            leverage=leverage, margin_mode=bot.margin_mode, reduce_only=False,
            api_key=getattr(api_row, "api_key", "") or "", api_secret=api_secret,
            passphrase=getattr(api_row, "api_passphrase", "") or "",
        )
        return await self._finalize(
            bot, sig, order.qty, order.required_margin_usdt, exec_res, api_row,
            order=order, leverage=leverage,
            pos_side="long" if sig.side == "long" else "short",
        )

    async def _cancel_wait(self, order: CopyOrder, reason: str, status: str = "canceled") -> CopyOrder:
        """取消等待意图：保留 wait_reason，原因写入 fail_reason 便于后台展示。"""
        order.status = status
        order.fail_reason = reason[:255]
        await self.db.commit()
        await self.db.refresh(order)
        return order

    async def _adjust_waiting_on_release(self, bot, sig: SourceSignal) -> None:
        """带单员平仓/减仓联动：取消或按比例缩减本机器人等待中的入场意图。"""
        if sig.action not in ("close", "reduce"):
            return
        rows = (
            await self.db.execute(
                select(CopyOrder, SourceSignal)
                .join(SourceSignal, SourceSignal.id == CopyOrder.signal_id)
                .where(CopyOrder.bot_id == bot.id, CopyOrder.status == "waiting")
            )
        ).all()
        if not rows:
            return
        changed = False
        contract = None
        for order, row_sig in rows:
            if (row_sig.symbol or "") != (sig.symbol or ""):
                continue
            if sig.action == "close":
                order.status = "canceled"
                order.fail_reason = "带单员已平仓，取消等待入场"
                changed = True
                continue
            if (row_sig.side or "") != (sig.side or ""):
                continue
            try:
                ratio = float(sig.percent) if sig.percent is not None else 0.5
            except (TypeError, ValueError):
                ratio = 0.5
            if ratio >= 1 or ratio <= 0:
                order.status = "canceled"
                order.fail_reason = "带单员已大幅减仓，取消等待入场"
                changed = True
                continue
            new_qty = float(order.qty or 0.0) * (1 - ratio)
            if contract is None:
                contract = await self._get_contract(sig.exchange, sig.symbol)
            if contract is not None and new_qty < contract.min_size:
                order.status = "canceled"
                order.fail_reason = "减仓后低于最小下单量，取消等待入场"
                changed = True
                continue
            order.qty = new_qty
            order.required_margin_usdt = float(order.required_margin_usdt or 0.0) * (1 - ratio)
            note = "带单员减仓，等待数量同步缩减"
            prev = order.wait_reason or ""
            order.wait_reason = (prev if note in prev else f"{prev}；{note}").strip("；")[:64]
            changed = True
        if changed:
            await self.db.commit()

    # ── 账本/账户辅助 ──
    async def _ledger_position_for_signal(
        self, bot: CopyBot, sig: SourceSignal
    ) -> BotPosition | None:
        """按信号方向取机器人账本仓位；方向不明时仅在唯一持仓时回退。"""
        ledger = BotLedgerService(self.db)
        wanted = "long" if (sig.side or "long") == "long" else "short"
        row = await ledger.get_position(bot.id, sig.symbol, wanted)
        if row is not None:
            return row
        rows = await ledger.open_positions(bot.id, sig.symbol)
        if len(rows) == 1:
            return rows[0]
        return None

    async def _cap_by_account(
        self, bot: CopyBot, api_row, api_secret: str, symbol: str, side: str, qty: float
    ) -> float:
        """平/减仓数量上限 = 交易所该方向实际持仓（模拟盘跳过）。"""
        if getattr(bot, "paper", False):
            return qty
        acct_qty = await self._account_position_qty(bot, api_row, api_secret, symbol, side)
        if acct_qty <= 0:
            return 0.0
        if acct_qty + 1e-9 < qty:
            logger.warning(
                "ledger qty exceeds exchange position: bot=%s %s %s ledger=%s account=%s",
                bot.id, symbol, side, qty, acct_qty,
            )
        return min(qty, acct_qty)

    async def _account_position_qty(
        self, bot: CopyBot, api_row, api_secret: str, symbol: str, side: str
    ) -> float:
        """账户该 symbol + 方向的实际持仓量（多空双向持仓按方向分别汇总）。"""
        adapter = get_adapter(bot.exchange)
        positions = await adapter.fetch_positions(
            getattr(api_row, "api_key", "") or "",
            api_secret,
            getattr(api_row, "api_passphrase", "") or "",
        )
        target = (symbol or "").replace("_", "").upper()
        total = 0.0
        for pos in positions:
            if (pos.symbol or "").replace("_", "").upper() != target:
                continue
            if pos.side != side:
                continue
            total += float(pos.qty or 0.0)
        return total

    async def _check_account_consistency(self, bot: CopyBot) -> str | None:
        """同一交易账户被多个机器人共享时，杠杆/保证金模式必须一致。

        Gate/币安等交易所的杠杆与保证金模式是「账户 + 币种」级设置，
        同一币种的两个机器人配置不同会互相覆盖，导致实际杠杆与用户设置不符。
        """
        if getattr(bot, "paper", False) or bot.api_key_id is None:
            return None
        rows = (
            await self.db.execute(
                select(CopyBot).where(
                    CopyBot.api_key_id == bot.api_key_id,
                    CopyBot.paper == False,  # noqa: E712
                    CopyBot.status != "stopped",
                    CopyBot.id != bot.id,
                )
            )
        ).scalars().all()
        for other in rows:
            if (other.margin_mode or "isolated") != (bot.margin_mode or "isolated"):
                return (
                    f"该交易账户已由跟单机器人 #{other.id} 使用，保证金模式"
                    f"（{other.margin_mode}）与当前（{bot.margin_mode}）不一致。"
                    "同一账户同币种需保持一致，请调整配置或改用独立账户"
                )
            if (
                (other.leverage_mode or "fixed") == "fixed"
                and (bot.leverage_mode or "fixed") == "fixed"
                and int(other.leverage or 1) != int(bot.leverage or 1)
            ):
                return (
                    f"该交易账户已由跟单机器人 #{other.id} 使用，固定杠杆"
                    f"（{other.leverage}×）与当前（{bot.leverage}×）不一致。"
                    "同一账户同币种需保持一致，请调整配置或改用独立账户"
                )
        return None

    @asynccontextmanager
    async def _account_lock(self, bot: CopyBot):
        """同一 API Key 下单串行化（跨进程 Redis 锁）。

        Redis 不可用时放行（仅告警），避免基础设施故障导致全部实盘无法平仓/减仓。
        """
        if getattr(bot, "paper", False) or bot.api_key_id is None:
            yield True
            return
        key = f"copy:acct_lock:{bot.api_key_id}"
        client = None
        acquired = True
        held = False
        try:
            from redis import Redis

            client = Redis.from_url(
                self.settings.redis_url, decode_responses=True,
                socket_connect_timeout=0.3, socket_timeout=0.3,
            )
            acquired = False
            for _ in range(10):
                if client.set(key, "1", nx=True, ex=30):
                    acquired = True
                    held = True
                    break
                await asyncio.sleep(0.3)
        except Exception as exc:  # noqa: BLE001
            logger.warning("account lock unavailable, proceed without serialization: %s", exc)
            acquired = True
        try:
            yield acquired
        finally:
            if client is not None:
                try:
                    # 只释放自己真正持有的锁，避免 Redis 超时场景误删别人持有的锁
                    if held:
                        client.delete(key)
                    client.close()
                except Exception:  # noqa: BLE001
                    pass

    # ── helpers ──
    @staticmethod
    def _bot_margin_budget(bot: CopyBot, equity: float) -> float | None:
        """机器人累计保证金预算：none 不限制；fixed 固定 USDT；equity_pct 账户权益百分比。"""
        mode = (getattr(bot, "margin_budget_mode", None) or "none").strip()
        try:
            value = float(getattr(bot, "margin_budget_value", None) or 0.0)
        except (TypeError, ValueError):
            value = 0.0
        if value <= 0:
            return None
        if mode == "fixed":
            return value
        if mode == "equity_pct":
            return max(float(equity or 0.0), 0.0) * value / 100.0
        return None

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
        """固定名义价值表示每一笔 open/add 委托的目标名义仓位，不随带单员比例缩放。"""
        return getattr(bot, "fixed_amount_usdt", None)

    @staticmethod
    def _risk_timestamp(sig) -> datetime:
        """开仓/加仓使用源事件时间，平仓类保留接收时间（且延迟规则本就豁免）。"""
        # ★ 等待入场成交时由执行侧指定「风险评估时刻」，优先级最高（绕过延迟红线误杀）
        forced = getattr(sig, "_risk_received_at", None)
        if forced is not None:
            return forced if forced.tzinfo else forced.replace(tzinfo=timezone.utc)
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
        pos_side: str | None = None,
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
            # 保证金锁定/已实现盈亏/快照全部由机器人账本按真实成交量维护
            fee, estimated = await self._sync_position(
                bot, sig, exec_res, leverage=leverage, pos_side=pos_side
            )
            order.fee_usdt = fee
            order.fee_estimated = estimated
        await self.db.commit()
        await self.db.refresh(order)
        return order

    async def _sync_position(
        self, bot: CopyBot, sig: SourceSignal, exec_res: ExecResult,
        *, leverage: int | None = None, pos_side: str | None = None,
    ) -> tuple[float, bool]:
        """把真实成交写入机器人账本（bot_positions），并由账本刷新 PositionSnapshot。

        ★ 不再以「账户该 symbol 净持仓」为准：同一账户被多个机器人共享时，
        账户持仓无法区分归属，直接按账户数量读写会互相覆盖/误平。
        返回 (fee_usdt, fee_estimated)：估算的手续费由定时对账补差。
        """
        if float(exec_res.filled_qty or 0.0) <= 0:
            return 0.0, False
        # 合约面值：名义价值 = qty × face × price（取不到合约时回退 1）
        face = 1.0
        contract = await self._get_contract(sig.exchange, sig.symbol)
        if contract is not None and contract.face_value_usdt > 0:
            face = contract.face_value_usdt
        side = pos_side or ("long" if (sig.side or "long") == "long" else "short")
        filled = float(exec_res.filled_qty)
        px = float(exec_res.avg_price or 0.0)
        if exec_res.fee_usdt is None:
            fee = filled * face * px * 0.0005
            estimated = True
        else:
            fee = abs(float(exec_res.fee_usdt))
            estimated = False
        await BotLedgerService(self.db).apply_fill(
            bot=bot,
            symbol=sig.symbol,
            side=side,
            action=sig.action,
            filled_qty=filled,
            fill_price=px,
            face=face,
            leverage=int(leverage or bot.leverage or 1),
            fee_usdt=fee,
        )
        return fee, estimated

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

    async def _get_balances(self, bot, api_row, api_secret: str) -> tuple[float, float]:
        """(可用余额, 账户总权益)。权益 = free + locked，用于账户级保证金敞口校验。"""
        if getattr(bot, "paper", False):
            from api.services.paperbroker.service import PaperBroker

            free = await PaperBroker(self.db).get_free_balance(bot.id)
            # 权益 = 可用 + 已占用保证金（与实盘 free+locked 口径一致）
            return free, free + float(bot.virtual_locked_usdt or 0.0)
        adapter = get_adapter(bot.exchange)
        items = await adapter.fetch_balance(
            api_row.api_key, api_secret, getattr(api_row, "api_passphrase", "") or ""
        )
        for item in items:
            if item.asset == "USDT":
                return item.free, item.free + item.locked
        return 0.0, 0.0

    async def _get_free_balance(self, bot, api_row, api_secret: str) -> float:
        free, _ = await self._get_balances(bot, api_row, api_secret)
        return free

    async def _current_position(self, bot, api_row, api_secret, symbol: str) -> dict | None:
        """查询账户持仓（仅对账/调试用；开平仓请用机器人账本，避免共享账户误平）。"""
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
