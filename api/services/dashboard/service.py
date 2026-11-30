# dashboard 模块（M6 P0：首页数据看板聚合）
from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timedelta, timezone

import httpx
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from api.models.bot import CopyBot, CopyOrder, PositionSnapshot
from api.models.signal import Strategy
from api.models.user import ApiKey
from api.services.billing.service import BillingService
from api.services.bots.service import BotService
from api.services.ledger.service import LedgerService

logger = logging.getLogger("signal-saas.dashboard")

# 首页实时行情：Gate 公开 ticker（免鉴权）。进程内缓存 10s；任何异常返回空列表（前端隐藏区块，绝不造假数据）
_TICKER_PAIRS = ["BTC_USDT", "ETH_USDT", "SOL_USDT", "DOGE_USDT"]
_TICKER_TTL = 10.0
_ticker_cache: list[dict] = []
_ticker_fetched_at: float = 0.0
_ticker_lock = asyncio.Lock()

# 「今日收益」按北京时间自然日统计（用户主要在国内；UTC 日界会让今日在上午 8 点才切换）
_CST = timezone(timedelta(hours=8))


def _cst_today_start_utc() -> datetime:
    start = datetime.now(_CST).replace(hour=0, minute=0, second=0, microsecond=0)
    return start.astimezone(timezone.utc)


# 账户总资产缓存（user_id → (monotonic, usdt|None)）；交易所私有 API 不宜每次看板刷新都打
_ASSETS_TTL = 60.0
_assets_cache: dict[int, tuple[float, float | None]] = {}


async def _fetch_tickers() -> list[dict]:
    """并发拉取 Gate 现货公开行情，失败/超时返回 []。"""
    global _ticker_cache, _ticker_fetched_at

    async def _get_pair(client: httpx.AsyncClient, pair: str) -> dict | None:
        r = await client.get("/spot/tickers", params={"currency_pair": pair})
        r.raise_for_status()
        items = r.json()
        if not isinstance(items, list) or not items:
            return None
        t = items[0]
        return {
            "symbol": pair,
            "price": float(t["last"]),
            "change_pct": round(float(t.get("change_percentage") or 0), 2),
        }

    now = time.monotonic()
    if _ticker_cache and now - _ticker_fetched_at < _TICKER_TTL:
        return _ticker_cache
    async with _ticker_lock:
        if _ticker_cache and time.monotonic() - _ticker_fetched_at < _TICKER_TTL:
            return _ticker_cache
        try:
            async with httpx.AsyncClient(base_url="https://api.gateio.ws/api/v4", timeout=8.0) as client:
                rows = await asyncio.gather(*(_get_pair(client, p) for p in _TICKER_PAIRS), return_exceptions=True)
            out = [r for r in rows if isinstance(r, dict)]
            if out:
                _ticker_cache = out
                _ticker_fetched_at = time.monotonic()
            return out
        except Exception:  # noqa: BLE001 行情失败不影响看板其余数据
            return []


