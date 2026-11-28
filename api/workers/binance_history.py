"""币安已平仓历史回补（position-history → trader_closed_positions + TraderProfile）。

用途：
  1. 落库完整平仓生命周期，供复盘/审计；
  2. 聚合胜率、最大回撤、交易天数等画像指标——币安 detail 不提供这些字段，
     策略广场 G04 门槛与前台展示依赖本任务回补。

调度：Celery Beat 每日 00:30（profile.backfill_binance），
也可通过 scripts/backfill_binance.py 手动执行。
"""
from __future__ import annotations

import asyncio
import hashlib
import logging
from datetime import date

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert

from api.core.config import get_settings
from api.services.scraper.adapters.binance import (
    BinanceRawClosedPosition,
    BinanceScraper,
    build_profile_from_closed,
)
from api.workers.celery_app import celery_app

logger = logging.getLogger("signal-saas.workers.binance_history")


def _closed_seq(position_id: str) -> int:
    """positionId → BigInteger 去重键（复用 Gate 表的 gate_order_id 列）。

    币安 positionId 为 19 位数字字符串，超出/临界 BIGINT 时取后 18 位；
    非数字则取 sha256 前 15 位十六进制，保证跨轮稳定。
    """
    digits = "".join(ch for ch in position_id if ch.isdigit())
    if digits:
        value = int(digits)
        return value if value < 2**63 else int(digits[-18:])
    return int(hashlib.sha256(position_id.encode()).hexdigest()[:15], 16)


def _closed_values(trader_pk: int, positions: list[BinanceRawClosedPosition]) -> list[dict]:
    out = []
    for p in positions:
        out.append(
            {
                "trader_id": trader_pk,
                "gate_order_id": _closed_seq(p.position_id),
                "symbol": p.symbol,
                "side": p.side,
                "profit": p.closing_pnl,
                "profit_rate": p.roi,
                "entry_price": p.avg_cost,
                "close_price": p.avg_close,
                "qty": p.closed_volume,
                "leverage": float(p.leverage),
                "margin": None,
                "open_time": p.opened_at,
                "close_time": p.closed_at,
            }
        )
    return out


