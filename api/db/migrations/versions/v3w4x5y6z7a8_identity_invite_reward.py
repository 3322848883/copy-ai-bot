"""identities 加邀请奖励发放记录：来源 + 发放时间

Revision ID: v3w4x5y6z7a8
Revises: j5e6f7a8b9c0
Create Date: 2026-11-29

交易所邀请码复核通过 / 命中平台资源池不再直接免订阅，
改为按后台「邀请奖励」配置的套餐发放订阅（可叠加顺延），每用户仅发放一次。
"""
from alembic import op
import sqlalchemy as sa

revision = "v3w4x5y6z7a8"
down_revision = "j5e6f7a8b9c0"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "identities",
        sa.Column("invite_reward_source", sa.String(length=16), nullable=True),
    )
    op.add_column(
        "identities",
        sa.Column("invite_reward_granted_at", sa.DateTime(timezone=True), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("identities", "invite_reward_granted_at")
    op.drop_column("identities", "invite_reward_source")