class DashboardService:
    """首页数据看板：4 指标卡 + 新手引导 + 我的跟单 + 实时行情 + 最近订单。"""

    def __init__(self, db: AsyncSession) -> None:
        self.db = db

    async def get_dashboard(self, user_id: int) -> dict:
        ledger = LedgerService(self.db)
        balance = await ledger.balance(user_id)

        bots = await BotService(self.db).list(user_id)
        running = [b for b in bots if b["status"] == "active"]
        total_pnl = sum(b["pnl"]["unrealized_pnl_usdt"] for b in bots)

        # ★ 跟单收益：只统计实盘机器人（模拟盘初始资金是虚拟的，计入会误导）
        #   多账户/多机器人不会重复计算——每个仓位只属于一个机器人，按机器人求和即可。
        live_bots = [b for b in bots if not b.get("paper")]
        live_realized = sum(float(b["pnl"].get("realized_pnl_usdt") or 0) for b in live_bots)
        live_unrealized = sum(float(b["pnl"].get("unrealized_pnl_usdt") or 0) for b in live_bots)
        total_profit = round(live_realized + live_unrealized, 2)
        today_realized = await self._today_realized(user_id)
        # 总资产（实盘账户 USDT 合计）与行情并发查询；拿不到资产时收益率为 None
        tickers, total_assets = await asyncio.gather(_fetch_tickers(), self._total_assets(user_id))
        profit_rate = (
            round(total_profit / total_assets * 100, 2)
            if total_assets is not None and total_assets > 0
            else None
        )
        today_profit_rate = (
            round(today_realized / total_assets * 100, 2)
            if total_assets is not None and total_assets > 0
            else None
        )

        # 订阅
        sub = await BillingService(self.db).get_active_subscription(user_id)
        sub_info = {"active": False}
        if sub is not None:
            expires = sub.expires_at
            if expires.tzinfo is None:
                expires = expires.replace(tzinfo=timezone.utc)
            days_left = max(0, (expires - datetime.now(timezone.utc)).days)
            sub_info = {
                "active": True,
                "plan_id": sub.plan_id,
                "expires_at": expires.isoformat(),
                "days_left": days_left,
            }

        # 新手引导（G23：has_api + has_bot 时隐藏）
        has_api = await self.db.scalar(
            select(ApiKey.id).where(ApiKey.user_id == user_id).limit(1)
        ) is not None
        has_bot = len(bots) > 0
        onboarding = {
            "has_api": has_api,
            "has_bot": has_bot,
            "step": 3 if has_bot else (2 if has_api else 1),
        }

        recent_orders = await self._recent_orders(user_id)

        return {
            "metrics": {
                "available_usdt": balance["available_usdt"],
                "total_reward_usdt": balance["total_usdt"],
                "running_bots": len(running),
                "total_bots": len(bots),
                "total_pnl_usdt": round(total_pnl, 2),
                # 累计跟单收益 = 已实现 + 当前浮动（仅实盘）
                "total_profit_usdt": total_profit,
                # 收益率 = 累计收益 / 实盘账户总资产（USDT 合计）
                "profit_rate_pct": profit_rate,
                "total_assets_usdt": total_assets,
                # 今日已实现收益（北京时间 0 点起，仅实盘）
                "today_profit_usdt": today_realized,
                # 今日收益率 = 今日已实现收益 / 实盘账户总资产
                "today_profit_rate_pct": today_profit_rate,
                "subscription": sub_info,
            },
            "onboarding": onboarding,
            "bots": bots,
            "recent_orders": recent_orders,
            "tickers": tickers,
        }

    async def _total_assets(self, user_id: int) -> float | None:
        """实盘账户 USDT 总资产（多账户汇总；无账户/全部查询失败 → None）。

        与 /v1/apikeys/balances 同源（free + locked）。缓存 60s，避免每次刷新打交易所私有 API。
        """
        now = time.monotonic()
        hit = _assets_cache.get(user_id)
        if hit is not None and now - hit[0] < _ASSETS_TTL:
            return hit[1]

        from api.exchange_clients.registry import get_adapter
        from api.models.user import ApiKey
        from api.services.apikeyvault.service import decrypt_credentials

        rows = (
            await self.db.execute(
                select(ApiKey).where(ApiKey.user_id == user_id, ApiKey.status == "active")
            )
        ).scalars().all()

        total: float | None = None
        if rows:
            async def _one(k: ApiKey) -> float | None:
                try:
                    api_key, api_secret, passphrase = decrypt_credentials(None, k)
                    items = await get_adapter(k.exchange).fetch_balance(api_key, api_secret, passphrase)
                    return sum(
                        float(i.free) + float(i.locked)
                        for i in items
                        if str(i.asset).upper() == "USDT"
                    )
                except Exception as exc:  # noqa: BLE001 单账户失败不影响其它账户
                    logger.warning("dashboard 查询账户余额失败 api_key_id=%s: %s", k.id, exc)
                    return None

            vals = await asyncio.gather(*(_one(k) for k in rows))
            ok = [v for v in vals if v is not None]
            if ok:
                total = round(sum(ok), 2)

        _assets_cache[user_id] = (now, total)
        return total

    async def _today_realized(self, user_id: int) -> float:
        """北京时间今日已实现盈亏（仅实盘）。

        以平仓快照的 updated_at 作为平仓时间：仓行平仓后不再更新，updated_at ≈ 平仓时刻。
        """
        value = await self.db.scalar(
            select(func.coalesce(func.sum(PositionSnapshot.realized_pnl), 0.0))
            .join(CopyBot, CopyBot.id == PositionSnapshot.bot_id)
            .where(
                CopyBot.user_id == user_id,
                CopyBot.paper.is_(False),
                PositionSnapshot.is_open.is_(False),
                PositionSnapshot.updated_at >= _cst_today_start_utc(),
            )
        )
        return round(float(value or 0.0), 2)

    async def _recent_orders(self, user_id: int, limit: int = 8) -> list[dict]:
        """最近跟单订单：按用户机器人关联 CopyOrder，倒序取最近 limit 条。"""
        bot_ids = (
            await self.db.execute(select(CopyBot.id).where(CopyBot.user_id == user_id))
        ).scalars().all()
        if not bot_ids:
            return []
        rows = (
            await self.db.execute(
                select(CopyOrder)
                .where(CopyOrder.bot_id.in_(bot_ids))
                .order_by(CopyOrder.id.desc())
                .limit(limit)
            )
        ).scalars().all()
        bots = {
            b.id: b
            for b in (
                await self.db.execute(select(CopyBot).where(CopyBot.id.in_(bot_ids)))
            ).scalars().all()
        }
        strategy_names = {
            s.id: s.display_name
            for s in (
                await self.db.execute(select(Strategy).where(Strategy.id.in_([b.strategy_id for b in bots.values()])))
            ).scalars().all()
        }
        out = []
        for o in rows:
            bot = bots.get(o.bot_id)
            out.append(
                {
                    "id": o.id,
                    "bot_id": o.bot_id,
                    "strategy_name": strategy_names.get(bot.strategy_id) if bot else None,
                    "action": o.action,
                    "qty": o.qty,
                    "filled_qty": o.filled_qty,
                    "avg_price": o.avg_price,
                    "exchange_order_id": o.exchange_order_id,
                    "client_order_id": o.client_order_id,
                    "status": o.status,
                    "failure_category": o.failure_category,
                    "fail_reason": o.fail_reason,
                    "latency_ms": o.latency_ms,
                    "created_at": o.created_at.isoformat() if o.created_at else None,
                    "executed_at": o.executed_at.isoformat() if o.executed_at else None,
                }
            )
        return out
