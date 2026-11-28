"""收益曲线：已平仓记录 → 逐日累计收益率（复刻官方走势图形状）。

背景：官方曲线接口受限——Gate `profit_chart` 返回 403/空，币安走势图接口
是页面私有接口（404/风控）。而两家已平仓记录都已落库（`trader_closed_positions`），
按平仓日聚合累计盈亏、除以基准权益，即可得到同形状的每日累计收益率曲线。

基准权益（base_equity）：
  - 币安：详情接口 `aumAmount`
  - Gate：由「全量累计盈亏 ÷ 最新画像 roi_all」反推；roi_all 缺失/为零则不生成（不臆造）
"""
from __future__ import annotations

import logging
from datetime import date

from sqlalchemy import func, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

logger = logging.getLogger("signal-saas.curve")


def build_curve_points(
    rows: list[tuple[object, float | None]], base_equity: float
) -> list[tuple[date, float]]:
    """[(平仓时间, 盈亏)] + 基准权益 → [(日期, 累计收益率%)]，按日升序。"""
    if not rows or not base_equity or base_equity <= 0:
        return []
    by_day: dict[date, float] = {}
    for close_time, profit in rows:
        if close_time is None:
            continue
        d = close_time.date() if hasattr(close_time, "date") else close_time
        by_day[d] = by_day.get(d, 0.0) + float(profit or 0)
    out: list[tuple[date, float]] = []
    cum = 0.0
    for d in sorted(by_day):
        cum += by_day[d]
        out.append((d, round(cum / base_equity * 100, 4)))
    return out


async def rebuild_curve(
    db: AsyncSession, trader_id: int, base_equity: float, *, include_today: bool = True
) -> int:
    """用库内全量已平仓记录重写该交易员的每日曲线（幂等 upsert）。返回写入点数。"""
    from api.models.signal import ClosedPosition, TraderProfile

    rows = (
        await db.execute(
            select(ClosedPosition.close_time, ClosedPosition.profit).where(
                ClosedPosition.trader_id == trader_id
            )
        )
    ).all()
    points = build_curve_points(list(rows), base_equity)
    if not points:
        return 0
    for d, roi in points:
        stmt = pg_insert(TraderProfile).values(
            trader_id=trader_id, snapshot_date=d, roi_all=roi
        )
        stmt = stmt.on_conflict_do_update(
            constraint="uq_trader_profile_date", set_={"roi_all": roi}
        )
        await db.execute(stmt)
    if include_today:
        today = date.today()
        last_date, last_roi = points[-1]
        # ★ 覆盖「最后平仓日之后」的旧快照：当日任务曾按残缺口径写入（如 0.2%），
        #   与全量累计值（26%）形成断崖，这里统一为曲线终值
        await db.execute(
            update(TraderProfile)
            .where(
                TraderProfile.trader_id == trader_id,
                TraderProfile.snapshot_date > last_date,
            )
            .values(roi_all=last_roi)
        )
        if last_date != today:
            stmt = pg_insert(TraderProfile).values(
                trader_id=trader_id, snapshot_date=today, roi_all=last_roi
            )
            stmt = stmt.on_conflict_do_update(
                constraint="uq_trader_profile_date", set_={"roi_all": last_roi}
            )
            await db.execute(stmt)
    return len(points)


async def rebuild_curve_from_profile(db: AsyncSession, trader) -> int:
    """按最新画像 roi_all 反推基准权益后重写曲线（Gate 侧无 AUM 字段时使用）。"""
    from api.models.signal import ClosedPosition, TraderProfile

    total = await db.scalar(
        select(func.sum(ClosedPosition.profit)).where(ClosedPosition.trader_id == trader.id)
    )
    profile = (
        await db.execute(
            select(TraderProfile)
            .where(TraderProfile.trader_id == trader.id)
            .order_by(TraderProfile.snapshot_date.desc())
            .limit(1)
        )
    ).scalars().first()
    roi_pct = float(profile.roi_all or 0) if profile is not None else 0.0
    total_profit = float(total or 0)
    if total_profit == 0 or roi_pct == 0:
        return 0  # 无盈亏或无收益率基准：不生成，避免臆造曲线
    base_equity = total_profit / (roi_pct / 100.0)
    if base_equity <= 0:
        return 0
    return await rebuild_curve(db, trader.id, base_equity)
