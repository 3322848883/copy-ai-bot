# 币安带单榜画像同步（每日 01:10，紧随 00:30 平仓回补之后）
"""币安官方带单榜 → TraderProfile 快照。

为什么需要本任务：
  - 平仓回补（profile.backfill_binance）只能给出「按 aum 折算」的 ROI 与胜率，
    口径与榜单/前台展示不一致（且 aum 缺失时 ROI 记 0）；
  - 策略广场展示的是带单榜口径（7D/30D/90D ROI、胜率、最大回撤、跟单人数），
    本任务直接读取榜单，保证价格/收益与币安官方页面一致。
  - 仅刷新已在库的币安交易员（不自动上架陌生人）；单位与 Gate 画像一致：
    ROI/胜率/回撤均为「百分数」（如 231.3 表示 231.3%）。
"""
from __future__ import annotations

import asyncio
import logging
import math
from datetime import date, datetime, timezone

import httpx
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert

from api.core.config import get_settings
from api.workers.celery_app import celery_app

logger = logging.getLogger("signal-saas.workers.binance_leaderboard")

LIST_URL = "https://www.binance.com/bapi/futures/v1/friendly/future/copy-trade/home-page/query-list"
HEADERS = {
    "User-Agent": "Mozilla/5.0",
    "Content-Type": "application/json",
    "clienttype": "web",
    "lang": "zh-CN",
}
PAGE_SIZE = 50


def _profile_values(item30: dict, item7: dict | None = None, item90: dict | None = None) -> dict:
    """榜单条目 → 当日画像字段（百分数口径，与 Gate 一致）。"""
    item7 = item7 or {}
    item90 = item90 or {}

    def _f(item: dict, key: str) -> float:
        try:
            return float(item.get(key) or 0)
        except (TypeError, ValueError):
            return 0.0

    start_ms = item30.get("startTime")
    days = 0
    if start_ms:
        try:
            days = max(0, int((datetime.now(timezone.utc).timestamp() * 1000 - int(start_ms)) / 86_400_000))
        except (TypeError, ValueError):
            days = 0
    return {
        "roi_7d": _f(item7, "roi"),
        "roi_30d": _f(item30, "roi"),
        "roi_90d": _f(item90, "roi"),
        # 累计 ROI 榜单无该口径：用 90D 兜底（与人工上架时一致）
        "roi_all": _f(item90, "roi") or _f(item30, "roi"),
        "win_rate_30d": _f(item30, "winRate"),
        "win_rate_all": _f(item30, "winRate"),
        "max_drawdown": _f(item30, "mdd"),
        "trading_days": days,
    }


async def _fetch_period(client: httpx.AsyncClient, time_range: str, pages: int) -> dict[str, dict]:
    rows: dict[str, dict] = {}
    for page in range(1, pages + 1):
        body = {
            "pageNumber": page,
            "pageSize": PAGE_SIZE,
            "timeRange": time_range,
            "dataType": "ROI",
            "hideFull": False,
            "nickname": "",
            "order": "DESC",
            "portfolioType": "PUBLIC",
            "groupType": "ALL",
        }
        resp = await client.post(LIST_URL, json=body)
        resp.raise_for_status()
        data = (resp.json() or {}).get("data") or {}
        for item in data.get("list") or []:
            pid = str(item.get("leadPortfolioId") or "")
            if pid:
                rows[pid] = item
    return rows


async def run_binance_leaderboard_sync(limit: int = 200) -> int:
    """刷新库内币安交易员的榜单画像，返回更新条数。"""
    from api.db.session import get_session_factory
    from api.models.signal import Trader, TraderProfile

    settings = get_settings()
    pages = max(1, min(4, math.ceil(max(limit, 1) / PAGE_SIZE)))
    client_kwargs: dict = {"timeout": httpx.Timeout(25.0), "headers": HEADERS}
    if settings.binance_proxy_url:
        client_kwargs["proxy"] = settings.binance_proxy_url

    async with httpx.AsyncClient(**client_kwargs) as client:
        m7 = await _fetch_period(client, "7D", pages)
        m30 = await _fetch_period(client, "30D", pages)
        m90 = await _fetch_period(client, "90D", pages)

    factory = get_session_factory()
    updated = 0
    async with factory() as db:
        traders = (await db.execute(select(Trader).where(Trader.exchange == "binance"))).scalars().all()
        for trader in traders:
            item30 = m30.get(str(trader.trader_id))
            if item30 is None:
                continue  # 榜单未见（已关闭/不在前 N）：保留原画像，不臆造
            nick = item30.get("nickname")
            if nick and nick != trader.name:
                trader.name = nick
            trader.followers = int(item30.get("currentCopyCount") or trader.followers or 0)
            values = {
                "trader_id": trader.id,
                "snapshot_date": date.today(),
                **_profile_values(item30, m7.get(str(trader.trader_id)), m90.get(str(trader.trader_id))),
            }
            stmt = pg_insert(TraderProfile).values(**values)
            stmt = stmt.on_conflict_do_update(
                constraint="uq_trader_profile_date",
                set_={k: v for k, v in values.items() if k not in ("trader_id", "snapshot_date")},
            )
            await db.execute(stmt)
            updated += 1
        await db.commit()
    logger.info("binance leaderboard profiles synced: %s/%s", updated, len(traders))
    return updated


@celery_app.task(name="profile.sync_binance_leaderboard")
def sync_binance_leaderboard(limit: int = 200) -> int:
    """Celery 入口：每日 01:10 刷新币安榜单画像（也可手动调用）。"""
    try:
        return asyncio.run(run_binance_leaderboard_sync(limit=int(limit)))
    except Exception as exc:  # noqa: BLE001
        logger.exception("binance leaderboard sync failed: %s", exc)
        raise
