# bots 路由（M3 T3.2/T3.9：跟单机器人 CRUD + 我的跟单）
from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field

from api.deps import DbDep, get_current_user
from api.services.bots.service import BotService

router = APIRouter(prefix="/bots", tags=["bots"])


class BotCreate(BaseModel):
    strategy_id: int
    exchange: str
    # ★ 模拟盘免 API Key；实盘必填（服务层强校验）
    api_key_id: int | None = None
    amount_mode: Literal["fixed", "percent", "position_ratio"] = "percent"
    fixed_amount_usdt: float | None = Field(default=None, gt=0)
    # position_ratio（按仓位比例）时作为「无仓位占比信息」的兜底比例
    percent: float | None = Field(default=20.0, gt=0, le=100)
    leverage: int = Field(default=10, ge=1, le=125)
    # ★ 杠杆三模式：fixed=固定；follow=跟随交易员；max=该币种最大
    leverage_mode: Literal["fixed", "follow", "max"] = "fixed"
    # ★ 加入时：new_only=仅跟新单；sync_existing=同步当前已开仓位（不下单）
    sync_on_join: Literal["new_only", "sync_existing"] = "new_only"
    margin_mode: Literal["isolated", "cross"] = "isolated"  # ★ G07
    max_total_position_usdt: float = Field(default=10_000.0, gt=0)
    # ★ 保证金预算：本机器人累计最多占用（none=不限制 / fixed=固定 USDT / equity_pct=权益百分比）
    margin_budget_mode: Literal["none", "fixed", "equity_pct"] = "none"
    margin_budget_value: float | None = Field(default=None, gt=0)
    paper: bool = False  # ★ M6 T6.2 沙箱模拟盘
    paper_start_balance: float | None = Field(default=None, gt=0)  # 模拟盘初始资金


class BotPaperReset(BaseModel):
    """重置模拟盘，可同时指定新的初始资金。"""
    balance: float | None = Field(default=None, gt=0)


class BotStatusUpdate(BaseModel):
    status: Literal["active", "paused", "stopped"]


class BotConfigUpdate(BaseModel):
    """M6 前端补全：修改机器人配置（全部可选，仅传变化的字段）。"""
    percent: float | None = Field(default=None, gt=0, le=100)
    leverage: int | None = Field(default=None, ge=1, le=125)
    margin_mode: Literal["isolated", "cross"] | None = None
    max_total_position_usdt: float | None = Field(default=None, gt=0)
    amount_mode: Literal["fixed", "percent", "position_ratio"] | None = None
    fixed_amount_usdt: float | None = Field(default=None, gt=0)
    leverage_mode: Literal["fixed", "follow", "max"] | None = None
    margin_budget_mode: Literal["none", "fixed", "equity_pct"] | None = None
    margin_budget_value: float | None = Field(default=None, gt=0)


@router.post("")
async def create_bot(body: BotCreate, db: DbDep = None, user_id: int = Depends(get_current_user)) -> dict:
    svc = BotService(db)
    bot = await svc.create(
        user_id=user_id,
        strategy_id=body.strategy_id,
        exchange=body.exchange,
        api_key_id=body.api_key_id,
        amount_mode=body.amount_mode,
        fixed_amount_usdt=body.fixed_amount_usdt,
        percent=body.percent,
        leverage=body.leverage,
        leverage_mode=body.leverage_mode,
        sync_on_join=body.sync_on_join,
        margin_mode=body.margin_mode,
        max_total_position_usdt=body.max_total_position_usdt,
        margin_budget_mode=body.margin_budget_mode,
        margin_budget_value=body.margin_budget_value,
        paper=body.paper,
        paper_start_balance=body.paper_start_balance,
    )
    return {"id": bot.id, "status": bot.status, "paper": bot.paper,
            "paper_start_balance": bot.paper_start_balance}


@router.get("")
async def list_bots(db: DbDep = None, user_id: int = Depends(get_current_user)) -> dict:
    svc = BotService(db)
    return {"items": await svc.list(user_id)}


@router.patch("/{bot_id}/status")
async def update_status(bot_id: int, body: BotStatusUpdate, db: DbDep = None, user_id: int = Depends(get_current_user)) -> dict:
    svc = BotService(db)
    bot = await svc.update_status(user_id, bot_id, body.status)
    return {"id": bot.id, "status": bot.status}


