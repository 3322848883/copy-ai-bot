# 外部消息推送路由（用户渠道 CRUD / 测试 / 微信扫码绑定 / 发送日志）
from __future__ import annotations

import json
import re
from datetime import datetime, timezone

import httpx
from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select

from api.core.errors import NotFoundError, ValidationError
from api.deps import DbDep, get_current_user
from api.models.notify import NotifyLog, UserNotifyChannel
from api.services.billing.entitlements import assert_push_channel, user_entitlement
from api.services.notification.channels import NotifyMessage
from api.services.notification.channels import _qqbot_credentials
from api.services.notification.fanout import (
    decrypt_secret,
    encrypt_secret,
    send_to_target,
    wechat_auth_from_secret,
    wechat_context_from_secret,
)
from api.services.notification.wechat_gateway import (
    IlinkError,
    pick_context,
    poll_login,
    poll_updates,
    start_login,
)

router = APIRouter(prefix="/notify", tags=["notify"])

CHANNEL_TYPES = ("FEISHU", "WECOM", "TELEGRAM", "EMAIL", "QQBOT", "WECHAT_ILINK")
MAX_PER_CHANNEL = 3
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_QQ_TARGET_RE = re.compile(r"^[A-Za-z0-9_-]{8,128}$")


class ChannelIn(BaseModel):
    """新增 / 修改渠道入参（id 存在时为修改）。"""

    id: int | None = None
    channel: str = Field(description="渠道类型：FEISHU/WECOM/TELEGRAM/EMAIL/QQBOT/WECHAT_ILINK")
    endpoint: str = Field(min_length=1, max_length=512, description="webhook / chat_id / 邮箱 / QQ OpenID / 微信 peer_id")
    secret: str | None = Field(default=None, max_length=512, description="渠道密钥（Telegram bot token 等）")
    label: str | None = Field(default=None, max_length=64, description="备注名")
    enabled: bool | None = Field(default=None, description="是否启用")


class ChannelEnabledIn(BaseModel):
    """渠道启停入参。"""

    enabled: bool


class TelegramTokenIn(BaseModel):
    """Telegram Bot Token（仅用于换取 chat_id，不落库）。"""

    token: str = Field(min_length=8, max_length=256, description="形如 123456789:AA... 的 bot token")


def _validate(body: ChannelIn) -> None:
    """渠道参数校验（中文错误提示）。"""
    if body.channel not in CHANNEL_TYPES:
        raise ValidationError("不支持的渠道类型")
    endpoint = body.endpoint.strip()
    if body.channel == "FEISHU" and not endpoint.startswith("https://open.feishu.cn/"):
        raise ValidationError("飞书请填 open.feishu.cn 的机器人 webhook")
    if body.channel == "WECOM" and not endpoint.startswith("https://qyapi.weixin.qq.com/"):
        raise ValidationError("企微请填 qyapi.weixin.qq.com 的群机器人 webhook")
    if body.channel == "TELEGRAM":
        if not body.secret:
            raise ValidationError("Telegram 需要 bot token")
        if ":" not in body.secret.strip():
            raise ValidationError("Telegram bot token 格式不正确（形如 123456789:AA...）")
    if body.channel == "EMAIL" and not _EMAIL_RE.match(endpoint):
        raise ValidationError("邮箱格式不正确")
    if body.channel == "QQBOT":
        if not _QQ_TARGET_RE.match(endpoint):
            raise ValidationError("QQ 目标 OpenID 格式不正确（注意不是 AppID，填用户/群/频道的 OpenID）")
        app_id, app_secret = _qqbot_credentials(body.secret)
        if not app_id.isdigit() or len(app_secret) < 16:
            raise ValidationError("QQ 机器人凭据格式应为 AppID:AppSecret（AppID 为纯数字）")
    if body.channel == "WECHAT_ILINK":
        raise ValidationError("微信通知请使用「扫码开启」绑定自己的微信，无需手动添加")


def _mask_endpoint(channel: str, endpoint: str) -> str:
    """脱敏：邮箱保留首尾，webhook 中的 token/secret 参数遮蔽。"""
    if channel == "EMAIL":
        at = endpoint.find("@")
        return f"{endpoint[:2]}***{endpoint[at:]}" if at > 0 else "***"
    return re.sub(
        r"([?&](?:access_token|key|token|secret)=)[^&]+",
        r"\1***",
        endpoint,
        flags=re.IGNORECASE,
    )


