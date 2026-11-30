"""copy_orders 记录实际/估算手续费，供定时对账补差

Revision ID: z7a8b9c0d1e2
Revises: y6z7a8b9c0d1
Create Date: 2026-11-30
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "z7a8b9c0d1e2"
down_revision = "y6z7a8b9c0d1"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "copy_orders",
        sa.Column("fee_usdt", sa.Float(), nullable=False, server_default="0"),
    )
    op.add_column(
        "copy_orders",
        sa.Column("fee_estimated", sa.Boolean(), nullable=False, server_default=sa.false()),
    )


def downgrade() -> None:
    op.drop_column("copy_orders", "fee_estimated")
    op.drop_column("copy_orders", "fee_usdt")
