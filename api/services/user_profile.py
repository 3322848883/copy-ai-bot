"""用户资料辅助：8 位公开 ID / 内置头像 / 昵称。"""
from __future__ import annotations

import base64
import binascii
import secrets

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from api.models.user import User

# 与前端 web-ui/components/UserAvatar.tsx 保持一致
AVATAR_KEYS: tuple[str, ...] = tuple(f"av_{i}" for i in range(1, 11))


def random_avatar() -> str:
    """随机分配一套内置头像。"""
    return secrets.choice(AVATAR_KEYS)


def default_nickname(email: str, public_uid: str) -> str:
    """默认昵称：邮箱前缀（≤20 字），异常时用「用户+ID后4位」。"""
    local = (email or "").split("@", 1)[0].strip()[:20]
    return local or f"用户{public_uid[-4:]}"


async def generate_public_uid(db: AsyncSession) -> str:
    """生成全局唯一的随机 8 位数字 ID（10000000-99999999）。"""
    for _ in range(50):
        uid = str(secrets.randbelow(90_000_000) + 10_000_000)
        exists = await db.scalar(select(User.id).where(User.public_uid == uid))
        if not exists:
            return uid
    raise RuntimeError("8 位用户 ID 生成失败，请重试")


_IMAGE_HEADERS = {
    "data:image/jpeg;base64",
    "data:image/jpg;base64",
    "data:image/png;base64",
    "data:image/webp;base64",
}
_MAX_AVATAR_CHARS = 220_000  # data URI 字符上限（约 160KB 原图）
_MAX_AVATAR_BYTES = 160_000


def validate_avatar(value: str) -> str:
    """校验内置头像或上传的 data URI；不合法抛 ValueError。"""
    if value in AVATAR_KEYS:
        return value
    if not value.startswith("data:image/"):
        raise ValueError("头像不合法")
    header, _, payload = value.partition(",")
    if header not in _IMAGE_HEADERS:
        raise ValueError("仅支持 JPG / PNG / WebP 图片")
    if len(value) > _MAX_AVATAR_CHARS:
        raise ValueError("头像图片过大（请控制在 150KB 内）")
    try:
        raw = base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("头像数据无效") from exc
    if len(raw) > _MAX_AVATAR_BYTES:
        raise ValueError("头像图片过大（请控制在 150KB 内）")
    return value


def ensure_profile(user: User, uid: str) -> bool:
    """补齐缺失资料；返回是否有改动（调用方决定 commit）。"""
    changed = False
    if not user.public_uid:
        user.public_uid = uid
        changed = True
    if not user.avatar:
        user.avatar = random_avatar()
        changed = True
    if not user.nickname:
        user.nickname = default_nickname(user.email, user.public_uid or uid)
        changed = True
    return changed
