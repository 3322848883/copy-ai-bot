# identity 模块（M1 T1.4：G06 PlatformPool / G27 交易所邀请码）
from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from api.core.errors import ConflictError, NotFoundError
from api.models.exchange import ExchangeInviteCode, PlatformPool
from api.models.user import Identity, User
from api.services.audit.service import AuditService
from api.services.settings import service as settings_svc

ALLOWED_EXCHANGES = ("gate", "binance", "okx", "bybit", "bitget")


class IdentityService:
    def __init__(self, db: AsyncSession, audit: AuditService) -> None:
        self.db = db
        self.audit = audit

    # ── 选所属所（一次性）──
    async def choose_exchange(self, user_id: int, exchange: str) -> Identity:
        exchange = exchange.lower()
        if exchange not in ALLOWED_EXCHANGES:
            raise NotFoundError(f"不支持的交易所: {exchange}")

        identity = await self.db.get(Identity, user_id)
        if identity is None:
            identity = Identity(user_id=user_id, exchange=exchange)
            self.db.add(identity)
            await self.db.commit()
            await self.db.refresh(identity)
            return identity
        if identity.exchange is not None:
            # 验收门：选所后再选所 → 409
            raise ConflictError("已选择所属交易所，不可重复选择")
        identity.exchange = exchange
        await self.db.commit()
        await self.db.refresh(identity)
        return identity

    # ── 好友邀请码（防循环 + 一次性 + ★ 注册后 24h 内才可绑定，不允许事后补填）──
    async def bind_invite_code(self, user_id: int, code: str) -> Identity:
        """绑定好友邀请码：校验邀请人存在、防自邀、防循环（祖先链回溯）。"""
        code = code.strip().upper()
        if not code:
            raise NotFoundError("邀请码不能为空")

        # ★ 补填时限：好友码仅限注册后 24 小时内绑定（与交易所码不同，不允许事后补填）
        user = await self.db.get(User, user_id)
        if user is not None and user.created_at is not None:
            from datetime import timedelta

            now = datetime.now(timezone.utc)
            created = user.created_at if user.created_at.tzinfo else user.created_at.replace(tzinfo=timezone.utc)
            if now > created + timedelta(hours=24):
                raise ConflictError("好友邀请码仅限注册后 24 小时内绑定，已超时")

        inviter = await self.db.scalar(
            select(User).join(Identity, Identity.user_id == User.id).where(Identity.invite_code == code)
        )
        if inviter is None:
            identity = await self._get_or_create(user_id)
            # ★ 一次性绑定必须在平台池标记前校验：auto_detect 会把 identity_type
            #   置为 sub_account，若先标记后校验会把自己刚做的绑定判成重复。
            self._guard_one_time_bind(identity)
            # 非好友码：检查是否平台池码（★ G06）
            pool_hit = await self.auto_detect_platform_pool(user_id, code)
            if pool_hit:
                await self.db.commit()
                await self.audit.log(
                    actor_id=user_id,
                    action="identity.bind_invite",
                    target_type="identity",
                    target_id=user_id,
                    after={"code": code, "source": "platform_pool"},
                )
                return identity
            raise NotFoundError("邀请码无效")
        if inviter.id == user_id:
            raise ConflictError("不能邀请自己")

        identity = await self._get_or_create(user_id)
        self._guard_one_time_bind(identity)  # 一次性绑定：已绑定则拒绝覆盖

        # 防循环（双向检测）：
        #   1) 邀请人是本用户祖先（本用户下游邀请上游）→ 成环
        #   2) 本用户是邀请人祖先（互邀 2 元环 A↔B）→ 成环
        if await self._is_ancestor_of(inviter.id, user_id):
            raise ConflictError("邀请关系成环，已拒绝")
        if await self._is_ancestor_of(user_id, inviter.id):
            raise ConflictError("邀请关系成环，已拒绝")

        identity.inviter_id = inviter.id
        # ★ 不覆盖 identity.invite_code：该字段是用户自己的专属邀请码（ReferralService
        #   生成并对外分享）。绑定关系以 inviter_id / invites 表为准，否则一个用户
        #   查看过自己的邀请码后就再也无法绑定好友码（被误判为「已绑定」）。
        await self.db.commit()
        await self.db.refresh(identity)

        # 创建 Invite 关系记录（供奖励 T4.5 使用）

        from api.models.billing import Invite

        existing_invite = await self.db.scalar(select(Invite).where(Invite.invitee_id == user_id))
        if existing_invite is None:
            self.db.add(
                Invite(
                    inviter_id=inviter.id,
                    invitee_id=user_id,
                    code=code,
                    bound_at=datetime.now(timezone.utc),
                    locked=True,
                )
            )
            await self.db.commit()

        # ★ G06：命中平台池自动标记主号下级
        await self.auto_detect_platform_pool(user_id, code)
        await self.audit.log(
            actor_id=user_id,
            action="identity.bind_invite",
            target_type="identity",
            target_id=user_id,
            after={"inviter_id": inviter.id, "code": code, "source": "friend"},
        )
        return identity

    # ── ★ G27 交易所邀请码核实（选填，注册后可补填，绑定后待管理员复核，复核通过发放邀请奖励）──
    async def verify_and_bind_exchange_invite(
        self, user_id: int, exchange: str, code: str
    ) -> tuple[bool, str]:
        """核实链：码存在 → active → 未达上限 → 属于所选所。待复核/已通过不可重复，驳回可重绑。"""
        code = code.strip().upper()

        identity = await self._get_or_create(user_id)
        if identity.exchange_invite_code:
            if identity.exchange_invite_status == "pending":
                return False, "已提交绑定，正在等待管理员复核"
            if identity.exchange_invite_status != "rejected":
                return False, "已绑定交易所邀请码，不可重复绑定"
            # 驳回 → 允许重新绑定，先释放旧码计数
            old_record = await self.db.scalar(
                select(ExchangeInviteCode).where(
                    ExchangeInviteCode.code == identity.exchange_invite_code,
                )
            )
            if old_record is not None and old_record.bind_count > 0:
                old_record.bind_count -= 1

        record = await self.db.scalar(
            select(ExchangeInviteCode).where(
                ExchangeInviteCode.exchange == exchange.lower(),
                ExchangeInviteCode.code == code,
            )
        )
        if record is None:
            return False, "邀请码不存在或不属于所选交易所"

        if record.status != "active":
            return False, "邀请码已停用"

        if record.max_binds is not None and record.bind_count >= record.max_binds:
            return False, "邀请码已达绑定上限，请更换"

        identity.exchange_invite_code = code
        identity.exchange_invite_status = "pending"
        record.bind_count += 1
        await self.db.commit()

        await self.audit.log(
            actor_id=user_id,
            action="identity.bind_exchange_invite",
            target_type="identity",
            target_id=user_id,
            after={"exchange": exchange, "code": code, "bind_count": record.bind_count, "status": "pending"},
        )
        return True, "ok"

    # ── ★ G06 平台池自动识别 ──
    async def auto_detect_platform_pool(self, user_id: int, invite_code: str) -> bool:
        """命中 PlatformPool 且交易所匹配 → 按后台配置发放邀请奖励（不再直接免订阅）。"""
        code = invite_code.strip().upper()
        pool = await self.db.scalar(
            select(PlatformPool).where(PlatformPool.invite_code == code, PlatformPool.is_active.is_(True))
        )
        if pool is None:
            return False

        identity = await self._get_or_create(user_id)
        if identity.exchange is not None and identity.exchange == pool.exchange.lower():
            reward = await self.grant_invite_reward(user_id, source="platform_pool")
            await self.audit.log(
                actor_id=user_id,
                action="identity.platform_pool_hit",
                target_type="identity",
                target_id=user_id,
                after={"pool_code": code, "exchange": pool.exchange, "reward": reward},
                reason="命中平台资源池（G06）",
            )
            return True
        return False

    # ── ★ 邀请奖励发放（交易所邀请码复核通过 / 平台池命中）──
    async def grant_invite_reward(self, user_id: int, source: str) -> dict | None:
        """按后台「邀请奖励」配置发放指定套餐（叠加顺延），每用户仅发放一次。

        - invite_reward_plan_id 为空 / 套餐不存在 → 不发放
        - invite_reward_days > 0 → 覆盖套餐时长
        - 已发放过（invite_reward_granted_at 非空）→ 直接跳过，避免重复点复核叠加
        """
        identity = await self._get_or_create(user_id)
        if not identity.invite_reward_source:
            identity.invite_reward_source = source
        if identity.invite_reward_granted_at is not None:
            await self.db.commit()
            return None

        plan_id = str(settings_svc.get_rule("invite_reward_plan_id") or "").strip()
        plan = settings_svc.get_plan(plan_id) if plan_id else None
        if plan is None or not plan.get("enabled", True):
            await self.db.commit()
            return None

        override_days = int(settings_svc.get_rule("invite_reward_days") or 0)
        days = override_days if override_days > 0 else int(plan["duration_days"])

        from api.services.billing.service import BillingService

        sub = await BillingService(self.db).grant_plan_subscription(user_id, plan_id, days)
        identity.invite_reward_granted_at = datetime.now(timezone.utc)
        await self.db.commit()

        reward = {
            "plan_id": plan_id,
            "plan_name": plan.get("name") or plan_id,
            "days": days,
            "expires_at": sub.expires_at.isoformat() if sub.expires_at else None,
            "source": source,
        }
        await self.audit.log(
            actor_id=user_id,
            action="identity.invite_reward_granted",
            target_type="identity",
            target_id=user_id,
            after=reward,
        )
        return reward

    # ── 工具 ──
    def _guard_one_time_bind(self, identity: Identity) -> None:
        """一次性绑定：已绑定好友（inviter_id）或已是平台池下级则拒绝覆盖（T1.4）。

        ★ 不能再用 invite_code 判断：该字段存的是用户自己的专属邀请码，
          注册/查看邀请码后即非空，会导致任何绑定都被误判为重复。
        """
        if (
            identity.inviter_id is not None
            or identity.identity_type == "sub_account"
            or identity.invite_reward_source == "platform_pool"
        ):
            raise ConflictError("已绑定邀请码，不可重复绑定")

    async def _is_ancestor_of(self, ancestor_id: int, descendant_id: int) -> bool:
        """沿 inviter 祖先链回溯，判断 ancestor_id 是否为 descendant_id 的祖先（防循环）。"""
        cursor = descendant_id
        visited: set[int] = set()
        while cursor is not None:
            if cursor == ancestor_id:
                return True
            if cursor in visited:
                break
            visited.add(cursor)
            parent = await self.db.get(Identity, cursor)
            cursor = parent.inviter_id if parent else None
        return False

    async def _get_or_create(self, user_id: int) -> Identity:
        identity = await self.db.get(Identity, user_id)
        if identity is None:
            identity = Identity(user_id=user_id)
            self.db.add(identity)
            await self.db.flush()
        return identity
