"""bot_positions 增加每仓实际占用保证金

Revision ID: y6z7a8b9c0d1
Revises: x5y6z7a8b9c0
Create Date: 2026-11-30

跟随/最大杠杆模式下，同一机器人不同订单的实际杠杆可能不同；只用一个
配置杠杆重算锁定保证金会漂移。改为在账本中记录每仓实际保证金：
开仓按成交价累计，平仓按数量比例释放。
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "y6z7a8b9c0d1"
down_revision = "x5y6z7a8b9c0"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "bot_positions",
        sa.Column("margin_usdt", sa.Float(), nullable=False, server_default="0"),
    )


def downgrade() -> None:
    op.drop_column("bot_positions", "margin_usdt")
