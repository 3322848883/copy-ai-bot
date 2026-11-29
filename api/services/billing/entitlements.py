"""订阅权益：套餐 → 可监控（跟单）交易员数量 / 可连接交易所账户数 / 可用推送渠道类型。

权益字段存放在套餐定义里（Redis `sys:plans`，后台可改）：
  - max_bots：最多同时监控（跟单）的交易员数；null = 不限
  - max_exchange_accounts：最多可连接的交易所账户（API Key）数；null = 不限
  - push_channels：允许使用的推送渠道类型；缺省 = 全部

历史套餐可能没有这些字段，按 PLAN_ENTITLEMENT_DEFAULTS 兜底；
未登记的套餐按「1 个监控 + 5 个交易所账户 + 全部渠道」处理，避免误伤已购用户。

无有效订阅 → max_bots=0、max_exchange_accounts=0、push_channels=[]。
豁免用户（子账号 / 交易所邀请码复核通过）→ 不限额 + 全部渠道。
"""
from __future__ import annotations

from dataclasses import dataclass, field

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from api.core.errors import PermissionDenied
from api.models.bot import CopyBot
from api.models.user import ApiKey, Identity
from api.services.settings import service as settings_svc

ALL_CHANNELS: tuple[str, ...] = ("FEISHU", "WECOM", "TELEGRAM", "EMAIL", "QQBOT", "WECHAT_ILINK")

# 缺省额度（后台在套餐里配置后覆盖这里）
PLAN_ENTITLEMENT_DEFAULTS: dict[str, dict] = {
    "trial_5u": {"max_bots": 1, "max_exchange_accounts": 1, "push_channels": ["EMAIL"]},
    "monthly_19_9u": {"max_bots": 10, "max_exchange_accounts": 5, "push_channels": list(ALL_CHANNELS)},
    "quarterly_49_9u": {"max_bots": 30, "max_exchange_accounts": 10, "push_channels": list(ALL_CHANNELS)},
    "yearly_169u": {"max_bots": 50, "max_exchange_accounts": 20, "push_channels": list(ALL_CHANNELS)},
}
_FALLBACK = {"max_bots": 1, "max_exchange_accounts": 5, "push_channels": list(ALL_CHANNELS)}

# 计入配额的状态：暂停的机器人仍占用监控位（交易员仍被监控）
_QUOTA_STATUSES = ("active", "paused")


@dataclass
class Entitlement:
    """用户当前生效的权益快照。"""

    plan_id: str | None
    plan_name: str
    max_bots: int | None  # None = 不限
    max_exchange_accounts: int | None  # None = 不限
    push_channels: list[str] = field(default_factory=list)
    exempt: bool = False
    bots_used: int = 0
    exchange_accounts_used: int = 0

    def allows_channel(self, channel: str) -> bool:
        return channel in self.push_channels

    def to_dict(self) -> dict:
        return {
            "plan_id": self.plan_id,
            "plan_name": self.plan_name,
            "max_bots": self.max_bots,
            "max_exchange_accounts": self.max_exchange_accounts,
            "push_channels": list(self.push_channels),
            "exempt": self.exempt,
            "bots_used": self.bots_used,
            "exchange_accounts_used": self.exchange_accounts_used,
        }


def entitlements_from_plan(plan: dict | None, *, exempt: bool = False) -> Entitlement:
    """套餐定义 → 权益（纯函数，便于单测）。"""
    plan_id = (plan or {}).get("plan_id")
    name = (plan or {}).get("name") or ""
    if exempt:
        return Entitlement(
            plan_id=plan_id,
            plan_name=name or "合作/子账号（免订阅）",
            max_bots=None,
            max_exchange_accounts=None,
            push_channels=list(ALL_CHANNELS),
            exempt=True,
        )
    if not plan:
        return Entitlement(
            plan_id=None, plan_name="未订阅",
            max_bots=0, max_exchange_accounts=0, push_channels=[],
        )
    defaults = PLAN_ENTITLEMENT_DEFAULTS.get(plan_id or "", _FALLBACK)
    raw_bots = plan.get("max_bots", defaults["max_bots"])
    raw_accounts = plan.get("max_exchange_accounts", defaults["max_exchange_accounts"])
    raw_channels = plan.get("push_channels", defaults["push_channels"])
    # null 表示「不限 / 全部渠道」；数组则按白名单过滤未知类型
    channels = (
        list(ALL_CHANNELS)
        if raw_channels is None
        else [c for c in raw_channels if c in ALL_CHANNELS]
    )
    return Entitlement(
        plan_id=plan_id,
        plan_name=name or str(plan_id or ""),
        max_bots=None if raw_bots is None else max(0, int(raw_bots)),
        max_exchange_accounts=None if raw_accounts is None else max(0, int(raw_accounts)),
        push_channels=channels,
    )


