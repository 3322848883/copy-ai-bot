"""ORM 模型统一出口（注册到 Base.metadata，供 Alembic 与代码使用）。"""
from api.models.user import User, Identity, IdentityExchange, ApiKey
from api.models.exchange import (
    Exchange,
    ContractSpec,
    PlatformPool,
    ExchangeInviteCode,
)
from api.models.signal import SourceSignal, Trader, Strategy, TraderProfile, StrategyReview
from api.models.bot import BotPosition, CopyBot, CopyOrder, PositionSnapshot
from api.models.billing import (
    Subscription,
    PaymentOrder,
    Reward,
    Withdrawal,
    Invite,
    PlatformAddress,
)
from api.models.audit import AuditEvent, Notification
from api.models.announcement import Announcement
from api.models.notify import UserNotifyChannel, NotifyLog
from api.models.support import SupportTicket

__all__ = [
    "User",
    "Identity",
    "IdentityExchange",
    "ApiKey",
    "Exchange",
    "ContractSpec",
    "PlatformPool",
    "ExchangeInviteCode",
    "SourceSignal",
    "Trader",
    "Strategy",
    "TraderProfile",
    "StrategyReview",
    "CopyBot",
    "CopyOrder",
    "BotPosition",
    "PositionSnapshot",
    "Subscription",
    "PaymentOrder",
    "Reward",
    "Withdrawal",
    "Invite",
    "PlatformAddress",
    "AuditEvent",
    "Notification",
    "Announcement",
    "UserNotifyChannel",
    "NotifyLog",
    "SupportTicket",
]