async def backfill_trader(db, scraper: BinanceScraper, trader, max_pages: int = 5) -> dict:
    """回补单个币安带单员：平仓历史 upsert + 当日画像 upsert。"""
    from api.models.signal import ClosedPosition, TraderProfile

    portfolio_id = str(trader.trader_id)
    positions = await scraper.fetch_closed_positions(portfolio_id, max_pages=max_pages)
    saved = 0
    if positions:
        stmt = pg_insert(ClosedPosition).values(_closed_values(trader.id, positions))
        stmt = stmt.on_conflict_do_update(
            constraint="uq_closed_pos_order",
            set_={
                "symbol": stmt.excluded.symbol,
                "side": stmt.excluded.side,
                "profit": stmt.excluded.profit,
                "profit_rate": stmt.excluded.profit_rate,
                "entry_price": stmt.excluded.entry_price,
                "close_price": stmt.excluded.close_price,
                "qty": stmt.excluded.qty,
                "leverage": stmt.excluded.leverage,
                "open_time": stmt.excluded.open_time,
                "close_time": stmt.excluded.close_time,
            },
        )
        await db.execute(stmt)
        saved = len(positions)

    detail: dict = {}
    try:
        detail = await scraper.fetch_detail(portfolio_id)
    except Exception as exc:  # noqa: BLE001 画像接口失败不影响平仓回补
        logger.warning("binance detail 获取失败 %s: %s", portfolio_id, exc)

    # ★ 官方收益曲线：四区间独立序列（7D/30D/90D/180D），写缓存 + 回填历史。
    #   官方各区间独立计算，不能从 180D 切片推导（详见 binance_roi.py 注释）
    from api.services.strategies.binance_roi import refresh_binance_roi

    ranges: dict = {}
    try:
        ranges = await refresh_binance_roi(scraper, portfolio_id)
    except Exception as exc:  # noqa: BLE001
        logger.warning("binance roi chart 获取失败 %s: %s", portfolio_id, exc)
    chart = ranges.get("all") or []

    def _official(key: str) -> float | None:
        rows_ = ranges.get(key) or []
        return float(rows_[-1]["value"]) if rows_ else None

    official = {
        "roi_7d": _official("7d"),
        "roi_30d": _official("30d"),
        "roi_90d": _official("90d"),
        "roi_all": _official("all"),
    }

    metrics = build_profile_from_closed(
        positions,
        aum=float(detail.get("aumAmount") or 0),
        sharpe=float(detail.get("sharpRatio") or 0),
    )
    if positions:
        values = {
            "trader_id": trader.id,
            "snapshot_date": date.today(),
            # ★ 单位对齐 Gate/榜单：画像字段统一存「百分数」（231.3 = 231.3%）。
            #   build_profile_from_closed 内部为 0~1 小数，此处换算。
            # ★ 区间收益优先用官方 chart-data 末值（各区间独立口径）
            "roi_7d": official["roi_7d"]
            if official["roi_7d"] is not None
            else metrics["roi_7d"] * 100,
            "roi_30d": official["roi_30d"]
            if official["roi_30d"] is not None
            else metrics["roi_30d"] * 100,
            "roi_90d": official["roi_90d"]
            if official["roi_90d"] is not None
            else metrics["roi_90d"] * 100,
            "roi_all": official["roi_all"]
            if official["roi_all"] is not None
            else metrics["roi_all"] * 100,
            "win_rate_30d": metrics["win_rate_30d"] * 100,
            "win_rate_all": metrics["win_rate_all"] * 100,
            "max_drawdown": metrics["max_drawdown"] * 100,
            "trading_days": metrics["trading_days"],
        }
        stmt = pg_insert(TraderProfile).values(**values)
        stmt = stmt.on_conflict_do_update(
            constraint="uq_trader_profile_date",
            set_={k: v for k, v in values.items() if k not in ("trader_id", "snapshot_date")},
        )
        await db.execute(stmt)
    elif any(v is not None for v in official.values()):
        # 无平仓记录也要落今日收益（只更新 ROI 字段，不动胜率等）
        values = {
            "trader_id": trader.id,
            "snapshot_date": date.today(),
            **{k: v for k, v in official.items() if v is not None},
        }
        stmt = pg_insert(TraderProfile).values(**values)
        stmt = stmt.on_conflict_do_update(
            constraint="uq_trader_profile_date",
            set_={k: v for k, v in values.items() if k not in ("trader_id", "snapshot_date")},
        )
        await db.execute(stmt)

    # ★ 官方收益曲线全量写入（180 天每日点，与币安详情页走势图一致）
    for row in chart:
        stmt = pg_insert(TraderProfile).values(
            trader_id=trader.id,
            snapshot_date=date.fromisoformat(row["date"]),
            roi_all=row["value"],
        )
        stmt = stmt.on_conflict_do_update(
            constraint="uq_trader_profile_date", set_={"roi_all": row["value"]}
        )
        await db.execute(stmt)

    logger.info(
        "binance 回补完成: %s(%s) 平仓=%s 胜率=%.2f%% 回撤=%.2f%% 天数=%s",
        trader.name, portfolio_id, saved,
        metrics["win_rate_all"] * 100, metrics["max_drawdown"] * 100, metrics["trading_days"],
    )
    return {"trader_id": portfolio_id, "closed": saved, **metrics}


async def _run_backfill(trader_id: str | None = None, max_pages: int = 5) -> list[dict]:
    from api.db.session import get_engine, get_session_factory
    from api.models.signal import Trader

    factory = get_session_factory()
    scraper = BinanceScraper()
    results: list[dict] = []
    try:
        async with factory() as db:
            query = select(Trader).where(Trader.exchange == "binance")
            if trader_id:
                query = query.where(Trader.trader_id == trader_id)
            traders = (await db.execute(query)).scalars().all()
            if not traders:
                logger.info("binance 回补: 无匹配信号源")
                return []
            for trader in traders:
                try:
                    results.append(await backfill_trader(db, scraper, trader, max_pages=max_pages))
                    await db.commit()
                except Exception as exc:  # noqa: BLE001 单源失败不影响其他
                    await db.rollback()
                    logger.warning("binance 回补失败 %s: %s", trader.trader_id, exc)
        return results
    finally:
        await scraper.close()
        await get_engine().dispose()


@celery_app.task(name="profile.backfill_binance")
def backfill_binance_history(trader_id: str | None = None, max_pages: int = 5) -> list[dict]:
    """Celery 入口：回补全部/单个币安带单员的平仓历史与画像。"""
    get_settings()
    return asyncio.run(_run_backfill(trader_id=trader_id, max_pages=int(max_pages)))