def _is_exempt(ident: Identity | None) -> bool:
    if ident is None:
        return False
    invite_ok = bool(ident.exchange_invite_code and ident.exchange_invite_status == "approved")
    return invite_ok or ident.identity_type == "sub_account"


async def user_entitlement(db: AsyncSession, user_id: int) -> Entitlement:
    """读取用户当前生效权益（无订阅 → 0 监控、无外部渠道）。"""
    from api.services.billing.service import BillingService

    ident = await db.get(Identity, user_id)
    sub = await BillingService(db).get_active_subscription(user_id)
    plan: dict | None = None
    if sub is not None:
        try:
            plan = next((p for p in settings_svc.get_plans() if p.get("plan_id") == sub.plan_id), None)
        except Exception:  # noqa: BLE001 Redis 不可用时按套餐 ID 兜底
            plan = {"plan_id": sub.plan_id, "name": sub.plan_id}
        if plan is None:
            plan = {"plan_id": sub.plan_id, "name": sub.plan_id}
    ent = entitlements_from_plan(plan, exempt=_is_exempt(ident))
    ent.bots_used = await count_monitored_bots(db, user_id)
    ent.exchange_accounts_used = await count_exchange_accounts(db, user_id)
    return ent


async def count_monitored_bots(db: AsyncSession, user_id: int) -> int:
    """占用监控配额的数量（active + paused）。"""
    value = await db.scalar(
        select(func.count()).select_from(CopyBot).where(
            CopyBot.user_id == user_id,
            CopyBot.status.in_(_QUOTA_STATUSES),
        )
    )
    return int(value or 0)


async def count_exchange_accounts(db: AsyncSession, user_id: int) -> int:
    """已连接的交易所账户（API Key）数量。"""
    value = await db.scalar(
        select(func.count()).select_from(ApiKey).where(ApiKey.user_id == user_id)
    )
    return int(value or 0)


async def assert_exchange_account_quota(db: AsyncSession, user_id: int) -> Entitlement:
    """绑定交易所 API 前的账户数校验；超限抛 PermissionDenied（前端提示升级）。"""
    ent = await user_entitlement(db, user_id)
    if (
        ent.max_exchange_accounts is not None
        and ent.exchange_accounts_used >= ent.max_exchange_accounts
    ):
        if ent.max_exchange_accounts == 0:
            raise PermissionDenied("当前未开通订阅，无法连接交易所账户，请先开通套餐")
        raise PermissionDenied(
            f"当前套餐「{ent.plan_name}」最多连接 {ent.max_exchange_accounts} 个交易所账户，"
            "升级套餐后可增加数量"
        )
    return ent


async def assert_bot_quota(db: AsyncSession, user_id: int) -> Entitlement:
    """创建机器人前的配额校验；超限抛 PermissionDenied（前端提示升级）。"""
    ent = await user_entitlement(db, user_id)
    if ent.max_bots is not None and ent.bots_used >= ent.max_bots:
        raise PermissionDenied(
            f"当前套餐「{ent.plan_name}」最多同时监控 {ent.max_bots} 个交易员，"
            "升级套餐后可增加监控数量"
        )
    return ent


async def assert_push_channel(db: AsyncSession, user_id: int, channel: str) -> Entitlement:
    """绑定/修改推送渠道前的权限校验。"""
    ent = await user_entitlement(db, user_id)
    if not ent.allows_channel(channel):
        raise PermissionDenied(
            f"当前套餐「{ent.plan_name}」不支持该推送渠道，升级套餐后可解锁"
        )
    return ent