def _to_dict(row: UserNotifyChannel, user_id: int) -> dict:
    item = {
        "id": row.id,
        "channel": row.channel,
        "endpoint": _mask_endpoint(row.channel, row.endpoint),
        "label": row.label,
        "enabled": row.enabled,
        "has_secret": bool(row.secret_enc),
        "verified_at": row.verified_at.isoformat() if row.verified_at else None,
        "created_at": row.created_at.isoformat() if row.created_at else None,
    }
    if row.channel == "WECHAT_ILINK":
        # 微信还需要用户先给机器人发过一条消息（换到 context_token 才算激活）
        secret = decrypt_secret(user_id, row.channel, row.secret_enc)
        item["wechat_ready"] = bool(wechat_context_from_secret(secret))
    return item


@router.get("/channels")
async def list_channels(db: DbDep, user_id: int = Depends(get_current_user)) -> dict:
    """我的推送渠道（secret 不回显，endpoint 脱敏）。"""
    rows = (
        await db.execute(
            select(UserNotifyChannel)
            .where(UserNotifyChannel.user_id == user_id)
            .order_by(UserNotifyChannel.id.asc())
        )
    ).scalars().all()
    return {
        "sse": {
            "channel": "SSE",
            "available": True,
            "note": "站内实时推送（WebSocket，打开页面即生效，无需配置）",
        },
        "channels": [_to_dict(row, user_id) for row in rows],
        # 当前套餐权益：可用渠道类型 + 监控配额，供前端置灰/提示升级
        "entitlement": (await user_entitlement(db, user_id)).to_dict(),
    }


@router.post("/channels")
async def upsert_channel(
    body: ChannelIn,
    db: DbDep,
    user_id: int = Depends(get_current_user),
) -> dict:
    """新增 / 修改渠道（同一用户同一渠道最多 3 个）。"""
    _validate(body)
    # ★ 订阅权益：低档套餐只能使用部分渠道（如试用仅邮件），超限提示升级
    await assert_push_channel(db, user_id, body.channel)
    endpoint = body.endpoint.strip()

    if body.id is not None:
        row = await db.scalar(
            select(UserNotifyChannel).where(
                UserNotifyChannel.id == body.id,
                UserNotifyChannel.user_id == user_id,
            )
        )
        if row is None:
            raise NotFoundError("渠道不存在")
        old_channel = row.channel
        row.channel = body.channel
        row.endpoint = endpoint
        row.label = body.label
        if body.enabled is not None:
            row.enabled = body.enabled
        if body.secret:
            row.secret_enc = encrypt_secret(user_id, body.channel, body.secret)
        elif body.channel != old_channel:
            # 渠道类型变更后原密钥 AAD 失效，需重新填写
            row.secret_enc = None
        await db.commit()
        return {"id": row.id}

    count = await db.scalar(
        select(func.count(UserNotifyChannel.id)).where(
            UserNotifyChannel.user_id == user_id,
            UserNotifyChannel.channel == body.channel,
        )
    )
    if int(count or 0) >= MAX_PER_CHANNEL:
        raise ValidationError(f"{body.channel} 最多绑定 {MAX_PER_CHANNEL} 个")

    row = UserNotifyChannel(
        user_id=user_id,
        channel=body.channel,
        endpoint=endpoint,
        secret_enc=encrypt_secret(user_id, body.channel, body.secret) if body.secret else None,
        label=body.label,
        enabled=True if body.enabled is None else body.enabled,
    )
    db.add(row)
    await db.commit()
    await db.refresh(row)
    return {"id": row.id}


@router.delete("/channels/{channel_id}")
async def remove_channel(
    channel_id: int,
    db: DbDep,
    user_id: int = Depends(get_current_user),
) -> dict:
    """删除渠道（仅本人）。"""
    await db.execute(
        delete(UserNotifyChannel).where(
            UserNotifyChannel.id == channel_id,
            UserNotifyChannel.user_id == user_id,
        )
    )
    await db.commit()
    return {"ok": True}


