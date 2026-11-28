"""币安官方收益曲线缓存（四区间独立序列）。

关键口径：官方 `chart-data` 的每个 timeRange 是**独立计算**的区间收益率曲线
（起点归零），不是从 180 天曲线上切片。因此 7D/30D/90D/180D 必须分别抓取，
不能互相推导——实测熬鹰资本 7D=18.88%、30D=71.6%、90D=179.75%、180D=9706.93%，
而从 180 天曲线切片归一化会得到 263.89%/2108.54%/3967.43%，完全错误。

缓存：Redis `binance:roi_chart:{portfolio_id}`，TTL 26h，由每日回补任务刷新。
"""
from __future__ import annotations

import json
import logging
import time

import redis.asyncio as aioredis

from api.core.config import get_settings

logger = logging.getLogger("signal-saas.binance_roi")

# 前端区间 key → 官方 timeRange
RANGE_MAP = {"7d": "7D", "30d": "30D", "90d": "90D", "all": "180D"}
CACHE_TTL_S = 26 * 3600


def chart_key(trader_id: str) -> str:
    return f"binance:roi_chart:{trader_id}"


async def refresh_binance_roi(scraper, trader_id: str) -> dict:
    """抓四个区间官方曲线并写缓存；返回 {"7d": [...], "30d": [...], "90d": [...], "all": [...]}。"""
    ranges: dict[str, list[dict]] = {}
    for key, time_range in RANGE_MAP.items():
        rows = await scraper.fetch_roi_chart(trader_id, time_range)
        if rows:
            ranges[key] = [
                {"date": r["date"].isoformat(), "value": r["roi_pct"]} for r in rows
            ]
    if not ranges:
        return {}
    try:
        client = aioredis.from_url(get_settings().redis_url, decode_responses=True)
        try:
            await client.set(
                chart_key(trader_id),
                json.dumps({"ts": time.time(), "ranges": ranges}),
                ex=CACHE_TTL_S,
            )
        finally:
            await client.aclose()
    except Exception as exc:  # noqa: BLE001 缓存失败不影响写库
        logger.warning("binance roi cache fail %s: %s", trader_id, exc)
    return ranges


async def read_binance_roi(trader_id: str) -> dict | None:
    """读缓存；未命中/过期返回 None（调用方回退数据库快照）。"""
    try:
        client = aioredis.from_url(get_settings().redis_url, decode_responses=True)
        try:
            raw = await client.get(chart_key(trader_id))
        finally:
            await client.aclose()
        if not raw:
            return None
        data = json.loads(raw)
        ranges = data.get("ranges") or {}
        return ranges or None
    except Exception as exc:  # noqa: BLE001
        logger.debug("binance roi cache read fail %s: %s", trader_id, exc)
        return None
