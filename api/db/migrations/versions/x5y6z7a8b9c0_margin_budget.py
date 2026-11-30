"""copy_bots 增加保证金预算（固定金额 / 账户权益百分比）

Revision ID: x5y6z7a8b9c0
Revises: w4x5y6z7a8b9
Create Date: 2026-11-30

原来 fixed/percent 只控制「单笔」保证金，连续信号会不断叠加仓位。
新增累计预算：机器人最多占用这么多保证金，用完不再开新仓。
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "x5y6z7a8b9c0"
down_revision = "w4x5y6z7a8b9"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "copy_bots",
        sa.Column("margin_budget_mode", sa.String(length=16), nullable=False, server_default="none"),
    )
    op.add_column("copy_bots", sa.Column("margin_budget_value", sa.Float(), nullable=True))


def downgrade() -> None:
    op.drop_column("copy_bots", "margin_budget_value")
    op.drop_column("copy_bots", "margin_budget_mode")
