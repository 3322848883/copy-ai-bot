# identity 路由（M1 T1.4：选所 / 好友码 / 交易所码 G27）
from __future__ import annotations

from pydantic import BaseModel
from fastapi import APIRouter, Depends

from api.core.errors import ExchangeInviteError, ValidationError
from api.deps import DbDep, get_current_user
from api.services.audit.service import AuditService
from api.services.identity.service import IdentityService

router = APIRouter(prefix="/identity", tags=["identity"])


class ChooseExchangeIn(BaseModel):
    exchange: str


class BindInviteIn(BaseModel):
    code: str


class BindExchangeInviteIn(BaseModel):
    exchange: str
    code: str


class UpdateProfileIn(BaseModel):
    nickname: str | None = None
    avatar: str | None = None


@router.get("/me")
async def my_identity(db: DbDep, user_id: int = Depends(get_current_user)) -> dict:
    """当前用户身份概览：所属所 / 身份类型 / 交易所邀请码绑定状态。"""
    from api.models.user import Identity, User

    user = await db.get(User, user_id)
    email = user.email if user else None
    identity = await db.get(Identity, user_id)

    # ★ 老用户 / 测试数据补齐：8 位公开 ID、随机内置头像、默认昵称
    if user is not None:
        from api.services.user_profile import ensure_profile, generate_public_uid

        if not user.public_uid:
            user.public_uid = await generate_public_uid(db)
        if ensure_profile(user, user.public_uid):
            await db.commit()

    profile = {
        "public_uid": user.public_uid if user else None,
        "nickname": user.nickname if user else None,
        "avatar": user.avatar if user else None,
    }

    if identity is None:
        return {
            "email": email,
            "user_id": user_id,
            **profile,
            "role": user.role if user else "user",
            "registered_at": user.created_at.isoformat() if user and user.created_at else None,
            "invite_code": None,
            "exchange": None, "identity_type": "normal", "exchange_invite_bound": False,
            "exchange_invite_code": None, "exchange_invite_status": None,
        }
    return {
        "email": email,
        "user_id": user_id,
        **profile,
        "role": user.role if user else "user",
        "registered_at": user.created_at.isoformat() if user and user.created_at else None,
        # 用户自己的好友邀请码（与下面「交易所邀请码」不是一回事）
        "invite_code": identity.invite_code,
        "exchange": identity.exchange,
        "identity_type": identity.identity_type or "normal",
        # ★ 仅复核通过才算"已绑定生效"（复核通过后按后台配置发放邀请奖励）
        "exchange_invite_bound": bool(identity.exchange_invite_code and identity.exchange_invite_status == "approved"),
        "exchange_invite_code": identity.exchange_invite_code,
        "exchange_invite_status": identity.exchange_invite_status if identity.exchange_invite_code else None,
    }


@router.patch("/profile")
async def update_profile(body: UpdateProfileIn, db: DbDep, user_id: int = Depends(get_current_user)) -> dict:
    """修改昵称 / 选择内置头像（10 套）。"""
    from api.models.user import User
    from api.services.user_profile import ensure_profile, generate_public_uid, validate_avatar

    user = await db.get(User, user_id)
    if user is None:
        raise ValidationError("用户不存在")

    if body.nickname is not None:
        nick = body.nickname.strip()
        if len(nick) < 2 or len(nick) > 20:
            raise ValidationError("昵称需 2-20 个字符")
        user.nickname = nick
    if body.avatar is not None:
        try:
            user.avatar = validate_avatar(body.avatar)
        except ValueError as exc:
            raise ValidationError(str(exc)) from exc

    if not user.public_uid:
        user.public_uid = await generate_public_uid(db)
    ensure_profile(user, user.public_uid)
    await db.commit()
    await db.refresh(user)
    return {
        "message": "资料已更新",
        "public_uid": user.public_uid,
        "nickname": user.nickname,
        "avatar": user.avatar,
    }


@router.post("/choose-exchange")
async def choose_exchange(body: ChooseExchangeIn, db: DbDep, user_id: int = Depends(get_current_user)) -> dict:
    svc = IdentityService(db, AuditService(db))
    identity = await svc.choose_exchange(user_id, body.exchange)
    return {"exchange": identity.exchange, "identity_type": identity.identity_type}


@router.post("/bind-invite")
async def bind_invite(body: BindInviteIn, db: DbDep, user_id: int = Depends(get_current_user)) -> dict:
    svc = IdentityService(db, AuditService(db))
    identity = await svc.bind_invite_code(user_id, body.code)
    return {
        # 返回本次绑定的邀请码（identity.invite_code 是用户自己的专属码，不再被覆盖）
        "invite_code": body.code.strip().upper(),
        "identity_type": identity.identity_type,
        "sub_account": identity.identity_type == "sub_account",
        # ★ 命中平台池：按后台配置发放邀请奖励
        "invite_reward_source": identity.invite_reward_source,
        "invite_reward_granted": identity.invite_reward_granted_at is not None,
    }


@router.post("/bind-exchange-invite")
async def bind_exchange_invite(
    body: BindExchangeInviteIn, db: DbDep, user_id: int = Depends(get_current_user)
) -> dict:
    svc = IdentityService(db, AuditService(db))
    ok, message = await svc.verify_and_bind_exchange_invite(user_id, body.exchange, body.code)
    if not ok:
        raise ExchangeInviteError(message)
    return {"message": "交易所邀请码已提交，等待管理员复核，通过后发放邀请奖励", "exchange": body.exchange, "status": "pending"}
