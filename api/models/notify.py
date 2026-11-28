"""外部消息推送模型：用户渠道 / 发送日志。"""
from __future__ import annotations

from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String, Text, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from api.db.base import Base, TimestampMixin


class UserNotifyChannel(TimestampMixin, Base):
    """用户绑定的外部推送渠道（飞书/企微/Telegram/邮件/微信 iLink）。"""

    __tablename__ = "user_notify_channels"

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    # FEISHU / WECOM / TELEGRAM / EMAIL / WECHAT_ILINK
    channel: Mapped[str] = mapped_column(String(16))
    endpoint: Mapped[str] = mapped_column(String(512))  # webhook / chat_id / 邮箱 / 微信 peer_id
    secret_enc: Mapped[str | None] = mapped_column(Text, nullable=True)  # AES-256-GCM 密文
    label: Mapped[str | None] = mapped_column(String(64), nullable=True)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    verified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class NotifyLog(Base):
    """单渠道投递日志（dedupe_key 唯一，重复投递直接跳过）。"""

    __tablename__ = "notify_logs"

    id: Mapped[int] = mapped_column(primary_key=True)
    dedupe_key: Mapped[str] = mapped_column(String(128))
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"), index=True, nullable=True)
    channel: Mapped[str] = mapped_column(String(16))
    type: Mapped[str] = mapped_column(String(32))
    target: Mapped[str] = mapped_column(String(256))
    title: Mapped[str] = mapped_column(String(200))
    body: Mapped[str] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(16), default="PENDING")  # PENDING / SENT / FAILED / SKIPPED
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    last_error: Mapped[str | None] = mapped_column(String(300), nullable=True)
    sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False, index=True
    )

    __table_args__ = (UniqueConstraint("dedupe_key", name="uq_notify_logs_dedupe_key"),)
