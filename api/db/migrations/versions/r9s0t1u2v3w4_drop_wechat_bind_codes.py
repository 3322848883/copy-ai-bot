"""移除微信 6 位绑定码表（改为每个用户扫码绑定自己的机器人）

Revision ID: r9s0t1u2v3w4
Revises: q8r9s0t1u2v3
Create Date: 2026-11-28
"""
from __future__ import annotations

from alembic import op

revision = "r9s0t1u2v3w4"
down_revision = "q8r9s0t1u2v3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # 旧的「加平台机器人好友 + 发 6 位码」模型已废弃，表不再使用
    op.execute("DROP TABLE IF EXISTS wechat_bind_codes")


def downgrade() -> None:
    # 历史绑定码无保留价值，不恢复
    pass
