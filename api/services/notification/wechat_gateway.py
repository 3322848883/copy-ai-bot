"""个人微信 iLink 协议：扫码登录（每个用户登录自己的微信机器人）。

协议来源：TS 分支 `packages/notify/src/wechat.ts`，端点与载荷逐字段对齐：

    GET  ilink/bot/get_bot_qrcode?bot_type=3      取二维码（无鉴权头）
    GET  ilink/bot/get_qrcode_status?qrcode=...   轮询扫码状态（仅 iLink-App-ClientVersion: 1）

设计（与开源项目 hermes 一致）：不是平台共用一个机器人，而是每个用户在自己
「通知设置」页扫码登录自己的微信，扫码确认后得到该用户的 bot 凭据
{token, botId, baseUrl} 与扫码人 ilink_user_id（推送目标 peer），由 API 层
加密保存到该用户自己的推送渠道，后续用他自己的 bot 给他本人推送。
因此这里不再写全局凭据文件，也不需要常驻网关收私信。
"""
from __future__ import annotations

import json
import logging
import re
from typing import Any
from urllib.parse import quote

import httpx

from api.services.notification.channels import (
    ILINK_CHANNEL_VERSION,
    ILINK_DEFAULT_BASE_URL,
    WechatAuth,
    _ilink_headers,
    _ilink_url,
)

logger = logging.getLogger("signal-saas.notify.wechat")

# ── 协议常量（与 TS wechat.ts 一致）──
_BOT_TYPE = "3"
_API_TIMEOUT_S = 15.0
_LONG_POLL_TIMEOUT_S = 35.0
_QR_STATUS_CLIENT_VERSION = "1"

QR_STATUS_WAIT = "wait"
QR_STATUS_SCANED = "scaned"
QR_STATUS_CONFIRMED = "confirmed"
QR_STATUS_EXPIRED = "expired"


class IlinkError(RuntimeError):
    """iLink 接口异常（HTTP 非 2xx / 非 JSON / 业务失败）。"""


class IlinkTimeout(IlinkError):
    """请求超时（轮询扫码状态超时属正常现象，调用方按 wait 处理）。"""


def _auth_for_base(base_url: str = "") -> WechatAuth:
    """构造仅承载 baseUrl 的占位凭据，供 `_ilink_url` 复用路径拼接。"""
    return WechatAuth(token="", bot_id="", base_url=base_url)


async def _get_json(
    endpoint: str,
    *,
    base_url: str = "",
    headers: dict[str, str] | None = None,
    timeout: float = _API_TIMEOUT_S,
) -> dict[str, Any]:
    """GET JSON；网络/解析异常统一抛 IlinkError（含端点名便于排查）。"""
    url = _ilink_url(_auth_for_base(base_url), endpoint)
    try:
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
            resp = await client.get(url, headers=headers)
    except httpx.TimeoutException as exc:
        raise IlinkTimeout(f"iLink {endpoint} 超时: {exc}") from exc
    except httpx.HTTPError as exc:
        raise IlinkError(f"iLink {endpoint} 网络异常: {exc}") from exc
    text = resp.text or ""
    if resp.status_code < 200 or resp.status_code >= 300:
        raise IlinkError(f"iLink {endpoint} HTTP {resp.status_code}: {text[:200]}")
    try:
        parsed = json.loads(text) if text else {}
    except ValueError as exc:
        raise IlinkError(f"iLink {endpoint} 返回非 JSON: {text[:200]}") from exc
    return parsed if isinstance(parsed, dict) else {}


def _qr_url_or_none(content: str) -> str | None:
    """二维码内容若本身是图片 URL，直接返回；base64 则拼 data URL，便于前端展示。"""
    if content.startswith(("http://", "https://")):
        return content
    compact = content.strip()
    if compact.startswith("data:image/"):
        return compact
    if compact and re.fullmatch(r"[A-Za-z0-9+/=\s]+", compact) and len(compact) > 128:
        return f"data:image/png;base64,{compact}"
    return None


