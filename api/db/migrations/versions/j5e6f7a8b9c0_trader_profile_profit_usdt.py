"""交易员画像增加带单收益额（USDT）

Revision ID: j5e6f7a8b9c0
Revises: i4d5e6f7a8b9
Create Date: 2026-11-29
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "j5e6f7a8b9c0"
down_revision = "i4d5e6f7a8b9"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("trader_profiles", sa.Column("profit_usdt", sa.Float(), nullable=True))


def downgrade() -> None:
    op.drop_column("trader_profiles", "profit_usdt")
