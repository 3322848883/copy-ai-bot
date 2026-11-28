"""api_keys 支持同交易所多账户（P1 多账户扩容）。

Revision ID: u2v3w4x5y6z7
Revises: t1u2v3w4x5y6
Create Date: 2026-11-28
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "u2v3w4x5y6z7"
down_revision = "t1u2v3w4x5y6"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("api_keys", sa.Column("label", sa.String(length=64), nullable=True))
    # 同一交易所允许多个 API Key（子账户/多账户并行），只保留 user_id 索引
    op.drop_constraint("uq_api_key_user_exchange", "api_keys", type_="unique")


def downgrade() -> None:
    op.create_unique_constraint("uq_api_key_user_exchange", "api_keys", ["user_id", "exchange"])
    op.drop_column("api_keys", "label")
