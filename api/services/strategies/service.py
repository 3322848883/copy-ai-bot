# strategies 模块（M2 T2.6：策略包装 + ★G04 门槛校验）
from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from api.core.errors import ConflictError, NotFoundError, ValidationError
from api.models.audit import AuditEvent
from api.models.signal import Strategy, Trader, TraderProfile

logger = logging.getLogger("signal-saas.strategies")

# ★ G04：带单员上架门槛
G04_MIN_WIN_RATE = 55.0   # 胜率 ≥ 55%
G04_MAX_DRAWDOWN = 30.0   # 回撤 ≤ 30%
G04_MIN_TRADING_DAYS = 30  # 天数 ≥ 30


def format_display_name(nick: str | None, trader_id: str) -> str:
    """★ 统一信号源策略名称标准：昵称（id），如「复利如慢牛（32801）」。"""
    nick = (nick or "").strip()
    if not nick:
        return trader_id
    return f"{nick}（{trader_id}）"


class TraderSelectionPolicy:
    """★ G04 带单员门槛校验：不达标禁止上架；force=true 可跳过但需理由 + audit-log。"""

    def __init__(self, win_rate: float, max_drawdown: float, trading_days: int) -> None:
        self.win_rate = win_rate
        self.max_drawdown = max_drawdown
        self.trading_days = trading_days

    @property
    def passed(self) -> bool:
        return (
            self.win_rate >= G04_MIN_WIN_RATE
            and self.max_drawdown <= G04_MAX_DRAWDOWN
            and self.trading_days >= G04_MIN_TRADING_DAYS
        )

    def failures(self) -> list[str]:
        out: list[str] = []
        if self.win_rate < G04_MIN_WIN_RATE:
            out.append(f"胜率 {self.win_rate}% < 55%")
        if self.max_drawdown > G04_MAX_DRAWDOWN:
            out.append(f"回撤 {self.max_drawdown}% > 30%")
        if self.trading_days < G04_MIN_TRADING_DAYS:
            out.append(f"交易天数 {self.trading_days} < 30")
        return out


@dataclass
class GateResult:
    ok: bool
    failures: list[str]
    forced: bool = False


