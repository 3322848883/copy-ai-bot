"""更优价等待入场：source_signals 锚价 + copy_orders 等待字段

Revision ID: a8b9c0d1e2f3
Revises: z7a8b9c0d1e2
Create Date: 2026-12-01
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "a8b9c0d1e2f3"
down_revision = "z7a8b9c0d1e2"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("source_signals", sa.Column("price", sa.Float(), nullable=True))
    op.add_column("copy_orders", sa.Column("anchor_price", sa.Float(), nullable=True))
    op.add_column("copy_orders", sa.Column("target_price", sa.Float(), nullable=True))
    op.add_column(
        "copy_orders",
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.add_column("copy_orders", sa.Column("wait_reason", sa.String(length=64), nullable=True))
    op.create_index("ix_copy_orders_status", "copy_orders", ["status"], unique=False)


def downgrade() -> None:
    op.drop_index("ix_copy_orders_status", table_name="copy_orders")
    op.drop_column("copy_orders", "wait_reason")
    op.drop_column("copy_orders", "expires_at")
    op.drop_column("copy_orders", "target_price")
    op.drop_column("copy_orders", "anchor_price")
    op.drop_column("source_signals", "price")
