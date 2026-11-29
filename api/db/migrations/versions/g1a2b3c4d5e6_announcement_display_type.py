"""公告展示类型 display_type（banner / popup / both）

Revision ID: g1a2b3c4d5e6
Revises: u2v3w4x5y6z7
Create Date: 2026-11-29
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "g1a2b3c4d5e6"
down_revision = "u2v3w4x5y6z7"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "announcements",
        sa.Column("display_type", sa.String(16), nullable=False, server_default="banner"),
    )


def downgrade() -> None:
    op.drop_column("announcements", "display_type")
