"""copy_bots 增加杠杆模式 / 加入时同步策略（对齐竞品跟单配置）。

Revision ID: s0t1u2v3w4x5
Revises: r9s0t1u2v3w4
Create Date: 2026-11-28
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "s0t1u2v3w4x5"
down_revision = "r9s0t1u2v3w4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "copy_bots",
        sa.Column("leverage_mode", sa.String(length=16), server_default="fixed", nullable=False),
    )
    op.add_column(
        "copy_bots",
        sa.Column("sync_on_join", sa.String(length=16), server_default="new_only", nullable=False),
    )


def downgrade() -> None:
    op.drop_column("copy_bots", "sync_on_join")
    op.drop_column("copy_bots", "leverage_mode")
