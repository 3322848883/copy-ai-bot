# strategies 路由（M2 T2.6 已添加池 + T2.9-T2.11 前端）
# ★ 2026-11-27：用户端不再暴露「待选池 / 上架策略」入口——运营侧统一走
#   /admin/v1/strategies/*，避免普通用户越权上架策略（前端也从未提供入口）。
from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy import func, select

from api.deps import DbDep, get_current_user
from api.services.strategies.service import StrategyService

router = APIRouter(prefix="/strategies", tags=["strategies"])


async def _attach_ratings(db, rows: list[dict]) -> None:
    """批量附加评分均值与评价数（避免逐条查询）。"""
    if not rows:
        return
    from api.models.signal import StrategyReview

    ids = [r["id"] for r in rows]
    result = await db.execute(
        select(
            StrategyReview.strategy_id,
            func.avg(StrategyReview.rating),
            func.count(StrategyReview.id),
        )
        .where(StrategyReview.strategy_id.in_(ids))
        .group_by(StrategyReview.strategy_id)
    )
    stats = {sid: (round(float(avg or 0), 2), int(cnt)) for sid, avg, cnt in result.all()}
    for row in rows:
        avg, count = stats.get(row["id"], (0.0, 0))
        row["rating"] = avg
        row["review_count"] = count


# ── 已添加池（T2.6 后台 + 前端策略广场）──
@router.get("")
async def list_strategies(
    exchange: str | None = None,
    status: str | None = None,
    style: str | None = None,
    risk_rating: str | None = None,
    sort: str = "roi_30d",
    page: int = Query(1, ge=1),
    size: int = Query(20, ge=1, le=100),
    db: DbDep = None,
) -> dict:
    """策略广场（公开，无需登录）。"""
    svc = StrategyService(db)
    rows, _ = await svc.list_listed_strategies(exchange, status)

    # 前端筛选/排序（T2.9），在【全量】基础上进行以得到正确 total
    if style:
        rows = [r for r in rows if r["style"] == style]
    if risk_rating:
        rows = [r for r in rows if r["risk_rating"] == risk_rating]
    if sort in ("roi_7d", "roi_30d", "roi_90d", "roi_all", "win_rate_all", "followers"):
        rows.sort(key=lambda r: r.get(sort, 0), reverse=True)
    total = len(rows)
    start = (page - 1) * size
    items = rows[start : start + size]
    await _attach_ratings(db, items)
    return {"items": items, "total": total, "page": page, "size": size}


# ── 策略详情（T2.10/T2.11 ★ G21 画像兜底）──
@router.get("/{strategy_id}")
async def strategy_detail(strategy_id: int, db: DbDep = None) -> dict:
    svc = StrategyService(db)
    data = await svc.get_strategy_detail(strategy_id)
    await _attach_ratings(db, [data])
    return data


# ── 评分与评价（P1：跟单评分/评价）──
class ReviewIn(BaseModel):
    rating: int = Field(ge=1, le=5)
    comment: str | None = Field(default=None, max_length=500)


@router.get("/{strategy_id}/reviews")
async def list_reviews(strategy_id: int, limit: int = Query(20, ge=1, le=100), db: DbDep = None) -> dict:
    from api.models.signal import StrategyReview
    from api.models.user import User

    rows = (
        await db.execute(
            select(StrategyReview, User)
            .join(User, User.id == StrategyReview.user_id)
            .where(StrategyReview.strategy_id == strategy_id)
            .order_by(StrategyReview.id.desc())
            .limit(limit)
        )
    ).all()
    stats = (
        await db.execute(
            select(func.avg(StrategyReview.rating), func.count(StrategyReview.id)).where(
                StrategyReview.strategy_id == strategy_id
            )
        )
    ).one()
    items = []
    for review, user in rows:
        email = (user.email or "") if user else ""
        # 匿名展示：只露邮箱首字符
        nick = f"{email[:1]}***" if email else "匿名用户"
        items.append(
            {
                "id": review.id,
                "rating": review.rating,
                "comment": review.comment,
                "nickname": nick,
                "created_at": review.created_at.isoformat() if review.created_at else None,
            }
        )
    return {
        "items": items,
        "rating": round(float(stats[0] or 0), 2),
        "review_count": int(stats[1] or 0),
    }


@router.post("/{strategy_id}/reviews")
async def submit_review(
    strategy_id: int, body: ReviewIn, db: DbDep = None,
    user_id: int = Depends(get_current_user),
) -> dict:
    from api.core.errors import NotFoundError
    from api.models.signal import Strategy, StrategyReview

    strategy = await db.get(Strategy, strategy_id)
    if strategy is None:
        raise NotFoundError("策略不存在")
    review = await db.scalar(
        select(StrategyReview).where(
            StrategyReview.user_id == user_id, StrategyReview.strategy_id == strategy_id
        )
    )
    if review is None:
        review = StrategyReview(
            user_id=user_id, strategy_id=strategy_id, rating=body.rating, comment=body.comment,
        )
        db.add(review)
    else:
        review.rating = body.rating
        review.comment = body.comment
    await db.commit()
    stats = (
        await db.execute(
            select(func.avg(StrategyReview.rating), func.count(StrategyReview.id)).where(
                StrategyReview.strategy_id == strategy_id
            )
        )
    ).one()
    return {
        "message": "评价已提交",
        "rating": round(float(stats[0] or 0), 2),
        "review_count": int(stats[1] or 0),
    }


# ── 收益曲线（M6 前端补全）──
@router.get("/{strategy_id}/equity")
async def strategy_equity(strategy_id: int, db: DbDep = None) -> dict:
    svc = StrategyService(db)
    return await svc.get_equity_curve(strategy_id)
