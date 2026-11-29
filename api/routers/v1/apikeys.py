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


@router.get("/balances")
async def apikey_balances(db: DbDep, user_id: int = Depends(get_current_user)) -> dict:
    """已绑定账户的 USDT 余额：总余额 + 每个账户单独余额。

    并发查询、单账户失败不影响其它账户；仅返回余额与错误提示，不泄露密钥。
    """
    import asyncio

    from sqlalchemy import select

    from api.exchange_clients.registry import get_adapter
    from api.models.user import ApiKey
    from api.services.apikeyvault.service import decrypt_credentials

    rows = (
        await db.execute(select(ApiKey).where(ApiKey.user_id == user_id).order_by(ApiKey.id))
    ).scalars().all()

    async def _one(k: ApiKey) -> dict:
        base = {
            "id": k.id,
            "exchange": k.exchange,
            "label": k.label,
            "total_usdt": None,
            "available_usdt": None,
            "error": None,
        }
        try:
            api_key, api_secret, passphrase = decrypt_credentials(None, k)
            items = await get_adapter(k.exchange).fetch_balance(api_key, api_secret, passphrase)
            free = sum(float(i.free) for i in items if str(i.asset).upper() == "USDT")
            locked = sum(float(i.locked) for i in items if str(i.asset).upper() == "USDT")
            base["available_usdt"] = round(free, 4)
            base["total_usdt"] = round(free + locked, 4)
        except Exception as exc:  # noqa: BLE001 - 单账户失败降级展示
            base["error"] = (str(exc) or "余额查询失败")[:160]
        return base

    results = await asyncio.gather(*(_one(k) for k in rows))
    ok = [r for r in results if r["total_usdt"] is not None]
    return {
        "items": results,
        "account_count": len(results),
        "ok_count": len(ok),
        "total_usdt": round(sum(float(r["total_usdt"] or 0) for r in ok), 4),
        "available_usdt": round(sum(float(r["available_usdt"] or 0) for r in ok), 4),
        "unit": "USDT",
    }


@router.delete("/{key_id}")
async def unbind_apikey(key_id: int, request: Request, db: DbDep, user_id: int = Depends(get_current_user)) -> dict:
    svc = ApiKeyService(db, ApiKeyVaultService(), AuditService(db))
    await svc.unbind(user_id, key_id, ip=request.client.host if request.client else None)
    return {"message": "已解绑 API"}