class StrategyService:
    """策略包装：待选池 Trader → 已添加池 Strategy（★ G04 门槛）。"""

    def __init__(self, db: AsyncSession) -> None:
        self.db = db

    # ── 待选池查询（T2.5）──
    async def list_pending_traders(
        self, exchange: str = "gate", keyword: str | None = None, page: int = 1, size: int = 20
    ) -> tuple[list[dict], int]:
        """已爬取但未上架的带单员（全量爬取数据 + 分页搜索）。"""
        traders = (await self.db.execute(select(Trader).where(Trader.exchange == exchange))).scalars().all()
        listed_ids = set(
            (await self.db.execute(select(Strategy.trader_id))).scalars().all()
        )
        profiles = {
            p.trader_id: p
            for p in (await self.db.execute(select(TraderProfile))).scalars().all()
        }

        rows: list[dict] = []
        for t in traders:
            if t.id in listed_ids:
                continue  # 已添加 → 不属于待选池
            p = profiles.get(t.id)
            if keyword and keyword.lower() not in t.trader_id.lower():
                continue
            rows.append(self._trader_dict(t, p))
        total = len(rows)
        start = (page - 1) * size
        return rows[start : start + size], total

    async def list_listed_strategies(
        self, exchange: str | None = None, status: str | None = None
    ) -> tuple[list[dict], int]:
        """已添加池策略（上架后）。返回全量列表 + 总数，筛选/排序/分页由路由层完成。

        ★ 用户端列表默认只展示 listed：delisted 策略曾漏出到策略广场。
        """
        stmt = select(Strategy).order_by(Strategy.id.desc())
        if exchange:
            stmt = stmt.where(Strategy.source_exchange == exchange)
        if status in ("listed", "paused"):
            stmt = stmt.where(Strategy.status == status)
        else:
            stmt = stmt.where(Strategy.status == "listed")
        strategies = (await self.db.execute(stmt)).scalars().all()

        # ★ 统一收益口径：一次拉取全部画像序列按交易员分组（避免 N+1），
        #   广场卡片与收益曲线同源同口径（profit_chart 每日累计序列）
        series_map: dict[int, list[TraderProfile]] = {}
        if strategies:
            all_profiles = (
                await self.db.execute(
                    select(TraderProfile)
                    .where(TraderProfile.trader_id.in_([s.trader_id for s in strategies]))
                    .order_by(TraderProfile.snapshot_date.asc())
                )
            ).scalars().all()
            for pr in all_profiles:
                series_map.setdefault(pr.trader_id, []).append(pr)

        rows: list[dict] = []
        # ★ 交易所隔离：币安策略只读币安成本/行情，Gate 只读 Gate，避免 ID/符号错配
        live_pairs: list[tuple[str, str | None]] = []
        for s in strategies:
            trader = await self.db.get(Trader, s.trader_id)
            series = series_map.get(s.trader_id, [])
            profile = series[-1] if series else None
            rows.append(self._strategy_dict(s, trader, profile, series))
            if trader is not None:
                live_pairs.append((trader.trader_id, trader.exchange))
        # ★ 实时收益：批量读成本缓存 + 对应交易所公共行情
        from api.services.strategies.live_metrics import read_live_metrics_bulk

        live_map = await read_live_metrics_bulk(live_pairs)
        for row in rows:
            metrics = live_map.get(str(row.get("trader_id_external")))
            row["live_metrics"] = metrics.to_dict() if metrics else None
        return rows, len(rows)

    # ── ★ G04 上架 ──
    async def add_strategy(
        self,
        trader_id: int,
        display_name: str,
        style: str,
        risk_rating: str,
        exchange: str = "gate",
        force: bool = False,
        force_reason: str | None = None,
        actor_id: int | None = None,
    ) -> tuple[Strategy, GateResult]:
        """包装 Trader 为 Strategy。★ G04：门槛校验，force 可跳过但需理由 + audit-log。"""
        trader = await self.db.get(Trader, trader_id)
        if trader is None:
            raise NotFoundError("带单员不存在")

        # ★ 模式A只做公开仓位（2026-08-23 上架闸门）：隐藏仓位的带单员公开渠道无
        #   方向（占比接口无 side、实时持仓接口对 is_hide 返回空），模式A open 信号
        #   回退 long 会反向开仓。硬闸门不可 force 跳过（force 只豁免质量门槛，
        #   数据能力缺失无 override 语义）；合规路径 = 用跟单账户关注该带单员，
        #   sync_followed_leaders 自动以模式B上架（方向真实），或放弃上架。
        #   hide_position 为 null（未知）不拦——信号时会实时补拉方向。
        if trader.hide_position is True:
            raise ValidationError(
                "该带单员已隐藏当前仓位，模式A无方向数据，不能上架。"
                "请用跟单账户关注该带单员（系统自动以模式B上架，方向数据真实），或放弃上架"
            )

        existing = await self.db.scalar(select(Strategy).where(Strategy.trader_id == trader_id))
        if existing:
            raise ConflictError("该带单员已在已添加池")

        profile = (
            await self.db.execute(
                select(TraderProfile)
                .where(TraderProfile.trader_id == trader_id)
                .order_by(TraderProfile.snapshot_date.desc())
                .limit(1)
            )
        ).scalars().first()

        win_rate = profile.win_rate_all if profile else 0.0
        drawdown = profile.max_drawdown if profile else 0.0
        days = profile.trading_days if profile else 0
        policy = TraderSelectionPolicy(win_rate, drawdown, days)

        gate = GateResult(ok=policy.passed, failures=[] if policy.passed else policy.failures())
        if not policy.passed and not force:
            raise ValidationError("带单员未达上架门槛: " + "; ".join(policy.failures()))

        strategy = Strategy(
            trader_id=trader_id,
            source_exchange=exchange,
            # ★ 管理员可自定义名称：传入非空则用自定义名，否则回退默认「昵称（id）」
            display_name=(display_name or "").strip() or format_display_name(trader.name, trader.trader_id),
            style=style,
            risk_rating=risk_rating,
            status="listed",
        )
        self.db.add(strategy)
        if force:
            gate.forced = True
            # audit-log 强制跳过留痕
            self.db.add(
                AuditEvent(
                    actor_id=actor_id,
                    action="strategy.force_list",
                    target_type="strategy",
                    target_id=str(trader_id),
                    before=None,
                    after=json.dumps({"failures": policy.failures(), "reason": force_reason or ""}),
                    reason=force_reason or "",
                    created_at=datetime.now(timezone.utc),
                )
            )
        await self.db.commit()
        await self.db.refresh(strategy)
        return strategy, gate

    async def update_status(self, strategy_id: int, status: str, actor_id: int | None = None) -> Strategy:
        """下架 / 暂停 / 恢复。"""
        if status not in ("listed", "paused", "delisted"):
            raise ValidationError("status 非法")
        strategy = await self.db.get(Strategy, strategy_id)
        if strategy is None:
            raise NotFoundError("策略不存在")
        strategy.status = status
        self.db.add(
            AuditEvent(
                actor_id=actor_id,
                action=f"strategy.{status}",
                target_type="strategy",
                target_id=str(strategy_id),
                before=json.dumps({"status": "listed" if status != "listed" else "paused"}),
                after=json.dumps({"status": status}),
                created_at=datetime.now(timezone.utc),
            )
        )
        await self.db.commit()
        await self.db.refresh(strategy)
        return strategy

    # ── ★ 完全自动：我账户跟单的交易员 → 策略广场展示项 ──
    async def ensure_followed_strategy(self, trader_id: int, display_name: str, exchange: str = "gate") -> Strategy:
        """确保「我账户跟单的交易员」有 listed 策略（完全自动，跳过 G04 门槛）。

        策略广场只展示我账户跟单的交易员：跟单了谁就展示谁，无需后台审核。
        """
        trader = await self.db.get(Trader, trader_id)
        std_name = format_display_name(trader.name if trader else None, trader.trader_id if trader else str(trader_id))
        existing = await self.db.scalar(select(Strategy).where(Strategy.trader_id == trader_id))
        if existing:
            # ★ 管理员已自定义名称（name_customized=True）→ 同步不覆盖；否则保持默认「昵称（id）」
            if not existing.name_customized and existing.display_name != std_name:
                existing.display_name = std_name
            # ★ 重新跟单：模式2 管辖恢复（此前被 delist_unfollowed 下架的 B 类）
            if existing.source != "B":
                existing.source = "B"
            if existing.status != "listed":
                existing.status = "listed"
                await self.db.flush()
            return existing
        strategy = Strategy(
            trader_id=trader_id,
            source_exchange=exchange,
            display_name=std_name,
            style="trend",
            risk_rating="mid",
            status="listed",
            source="B",
        )
        self.db.add(strategy)
        await self.db.flush()
        return strategy

    async def delist_unfollowed(self, followed_trader_ids: set[int]) -> int:
        """把不再跟单的交易员策略自动下架（策略广场只保留我账户跟单的交易员）。

        ★ 只下架 source='B'（跟单同步自动上架）的策略；'A'（公开广场 G04 审核上架）
        是管理员人工决策，跟单关系变化不得自动下架——否则模式1 上架活不过一个同步周期。
        ★ 只处理 Gate（source_exchange='gate'）：本方法由 Gate 跟单发现任务调用，
          若不加交易所过滤，会把币安等其他所的 source='B' 策略误下架。
        """
        strategies = (
            await self.db.execute(
                select(Strategy).where(
                    Strategy.status == "listed",
                    Strategy.source == "B",
                    Strategy.source_exchange == "gate",
                )
            )
        ).scalars().all()
        count = 0
        for s in strategies:
            if s.trader_id not in followed_trader_ids:
                s.status = "delisted"
                count += 1
        if count:
            await self.db.flush()
        return count

    # ── 策略详情（T2.10/T2.11 ★ G21 缓存兜底）──
    async def get_strategy_detail(self, strategy_id: int) -> dict:
        """策略详情 + 画像（★ G21：is_stale / placeholder 兜底）。"""
        strategy = await self.db.get(Strategy, strategy_id)
        if strategy is None:
            raise NotFoundError("策略不存在")
        # ★ 已下架策略详情页 404：delisted 不再对外暴露（paused 保留，存量跟单仍可见）
        if strategy.status == "delisted":
            raise NotFoundError("策略已下架")
        trader = await self.db.get(Trader, strategy.trader_id)

        # ★ 统一收益口径：详情页与广场/曲线同源（完整每日序列 → 区间收益）
        series = (
            await self.db.execute(
                select(TraderProfile)
                .where(TraderProfile.trader_id == strategy.trader_id)
                .order_by(TraderProfile.snapshot_date.asc())
            )
        ).scalars().all()
        profile = series[-1] if series else None

        # ★ G21：画像兜底
        from datetime import date

        today = date.today()
        if profile is None:
            profile_state = {"is_stale": False, "placeholder": True}
            profile_payload = None
        elif profile.snapshot_date == today:
            profile_state = {"is_stale": False, "placeholder": False}
            profile_payload = profile
        else:
            # 昨日数据 + 标注
            profile_state = {"is_stale": True, "placeholder": False}
            profile_payload = profile

        data = self._strategy_dict(strategy, trader, profile_payload, series)
        data["profile_state"] = profile_state
        positions, recent_orders, pos_source = await self._signal_replay(trader)
        data["positions"] = positions
        data["positions_source"] = pos_source  # live=实时持仓(数量) / baseline=占比 / replay=信号重放
        data["recent_orders"] = recent_orders
        # ★ 已平仓记录（close_position 接口采集）：真实方向/已实现盈亏/开平仓均价，
        #   数据质量远高于信号重放（无价格无盈亏）；对隐藏交易员同样有数据
        data["closed_trades"] = await self._closed_trades(trader)
        # ★ 实时收益指标：与 positions 同一份 live 缓存，口径统一（无缓存 → None）
        from api.services.strategies.live_metrics import read_live_metrics

        live = await read_live_metrics(trader.trader_id, trader.exchange) if trader is not None else None
        data["live_metrics"] = live.to_dict() if live is not None else None
        return data

    async def _closed_trades(self, trader: Trader | None, limit: int = 50) -> list[dict]:
        """已平仓记录（Gate close_position 采集入库，按平仓时间倒序）。"""
        if trader is None:
            return []
        from api.models.signal import ClosedPosition

        rows = (
            (
                await self.db.execute(
                    select(ClosedPosition)
                    .where(ClosedPosition.trader_id == trader.id)
                    .order_by(ClosedPosition.close_time.desc().nullslast(), ClosedPosition.id.desc())
                    .limit(limit)
                )
            )
            .scalars()
            .all()
        )
        return [
            {
                "id": r.id,
                "symbol": r.symbol,
                "side": r.side,
                "action": "close",
                "qty": r.qty,
                "price": r.close_price,
                "entry_price": r.entry_price,
                "close_price": r.close_price,
                "pnl": r.profit,
                "profit": r.profit,
                "profit_rate": r.profit_rate,
                "leverage": r.leverage,
                "margin_usdt": r.margin,
                "opened_at": r.open_time.isoformat() if r.open_time else None,
                "executed_at": r.close_time.isoformat() if r.close_time else None,
            }
            for r in rows
        ]

    async def _signal_replay(self, trader: Trader | None, limit: int = 50) -> tuple[list[dict], list[dict], str]:
        """按时间重放该带单员信号流：正序推算当前持仓，倒序取最近交易记录。

        positions 数据源优先级（2026-08-20）：
        1. live：实时持仓缓存（trader/position 接口，qty 为真实数量，方向/价格/盈亏真实）
        2. baseline：占比基线（gate:feed:state:A:{tid}，qty 为仓位占比%，无方向）
        3. replay：信号重放推算（qty 为占比%，多数字段 None）
        recent_orders：最近 limit 条信号事件（时间/币对/动作/方向/占比）。
        """
        if trader is None:
            return [], [], "replay"
        from api.models.signal import SourceSignal

        rows = (
            (
                await self.db.execute(
                    select(SourceSignal)
                    .where(SourceSignal.source_trader_id == trader.trader_id, SourceSignal.dropped == False)  # noqa: E712
                    .order_by(SourceSignal.received_at.desc(), SourceSignal.id.desc())
                    .limit(2000)
                )
            )
            .scalars()
            .all()
        )
        # ★ 取最近 2000 条后反转为正序（原 asc+limit 会截掉最新记录：信号量
        #   超过 2000 的交易员，refresh 兜底的历史交易行永远进不了详情页）
        rows = list(reversed(rows))

        def pct(s) -> float | None:
            """信号占比 → 百分比；None/0/超界（模式B张数混入）→ None。"""
            p = getattr(s, "percent", None)
            try:
                p = float(p) if p is not None else None
            except (TypeError, ValueError):
                return None
            if p is None or p <= 0 or p > 1:
                return None
            return round(p * 100, 2)

        baseline = await self._read_baseline(trader.trader_id)
        live = await self._read_live_positions(trader.trader_id)
        pos_source = "replay"
        if live is not None:
            # ★ 实时持仓缓存优先（trader/position 接口，与 Gate 网页"当前持仓"同源）：
            #   真实方向（long/short）/数量/开仓均价/标记价/未实现盈亏全有——
            #   占比基线无方向（side 恒 long）、无价格盈亏，只能作退化兜底。
            #   有跟单策略 poll 每轮(~50s)刷新；无跟单策略 refresh 每 30 分钟兜底。
            positions = live
            pos_source = "live"
        elif baseline:
            pos_source = "baseline"
            positions = [
                {
                    "symbol": sym,
                    "side": "long",
                    "qty": round(v * 100, 2),
                    "entry_price": None,
                    "mark_price": None,
                    "unrealized_pnl": None,
                    "notional_usdt": None,
                    "leverage": None,
                    "margin_usdt": None,
                    "opened_at": None,
                }
                for sym, v in sorted(baseline.items(), key=lambda kv: -kv[1])
            ]
        else:
            held: dict[str, dict] = {}
            for s in rows:
                if s.action == "close":
                    held.pop(s.symbol, None)
                else:
                    held[s.symbol] = {
                        "symbol": s.symbol,
                        "side": s.side or "long",
                        "qty": pct(s),
                        "entry_price": None,
                        "mark_price": None,
                        "unrealized_pnl": None,
                        "notional_usdt": None,
                        "leverage": None,
                        "margin_usdt": None,
                        "opened_at": (s.opened_at or s.received_at).isoformat() if (s.opened_at or s.received_at) else None,
                    }
            positions = list(held.values())
        recent_orders = [
            {
                "id": s.id,
                "symbol": s.symbol,
                "action": s.action,
                "side": s.side,
                "qty": pct(s),
                "price": None,
                "pnl": None,
                "status": "filled",
                # ★ 真实交易时间 opened_at 优先：received_at 是入库时刻（refresh 批量
                #   补拉历史记录时全批挤在同一秒），展示它会让交易记录时间与
                #   带单员实际开仓时间完全对不上
                "executed_at": (s.opened_at or s.received_at).isoformat() if (s.opened_at or s.received_at) else None,
            }
            for s in reversed(rows[-limit:])
        ]
        return positions, recent_orders, pos_source

    @staticmethod
    async def _read_live_positions(trader_id: str, max_age_s: float = 2400) -> list[dict] | None:
        """读实时持仓缓存（Gate poll/refresh 或币安 poller 写入，TTL 40 分钟）。

        返回非空持仓列表（真实方向/价格/盈亏）；空列表/缺失/过期/Redis 故障 → None
        （回退占比基线——空列表多为带单员隐藏持仓 is_hide，占比视图比空白更友好）。
        """
        import json
        import time as _time

        try:
            import redis.asyncio as aioredis

            from api.core.config import get_settings

            r = aioredis.from_url(get_settings().redis_url, decode_responses=True)
            try:
                raw = await r.get(f"gate:leader:live_pos:{trader_id}")
                if not raw:
                    # ★ 币安交易员：binance_poller 每轮写持仓快照（含名义/保证金/杠杆）
                    raw = await r.get(f"binance:leader:live_pos:{trader_id}")
                if not raw:
                    # ★ OKX：okx.positions 每 60s 写持仓快照（含名义/保证金/杠杆）
                    raw = await r.get(f"okx:leader:live_pos:{trader_id}")
            finally:
                await r.aclose()
            if not raw:
                return None
            d = json.loads(raw)
            ts = d.get("ts")
            if ts is not None and (_time.time() - float(ts)) > max_age_s:
                return None
            pos = d.get("positions")
            return pos if isinstance(pos, list) and pos else None
        except Exception:  # noqa: BLE001 缓存缺失不阻断详情
            return None

    @staticmethod
    async def _read_baseline(trader_id: str, max_age_s: float = 2400) -> dict[str, float] | None:
        """读模式A差分基线快照 {symbol: 占比}（Redis 故障/无基线/过期返回 None，退回信号重放）。

        ★ 新鲜度窗口 2400s：poll 监控的交易员基线每秒更新（远新鲜于窗口）；
        无机器人监控的上架策略由 refresh_listed_profiles 每 30 分钟重写基线
        （2026-08-20 详情数据兜底），窗口须 ≥ 刷新周期+容错。策略下架/转入
        模式B镜像后基线停止更新，超窗自动退回信号重放，不展示冻结持仓。
        """
        import time as _time

        try:
            import redis.asyncio as aioredis

            from api.core.config import get_settings

            r = aioredis.from_url(get_settings().redis_url, decode_responses=True)
            try:
                raw = await r.get(f"gate:feed:state:A:{trader_id}")
            finally:
                await r.aclose()
            if not raw:
                return None
            d = json.loads(raw)
            ts = d.get("ts")
            if ts is not None and (_time.time() - float(ts)) > max_age_s:
                return None
            pos = d.get("pos")
            return pos if isinstance(pos, dict) and pos else None
        except Exception:  # noqa: BLE001 基线缺失不阻断详情
            return None

    # ── 收益曲线（币安：官方四区间序列；Gate：每日画像快照 roi_all）──
    async def get_equity_curve(self, strategy_id: int) -> dict:
        """返回按日期升序的累计收益曲线（%），支持 7d/30d/90d/历史 四档。"""
        strategy = await self.db.get(Strategy, strategy_id)
        if strategy is None:
            raise NotFoundError("策略不存在")

        # ★ 币安：官方 chart-data 四区间独立序列（7D/30D/90D/180D），与详情页一致。
        #   绝不能从 180D 曲线切片归一化——官方各区间是独立计算的。
        trader = await self.db.get(Trader, strategy.trader_id)
        if trader is not None and trader.exchange == "binance":
            from api.services.strategies.binance_roi import read_binance_roi

            cached = await read_binance_roi(trader.trader_id)
            if cached and cached.get("all"):
                points = cached["all"]
                return {
                    "points": points,
                    "ranges": {k: cached.get(k, []) for k in ("7d", "30d", "90d", "all")},
                    "total_points": len(points),
                }

        rows = (
            await self.db.execute(
                select(TraderProfile)
                .where(TraderProfile.trader_id == strategy.trader_id)
                .order_by(TraderProfile.snapshot_date.asc())
            )
        ).scalars().all()
        if not rows:
            return {"points": [], "ranges": {"7d": [], "30d": [], "90d": [], "all": []}}

        points = [
            {"date": p.snapshot_date.isoformat(), "value": round(p.roi_all or 0.0, 2)}
            for p in rows
        ]

        def _rel(sub: list[dict]) -> list[dict]:
            """区间归一化：各点相对区间起点的收益变化（起点 0）。

            原实现直接切片累计 roi_all 曲线——前端"区间收益"标签显示的是总收益
            而非区间收益，且快照不足 7 条时四个 Tab 完全相同；归一化后各区间
            值域 = 区间内真实涨跌，随快照积累自然分化。
            """
            if not sub:
                return []
            base = sub[0]["value"]
            return [
                {"date": pt["date"], "value": round(pt["value"] - base, 2)}
                for pt in sub
            ]

        n = len(points)
        ranges = {
            "7d": _rel(points[-7:]),
            "30d": _rel(points[-30:]),
            "90d": _rel(points[-90:]),
            # 历史保留绝对累计曲线（带单员开户至今总收益形状）
            "all": points,
        }
        return {"points": points, "ranges": ranges, "total_points": n}

    # ── helpers ──
    def _trader_dict(self, t: Trader, p: TraderProfile | None) -> dict:
        return {
            "id": t.id,
            "exchange": t.exchange,
            "trader_id": t.trader_id,
            "name": format_display_name(t.name, t.trader_id),
            "roi_7d": p.roi_7d or 0 if p else 0,
            "roi_30d": p.roi_30d or 0 if p else 0,
            "roi_90d": p.roi_90d or 0 if p else 0,
            "roi_all": p.roi_all or 0 if p else 0,
            "win_rate_30d": p.win_rate_30d or 0 if p else 0,
            "win_rate_all": p.win_rate_all or 0 if p else 0,
            "max_drawdown": p.max_drawdown or 0 if p else 0,
            "trading_days": p.trading_days or 0 if p else 0,
            "followers": (t.followers if t.followers else 0),
        }

    def _series_metrics(self, series: list[TraderProfile]) -> dict:
        """从每日画像序列推导统一收益指标（profit_chart 口径，与 /equity 曲线同源）。

        区间收益 = 末点累计 − 区间起点累计（simple 累计口径，与曲线对应 Tab 末点一致）；
        序列不足 2 点（仅当天快照）→ 回退带单员详情口径（source=leader_detail）。
        """
        if not series:
            return {"source": "none", "sparkline": []}
        vals = [round(p.roi_all or 0.0, 2) for p in series]
        n = len(vals)
        last = vals[-1]
        spark = [
            {"date": p.snapshot_date.isoformat(), "value": round(p.roi_all or 0.0, 2)}
            for p in series
        ]
        # 降采样：超过 60 点按步长抽稀（保证末点）
        if len(spark) > 60:
            step = len(spark) / 60
            spark = [spark[int(i * step)] for i in range(60)]
            spark[-1] = {
                "date": series[-1].snapshot_date.isoformat(),
                "value": round(series[-1].roi_all or 0.0, 2),
            }
        if n < 2:
            return {"roi_all": last, "sparkline": spark, "source": "leader_detail"}

        def _interval(idx: int) -> float:
            base = vals[max(0, n - idx)] if n > idx else vals[0]
            return round(last - base, 2)

        return {
            "roi_7d": _interval(7),
            "roi_30d": _interval(30),
            "roi_all": last,
            "sparkline": spark,
            "source": "profit_chart",
        }

    def _strategy_dict(
        self,
        s: Strategy,
        t: Trader | None,
        p: TraderProfile | None,
        series: list[TraderProfile] | None = None,
    ) -> dict:
        m = self._series_metrics(series or [])
        # ★ 币安：区间收益以官方 chart-data 为准（各区间独立口径），
        #   不能用 roi_all 序列切片推导；Gate 仍用序列口径保持卡片与曲线一致
        is_binance = t is not None and t.exchange == "binance"

        def _pick(key: str, attr: str) -> float:
            if is_binance and p is not None:
                official = getattr(p, attr, None)
                if official:
                    return official
            v = m.get(key)
            if v is not None:
                return v
            return (getattr(p, attr) or 0) if p else 0

        return {
            "id": s.id,
            "trader_id": s.trader_id,
            "exchange": s.source_exchange,
            "display_name": s.display_name,
            "description": s.description,
            "style": s.style,
            "risk_rating": s.risk_rating,
            "status": s.status,
            "roi_7d": _pick("roi_7d", "roi_7d"),
            "roi_30d": _pick("roi_30d", "roi_30d"),
            "roi_90d": p.roi_90d or 0 if p else 0,
            "roi_all": _pick("roi_all", "roi_all"),
            "sparkline": m.get("sparkline", []),
            "roi_source": m.get("source", "none"),
            "win_rate_30d": p.win_rate_30d or 0 if p else 0,
            "win_rate_all": p.win_rate_all or 0 if p else 0,
            "max_drawdown": p.max_drawdown or 0 if p else 0,
            "trading_days": p.trading_days or 0 if p else 0,
            "followers": (t.followers if t and t.followers else 0),
            "source": s.source,
            "hide_position": (t.hide_position if t else None),
            "follow_enabled": bool(s.follow_enabled),
            "trader_id_external": t.trader_id if t else None,
        }