@router.patch("/{bot_id}")
async def update_config(bot_id: int, body: BotConfigUpdate, db: DbDep = None, user_id: int = Depends(get_current_user)) -> dict:
    """M6 前端补全：修改机器人配置。"""
    svc = BotService(db)
    bot = await svc.update(
        user_id, bot_id,
        percent=body.percent, leverage=body.leverage, margin_mode=body.margin_mode,
        max_total_position_usdt=body.max_total_position_usdt,
        amount_mode=body.amount_mode, fixed_amount_usdt=body.fixed_amount_usdt,
        margin_budget_mode=body.margin_budget_mode, margin_budget_value=body.margin_budget_value,
    )
    return {"id": bot.id, "status": bot.status, "percent": bot.percent, "leverage": bot.leverage,
            "leverage_mode": bot.leverage_mode, "sync_on_join": bot.sync_on_join,
            "margin_mode": bot.margin_mode, "max_total_position_usdt": bot.max_total_position_usdt,
            "margin_budget_mode": bot.margin_budget_mode, "margin_budget_value": bot.margin_budget_value}


@router.delete("/{bot_id}")
async def delete_bot(bot_id: int, db: DbDep = None, user_id: int = Depends(get_current_user)) -> dict:
    svc = BotService(db)
    await svc.delete(user_id, bot_id)
    return {"deleted": True}


@router.post("/{bot_id}/reset-paper")
async def reset_paper(bot_id: int, body: BotPaperReset | None = None, db: DbDep = None,
                      user_id: int = Depends(get_current_user)) -> dict:
    """重置模拟盘：清空持仓并恢复初始资金。"""
    svc = BotService(db)
    balance = body.balance if body is not None else None
    return await svc.reset_paper(user_id, bot_id, balance)


@router.get("/{bot_id}/orders")
async def bot_orders(bot_id: int, limit: int = Query(20, ge=1, le=100), db: DbDep = None, user_id: int = Depends(get_current_user)) -> dict:
    svc = BotService(db)
    return {"items": await svc.get_orders(user_id, bot_id, limit)}


@router.get("/{bot_id}/positions")
async def bot_positions(bot_id: int, db: DbDep = None, user_id: int = Depends(get_current_user)) -> dict:
    svc = BotService(db)
    return {"items": await svc.get_positions(user_id, bot_id)}


@router.post("/{bot_id}/sync-positions")
async def sync_positions(bot_id: int, db: DbDep = None, user_id: int = Depends(get_current_user)) -> dict:
    """手动仓位归属 + 立即同步：读取交易所现有持仓写入快照，绝不下单、不做反向开仓。"""
    from api.core.errors import NotFoundError, ValidationError
    from api.models.bot import CopyBot
    from api.services.positionsync.service import PositionSyncService

    bot = await db.get(CopyBot, bot_id)
    if bot is None or bot.user_id != user_id:
        raise NotFoundError("机器人不存在")
    try:
        result = await PositionSyncService(db).sync_bot(bot)
    except ValidationError:
        raise
    except Exception as exc:  # noqa: BLE001 交易所网络/权限异常转成可读提示
        raise ValidationError(f"同步持仓失败：{exc}") from None
    return {"message": f"已同步 {result['synced']} 个持仓", **result}


@router.get("/{bot_id}/funding-fees")
async def funding_fees(
    bot_id: int, limit: int = Query(50, ge=1, le=200),
    db: DbDep = None, user_id: int = Depends(get_current_user),
) -> dict:
    """资金费流水（交易所接口；不支持的交易所返回空列表并说明）。"""
    from api.core.config import get_settings
    from api.core.errors import NotFoundError
    from api.exchange_clients.registry import get_adapter, is_mock
    from api.models.bot import CopyBot
    from api.models.user import ApiKey
    from api.services.apikeyvault.service import decrypt_credentials

    bot = await db.get(CopyBot, bot_id)
    if bot is None or bot.user_id != user_id:
        raise NotFoundError("机器人不存在")
    if bot.paper:
        return {"items": [], "note": "模拟盘无真实资金费"}
    if not bot.api_key_id:
        return {"items": [], "note": "未绑定 API Key"}
    api_row = await db.get(ApiKey, bot.api_key_id)
    if api_row is None or api_row.user_id != user_id or api_row.status != "active":
        return {"items": [], "note": "API 凭据不可用"}
    if is_mock(bot.exchange):
        return {"items": [], "note": f"{bot.exchange} 当前为 mock 模式，无真实资金费"}
    api_key, secret, passphrase = decrypt_credentials(get_settings().vault_key_hex, api_row)
    try:
        items = await get_adapter(bot.exchange).fetch_funding_fees(
            api_key, secret, passphrase, limit=limit
        )
    except Exception as exc:  # noqa: BLE001
        return {"items": [], "note": f"资金费查询失败：{exc}"}
    return {"items": items}