async def _post_json(
    endpoint: str,
    body: dict[str, Any],
    *,
    auth: WechatAuth | None = None,
    base_url: str = "",
    timeout: float = _API_TIMEOUT_S,
) -> dict[str, Any]:
    """POST JSON（带 bot 鉴权）；超时抛 IlinkTimeout，其余异常抛 IlinkError。"""
    url = _ilink_url(auth or _auth_for_base(base_url), endpoint)
    headers = _ilink_headers(auth.token) if auth else None
    try:
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
            resp = await client.post(url, json=body, headers=headers)
    except httpx.TimeoutException as exc:
        raise IlinkTimeout(f"iLink {endpoint} 超时: {exc}") from exc
    except httpx.HTTPError as exc:
        raise IlinkError(f"iLink {endpoint} 网络异常: {exc}") from exc
    text = resp.text or ""
    if resp.status_code < 200 or resp.status_code >= 300:
        raise IlinkError(f"iLink {endpoint} HTTP {resp.status_code}: {text[:200]}")
    try:
        parsed = json.loads(text) if text else {}
    except ValueError as exc:
        raise IlinkError(f"iLink {endpoint} 返回非 JSON: {text[:200]}") from exc
    return parsed if isinstance(parsed, dict) else {}


async def poll_updates(auth: WechatAuth, buf: str = "", timeout: float = _LONG_POLL_TIMEOUT_S) -> dict[str, Any]:
    """长轮询入站消息；超时视为本轮无消息（返回空 msgs）。"""
    body = {"get_updates_buf": buf, "base_info": {"channel_version": ILINK_CHANNEL_VERSION}}
    try:
        return await _post_json("ilink/bot/getupdates", body, auth=auth, timeout=timeout)
    except IlinkTimeout:
        return {"ret": 0, "msgs": [], "get_updates_buf": buf}


def pick_context(msgs: Any, peer: str) -> tuple[str, str] | None:
    """从入站消息中取 (发送者 user_id, context_token)：优先匹配 peer，否则取最新私信。

    iLink 要求每条出站消息回传该对话方最近一次入站消息的 context_token；
    没有这个 token 时主动推送不会真正展示给用户。
    """
    if not isinstance(msgs, list):
        return None
    matched: tuple[str, str] | None = None
    fallback: tuple[str, str] | None = None
    for msg in msgs:
        if not isinstance(msg, dict):
            continue
        sender = str(msg.get("from_user_id") or msg.get("from_user") or "").strip()
        token = str(msg.get("context_token") or "").strip()
        if not sender or not token or sender.endswith("@chatroom"):
            continue  # 群会话不作为通知目标
        if sender == peer:
            matched = (sender, token)
        else:
            fallback = (sender, token)
    return matched or fallback


async def start_login(base_url: str = "") -> dict[str, Any]:
    """扫码登录第一步：取二维码。

    返回：{"qrcode": <轮询参数>, "qrcode_img_content": <原始内容>,
           "qrcode_url": <可直接展示的 URL 或 data URL>, "bot_type": "3"}
    """
    parsed = await _get_json(f"ilink/bot/get_bot_qrcode?bot_type={_BOT_TYPE}", base_url=base_url)
    qrcode = str(parsed.get("qrcode") or "")
    content = str(parsed.get("qrcode_img_content") or "")
    if not qrcode:
        raise IlinkError("未取到二维码：请检查网络能否访问 ilinkai.weixin.qq.com")
    return {
        "qrcode": qrcode,
        "qrcode_img_content": content,
        "qrcode_url": _qr_url_or_none(content),
        "bot_type": _BOT_TYPE,
    }


async def poll_login(qrcode: str, base_url: str = "") -> dict[str, Any]:
    """轮询扫码状态；客户端超时按 wait 处理（与 TS 版一致）。

    状态机：wait → scaned → confirmed / expired。
    confirmed 时返回 parsed（含 bot_token / ilink_bot_id / baseurl / ilink_user_id）
    与规整后的 auth={token, botId, baseUrl}，由调用方保存到对应用户自己的渠道。
    """
    endpoint = f"ilink/bot/get_qrcode_status?qrcode={quote(qrcode, safe='')}"
    try:
        parsed = await _get_json(
            endpoint,
            base_url=base_url,
            headers={"iLink-App-ClientVersion": _QR_STATUS_CLIENT_VERSION},
            timeout=_LONG_POLL_TIMEOUT_S,
        )
    except IlinkTimeout:
        return {"status": QR_STATUS_WAIT}

    status = str(parsed.get("status") or "")
    if status != QR_STATUS_CONFIRMED:
        return parsed

    token = str(parsed.get("bot_token") or "").strip()
    bot_id = str(parsed.get("ilink_bot_id") or "").strip()
    if not token or not bot_id:
        raise IlinkError("扫码确认成功但未返回 bot_token/ilink_bot_id")

    auth = {
        "token": token,
        "botId": bot_id,
        "baseUrl": str(parsed.get("baseurl") or ILINK_DEFAULT_BASE_URL),
    }
    logger.info(
        "微信扫码登录成功 bot=%s user=%s", bot_id, parsed.get("ilink_user_id") or "-"
    )
    return {**parsed, "status": status, "auth": auth}
