"""头像支持用户上传：avatar 扩为 Text

Revision ID: i4d5e6f7a8b9
Revises: h3c4d5e6f7a8
Create Date: 2026-11-29
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "i4d5e6f7a8b9"
down_revision = "h3c4d5e6f7a8"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.alter_column(
        "users",
        "avatar",
        existing_type=sa.String(16),
        type_=sa.Text(),
        existing_nullable=True,
    )


def downgrade() -> None:
    # 上传头像（data URI）无法塞回 String(16)，降级时清空
    op.execute("UPDATE users SET avatar = NULL WHERE avatar LIKE 'data:%'")
    op.alter_column(
        "users",
        "avatar",
        existing_type=sa.Text(),
        type_=sa.String(16),
        existing_nullable=True,
    )
