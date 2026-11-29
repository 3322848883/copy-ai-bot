# subscriptions 路由（M4 T4.2：套餐 + 订阅状态）
from __future__ import annotations

from fastapi import APIRouter, Depends

from api.deps import DbDep, get_current_user
from api.services.settings import service as settings_svc

router = APIRouter(prefix="/subscriptions", tags=["subscriptions"])


@router.get("/plans")
async def list_plans(db: DbDep = None) -> dict:
    from api.services.billing.service import BillingService

    return {"plans": BillingService(db).list_plans()}


@router.get("/me")
async def my_subscription(db: DbDep = None, user_id: int = Depends(get_current_user)) -> dict:
    from datetime import datetime, timezone
    import math

    from sqlalchemy import select

    from api.models.user import Identity
    from api.services.billing.entitlements import user_entitlement
    from api.services.billing.service import BillingService

    svc = BillingService(db)
    ent = await user_entitlement(db, user_id)
    stats = {
        "bots_used": ent.bots_used,
        "max_bots": ent.max_bots,
        "max_exchange_accounts": ent.max_exchange_accounts,
        "exchange_accounts_used": ent.exchange_accounts_used,
    }
    sub = await svc.get_active_subscription(user_id)

    def _days_left(expires_at) -> int | None:
        """剩余天数（前端导航「剩余 N 天」展示用；过期/缺失返回 None）。"""
        if expires_at is None:
            return None
        at = expires_at if expires_at.tzinfo else expires_at.replace(tzinfo=timezone.utc)
        remain = (at - datetime.now(timezone.utc)).total_seconds() / 86400
        return max(0, math.ceil(remain))

    # ★ 合作归属免订阅：仅平台合作子账号（sub_account）
    #   交易所邀请码复核通过 / 平台池命中已改为发放奖励订阅，权益随套餐生效
    identity = await db.scalar(select(Identity).where(Identity.user_id == user_id))
    sub_account = bool(identity and identity.identity_type == "sub_account")
    exempt = sub_account
    # 复核状态透出给前端展示（待复核/驳回提示）
    exchange_invite_status = (
        identity.exchange_invite_status if identity and identity.exchange_invite_code else None
    )

    if sub is None:
        return {
            "active": exempt,  # 免订阅用户视为有使用权限
            "exempt": exempt,
            "days_left": None,
            "exempt_reason": "sub_account" if sub_account else None,
            "exchange_invite_status": exchange_invite_status,
            **stats,
        }
    return {
        "active": True,
        "plan_id": sub.plan_id,
        "expires_at": sub.expires_at.isoformat(),
        "days_left": _days_left(sub.expires_at),
        "exempt": exempt,
        "exempt_reason": "sub_account" if sub_account else None,
        "exchange_invite_status": exchange_invite_status,
        **stats,
    }