@router.post("/wechat/activate")
async def wechat_activate(db: DbDep, user_id: int = Depends(get_current_user)) -> dict:
    """激活微信推送：读取用户给机器人发的最新私信并保存 context_token。"""
    row = await db.scalar(
        select(UserNotifyChannel)
        .where(
            UserNotifyChannel.user_id == user_id,
            UserNotifyChannel.channel == "WECHAT_ILINK",
        )
        .order_by(UserNotifyChannel.id.desc())
    )
    if row is None:
        raise ValidationError("请先扫码绑定微信")
    secret = decrypt_secret(user_id, row.channel, row.secret_enc)
    auth = wechat_auth_from_secret(secret)
    if auth is None:
        raise ValidationError("微信凭据已失效，请重新扫码绑定")
    try:
        updates = await poll_updates(auth, timeout=8.0)
    except IlinkError as exc:
        return {"activated": False, "message": f"读取消息失败：{exc}"}
    picked = pick_context(updates.get("msgs"), row.endpoint)
    if picked is None:
        return {
            "activated": False,
            "message": "还没有收到你的微信消息：请在微信里找到这个机器人，给它发送任意一条消息（如「你好」），再点「完成验证」",
        }
    sender, context_token = picked
    data = json.loads(secret)
    data["contextToken"] = context_token
    # 扫码得到的 user_id 与入站发送者不一致时，以实际发消息的人为准
    row.endpoint = sender[:512]
    row.secret_enc = encrypt_secret(user_id, row.channel, json.dumps(data, ensure_ascii=False))
    row.enabled = True
    row.verified_at = datetime.now(timezone.utc)
    await db.commit()
    return {"activated": True, "peer": sender}


@router.post("/channels/{channel_id}/enabled")
async def set_channel_enabled(
    channel_id: int,
    body: ChannelEnabledIn,
    db: DbDep,
    user_id: int = Depends(get_current_user),
) -> dict:
    """启用 / 停用渠道（停用后信号不再推送到该渠道）。"""
    row = await db.scalar(
        select(UserNotifyChannel).where(
            UserNotifyChannel.id == channel_id,
            UserNotifyChannel.user_id == user_id,
        )
    )
    if row is None:
        raise NotFoundError("渠道不存在")
    row.enabled = body.enabled
    await db.commit()
    return {"ok": True, "enabled": row.enabled}


@router.post("/telegram/chats")
async def telegram_recent_chats(
    body: TelegramTokenIn,
    user_id: int = Depends(get_current_user),
) -> dict:
    """校验 Bot Token 并列出最近给机器人发过消息的会话，用于自动填 chat_id。"""
    token = body.token.strip()
    if ":" not in token:
        raise ValidationError("Bot Token 格式不正确（形如 123456789:AA...）")
    base = f"https://api.telegram.org/bot{token}"
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            me_resp = await client.get(f"{base}/getMe")
            updates_resp = await client.get(f"{base}/getUpdates", params={"limit": 100})
    except httpx.HTTPError as exc:
        raise ValidationError(f"连接 Telegram 失败：{exc}") from exc

    def _payload(resp: httpx.Response) -> dict:
        try:
            data = resp.json()
        except ValueError:
            data = {}
        return data if isinstance(data, dict) else {}

    me = _payload(me_resp)
    if me.get("ok") is not True:
        raise ValidationError(f"Bot Token 无效：{me.get('description') or me_resp.status_code}")
    updates = _payload(updates_resp)
    if updates.get("ok") is not True:
        desc = updates.get("description") or f"HTTP {updates_resp.status_code}"
        raise ValidationError(f"读取会话失败：{desc}（已设置 Webhook 的机器人需先删除 Webhook）")

    chats: dict[str, dict] = {}
    for item in updates.get("result") or []:
        if not isinstance(item, dict):
            continue
        message = item.get("message") or item.get("channel_post") or item.get("edited_message")
        if not isinstance(message, dict):
            continue
        chat = message.get("chat") if isinstance(message.get("chat"), dict) else {}
        chat_id = chat.get("id")
        if chat_id is None:
            continue
        name = (
            chat.get("title")
            or chat.get("username")
            or " ".join(str(v) for v in (chat.get("first_name"), chat.get("last_name")) if v)
            or str(chat_id)
        )
        chats[str(chat_id)] = {
            "chat_id": str(chat_id),
            "name": str(name),
            "type": str(chat.get("type") or ""),
        }
    bot = me.get("result") if isinstance(me.get("result"), dict) else {}
    return {
        "bot": {"username": bot.get("username") or "", "name": bot.get("first_name") or ""},
        "chats": list(chats.values()),
    }


