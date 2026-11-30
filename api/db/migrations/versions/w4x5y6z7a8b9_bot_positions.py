"""新增 bot_positions：机器人级仓位账本（多机器人共享账户的正确归属）

Revision ID: w4x5y6z7a8b9
Revises: v3w4x5y6z7a8
Create Date: 2026-11-30

同一交易账户可被多个跟单机器人使用。此前开平仓直接读账户净持仓，
多个机器人同币种会互相平仓；新增账本按 bot_id + symbol + side 记账。
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "w4x5y6z7a8b9"
down_revision = "v3w4x5y6z7a8"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "bot_positions",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("bot_id", sa.Integer(), sa.ForeignKey("copy_bots.id"), nullable=False),
        sa.Column("exchange", sa.String(length=16), nullable=False),
        sa.Column("symbol", sa.String(length=32), nullable=False),
        sa.Column("side", sa.String(length=8), nullable=False),
        sa.Column("qty", sa.Float(), nullable=False, server_default="0"),
        sa.Column("entry_price", sa.Float(), nullable=False, server_default="0"),
        sa.Column("realized_pnl", sa.Float(), nullable=False, server_default="0"),
        sa.Column("status", sa.String(length=8), nullable=False, server_default="open"),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.UniqueConstraint("bot_id", "symbol", "side", name="uq_bot_positions_bot_symbol_side"),
    )
    op.create_index("ix_bot_positions_bot_id", "bot_positions", ["bot_id"])


def downgrade() -> None:
    op.drop_index("ix_bot_positions_bot_id", table_name="bot_positions")
    op.drop_table("bot_positions")
