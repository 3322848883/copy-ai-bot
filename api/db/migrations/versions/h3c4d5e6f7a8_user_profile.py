"""用户资料：昵称 / 头像 / 8 位公开 ID

Revision ID: h3c4d5e6f7a8
Revises: g1a2b3c4d5e6
Create Date: 2026-11-29
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "h3c4d5e6f7a8"
down_revision = "g1a2b3c4d5e6"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("users", sa.Column("nickname", sa.String(32), nullable=True))
    op.add_column("users", sa.Column("avatar", sa.String(16), nullable=True))
    op.add_column("users", sa.Column("public_uid", sa.String(8), nullable=True))
    op.create_index("ix_users_public_uid", "users", ["public_uid"], unique=True)

    # 老用户：随机分配 10 套内置头像之一 + 8 位唯一 ID
    op.execute("UPDATE users SET avatar = 'av_' || (1 + floor(random() * 10))::int WHERE avatar IS NULL")
    op.execute(
        """
        DO $$
        DECLARE r RECORD; v text;
        BEGIN
          FOR r IN SELECT id FROM users WHERE public_uid IS NULL LOOP
            LOOP
              v := (10000000 + floor(random() * 90000000))::bigint::text;
              BEGIN
                UPDATE users SET public_uid = v WHERE id = r.id;
                EXIT;
              EXCEPTION WHEN unique_violation THEN
              END;
            END LOOP;
          END LOOP;
        END $$;
        """
    )
    op.execute("UPDATE users SET nickname = left(split_part(email, '@', 1), 20) WHERE nickname IS NULL")


def downgrade() -> None:
    op.drop_index("ix_users_public_uid", table_name="users")
    op.drop_column("users", "public_uid")
    op.drop_column("users", "avatar")
    op.drop_column("users", "nickname")