@router.post("/channels/{channel_id}/test")
async def test_channel(
    channel_id: int,
    db: DbDep,
    user_id: int = Depends(get_current_user),
) -> dict:
    """发送一条测试消息；成功后记录 verified_at。"""
    row = await db.scalar(
        select(UserNotifyChannel).where(
            UserNotifyChannel.id == channel_id,
            UserNotifyChannel.user_id == user_id,
        )
    )
    if row is None:
        raise NotFoundError("渠道不存在")

    msg = NotifyMessage(
        type="SYSTEM",
        title="通知测试",
        lines=["这是一条来自信号源平台的测试消息", f"渠道：{row.channel}"],
        dedupe_key=f"test:{row.id}:{datetime.now(timezone.utc).timestamp()}",
    )
    res = await send_to_target(
        row.channel,
        row.endpoint,
        decrypt_secret(user_id, row.channel, row.secret_enc),
        msg,
    )
    ok = res.ok and not res.skipped
    now = datetime.now(timezone.utc)
    # ★ 测试发送也写投递日志，便于用户排查渠道问题（此前测试不落库）
    db.add(
        NotifyLog(
            dedupe_key=f"test:{row.id}:{int(now.timestamp() * 1000)}",
            user_id=user_id,
            channel=row.channel,
            type="SYSTEM",
            target=row.endpoint[:256],
            title=msg.title[:200],
            body="\n".join(msg.lines)[:4000],
            status="SKIPPED" if res.skipped else ("SENT" if res.ok else "FAILED"),
            attempts=1,
            last_error=(res.error or "")[:300] or None,
            sent_at=now if ok else None,
        )
    )
    if ok:
        row.verified_at = now
    await db.commit()
    return {"ok": ok, "error": res.error}


@router.post("/wechat/qr-login")
async def wechat_qr_login(user_id: int = Depends(get_current_user)) -> dict:
    """生成「绑定我的微信」二维码：每个用户登录自己的微信机器人。"""
    try:
        qr = await start_login()
    except IlinkError as exc:
        raise ValidationError(f"获取二维码失败：{exc}") from exc
    content = str(qr.get("qrcode_url") or qr.get("qrcode_img_content") or "")
    if not content:
        raise ValidationError("微信未返回二维码内容，请稍后重试")
    return {"qrcode": qr.get("qrcode"), "qr_content": content, "expire_seconds": 120}


@router.get("/wechat/qr-login/status")
async def wechat_qr_login_status(
    qrcode: str = Query(min_length=1, max_length=256),
    db: DbDep = None,
    user_id: int = Depends(get_current_user),
) -> dict:
    """轮询扫码状态；确认后把该用户的 bot 凭据加密保存为他的微信渠道。"""
    try:
        st = await poll_login(qrcode)
    except IlinkError as exc:
        return {"status": "error", "message": str(exc)}
    status = str(st.get("status") or "")
    if status != "confirmed":
        return {"status": status}

    auth = st.get("auth") if isinstance(st.get("auth"), dict) else {}
    # 扫码人自己就是推送目标（ilink_user_id，形如 xxx@im.wechat）
    peer = str(st.get("ilink_user_id") or "").strip()
    if not auth.get("token") or not peer:
        return {"status": "error", "message": "扫码成功但未取到推送目标，请重新扫码"}

    await assert_push_channel(db, user_id, "WECHAT_ILINK")
    # 同一用户只保留最新绑定的一个微信
    await db.execute(
        delete(UserNotifyChannel).where(
            UserNotifyChannel.user_id == user_id,
            UserNotifyChannel.channel == "WECHAT_ILINK",
        )
    )
    db.add(
        UserNotifyChannel(
            user_id=user_id,
            channel="WECHAT_ILINK",
            endpoint=peer[:512],
            secret_enc=encrypt_secret(user_id, "WECHAT_ILINK", json.dumps(auth, ensure_ascii=False)),
            label="我的微信",
            enabled=True,
            verified_at=datetime.now(timezone.utc),
        )
    )
    await db.commit()
    return {"status": "confirmed", "bot_id": auth.get("botId")}


@router.get("/logs")
async def list_logs(
    limit: int = Query(20, ge=1, le=50),
    db: DbDep = None,
    user_id: int = Depends(get_current_user),
) -> dict:
    """最近发送记录（排查投递失败）。"""
    rows = (
        await db.execute(
            select(NotifyLog)
            .where(NotifyLog.user_id == user_id)
            .order_by(NotifyLog.created_at.desc(), NotifyLog.id.desc())
            .limit(limit)
        )
    ).scalars().all()
    return {
        "items": [
            {
                "id": row.id,
                "channel": row.channel,
                "type": row.type,
                "title": row.title,
                "status": row.status,
                "last_error": row.last_error,
                "created_at": row.created_at.isoformat() if row.created_at else None,
                "sent_at": row.sent_at.isoformat() if row.sent_at else None,
            }
            for row in rows
        ]
    }
