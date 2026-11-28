# apikeys 路由（M1 T1.5/T1.6）
from __future__ import annotations

from pydantic import BaseModel, Field
from fastapi import APIRouter, Depends, Request

from api.core.errors import ApiKeyError
from api.deps import DbDep, get_current_user
from api.services.apikeyvault.service import ApiKeyService, ApiKeyVaultService
from api.services.audit.service import AuditService

router = APIRouter(prefix="/apikeys", tags=["apikeys"])


class BindApiKeyIn(BaseModel):
    exchange: str
    api_key: str = Field(min_length=8)
    api_secret: str = Field(min_length=8)
    # OKX / Bitget 创建 API 时设置的口令；其余交易所可留空
    passphrase: str | None = Field(default=None, max_length=128)
    # 多账户备注（同一交易所多个 API Key 时区分，如「主账户」「子账户2」）
    label: str | None = Field(default=None, max_length=64)


@router.post("", status_code=201)
async def bind_apikey(body: BindApiKeyIn, request: Request, db: DbDep, user_id: int = Depends(get_current_user)) -> dict:
    svc = ApiKeyService(db, ApiKeyVaultService(), AuditService(db))
    try:
        record = await svc.bind(
            user_id=user_id,
            exchange=body.exchange,
            api_key=body.api_key,
            api_secret=body.api_secret,
            passphrase=body.passphrase or "",
            label=body.label or "",
            ip=request.client.host if request.client else None,
        )
    except ApiKeyError:
        raise
    return {"message": "API 绑定成功", "exchange": record.exchange, "id": record.id}


@router.get("")
async def list_apikeys(db: DbDep, user_id: int = Depends(get_current_user)) -> dict:
    """已绑定交易所 API（仅返回交易所与 id，不泄露密钥）。"""
    from sqlalchemy import select

    from api.models.user import ApiKey

    rows = (
        await db.execute(select(ApiKey).where(ApiKey.user_id == user_id))
    ).scalars().all()
    return {
        "items": [
            {
                "id": k.id,
                "exchange": k.exchange,
                "label": k.label,
                "bound_at": k.created_at.isoformat() if k.created_at else None,
                "last_checked_at": k.last_checked_at.isoformat() if k.last_checked_at else None,
            }
            for k in rows
        ]
    }


@router.delete("/{key_id}")
async def unbind_apikey(key_id: int, request: Request, db: DbDep, user_id: int = Depends(get_current_user)) -> dict:
    svc = ApiKeyService(db, ApiKeyVaultService(), AuditService(db))
    await svc.unbind(user_id, key_id, ip=request.client.host if request.client else None)
    return {"message": "已解绑 API"}
