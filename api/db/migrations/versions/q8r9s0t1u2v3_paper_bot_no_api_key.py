"""模拟盘免 API Key + 初始资金

Revision ID: q8r9s0t1u2v3
Revises: p7q8r9s0t1u2
Create Date: 2026-11-27
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "q8r9s0t1u2v3"
down_revision = "p7q8r9s0t1u2"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # 模拟盘不触达交易所，无需 API Key；实盘由应用层强制校验
    op.alter_column("copy_bots", "api_key_id", existing_type=sa.Integer(), nullable=True)
    op.add_column(
        "copy_bots",
        sa.Column("paper_start_balance", sa.Float(), nullable=False, server_default="10000"),
    )


def downgrade() -> None:
    # 回滚前先清理无 Key 的模拟盘机器人，否则 api_key_id 无法恢复非空
    op.execute("DELETE FROM copy_bots WHERE api_key_id IS NULL")
    op.drop_column("copy_bots", "paper_start_balance")
    op.alter_column("copy_bots", "api_key_id", existing_type=sa.Integer(), nullable=False)
