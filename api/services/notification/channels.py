"""外部推送渠道：消息渲染 + 发送实现（飞书/企微/Telegram/邮件/微信 iLink）。

所有发送均 best-effort：HTTP 非 2xx、网络异常一律转为 SendResult，绝不向上抛异常。
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import html as html_lib
import random
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable

import httpx

from api.core.config import get_settings

# 微信 iLink 协议常量（与 TS 分支 packages/notify/src/wechat.ts 对齐）
ILINK_DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com"
ILINK_CHANNEL_VERSION = "standalone-0.1.0"
_ERR_MAX = 300


@dataclass
class NotifyMessage:
    """统一消息结构（各渠道自行渲染）。"""

    type: str
    title: str
    lines: list[str] = field(default_factory=list)
    url: str | None = None
    ts: int = field(default_factory=lambda: int(time.time() * 1000))
    dedupe_key: str = ""
    # 渠道渲染覆盖：text / markdown / telegram / email（后台模板配置后由 fanout 填充）
    rendered: dict[str, str] | None = None


@dataclass
class SendResult:
    """发送结果：ok=False 时 error 为截断后的原因，skipped 表示配置缺失未发送。"""

    ok: bool
    skipped: bool = False
    error: str | None = None


@dataclass
class WechatAuth:
    """微信 iLink bot 凭据（用户自己扫码登录后加密保存在其推送渠道中）。"""

    token: str
    bot_id: str
    base_url: str = ""


# ── 纯函数渲染 ──
def render_text(msg: NotifyMessage) -> str:
    """纯文本（飞书 text / 微信）。"""
    if msg.rendered and msg.rendered.get("text"):
        return msg.rendered["text"]
    parts = [msg.title, *msg.lines]
    if msg.url:
        parts.append(f"详情：{msg.url}")
    return "\n".join(parts)


def render_markdown(msg: NotifyMessage) -> str:
    """Markdown（企业微信群机器人）。"""
    if msg.rendered and msg.rendered.get("markdown"):
        return msg.rendered["markdown"]
    parts = [f"**{msg.title}**", *(f"> {line}" for line in msg.lines)]
    if msg.url:
        parts.append(f"[查看详情]({msg.url})")
    return "\n".join(parts)


def escape_html(text: str) -> str:
    """HTML 转义（& < > "）。"""
    return (
        text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def render_telegram_html(msg: NotifyMessage) -> str:
    """Telegram 受限 HTML（仅 b/i/a/code/pre）。"""
    if msg.rendered and msg.rendered.get("telegram"):
        return msg.rendered["telegram"]
    parts = [f"<b>{escape_html(msg.title)}</b>", *(escape_html(line) for line in msg.lines)]
    if msg.url:
        parts.append(f'<a href="{escape_html(msg.url)}">查看详情</a>')
    return "\n".join(parts)


def render_email_html(msg: NotifyMessage) -> str:
    """邮件 HTML 正文。"""
    if msg.rendered and msg.rendered.get("email"):
        return msg.rendered["email"]
    lines = "".join(
        f'<p style="margin:4px 0;color:#333">{escape_html(line)}</p>' for line in msg.lines
    )
    link = (
        f'<p style="margin-top:16px"><a href="{escape_html(msg.url)}" style="color:#2563eb">查看详情</a></p>'
        if msg.url
        else ""
    )
    stamp = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(msg.ts / 1000))
    return (
        '<div style="font-family:-apple-system,Segoe UI,sans-serif;max-width:560px">'
        f'<h3 style="margin:0 0 12px;font-size:16px;color:#111">{escape_html(msg.title)}</h3>'
        f"{lines}{link}"
        f'<p style="margin-top:20px;font-size:12px;color:#999">{stamp}</p></div>'
    )


def sign_feishu(secret: str, timestamp: str) -> str:
    """飞书自定义机器人签名：以 `${timestamp}\\n${secret}` 为 key，对空串做 HmacSHA256。"""
    digest = hmac.new(f"{timestamp}\n{secret}".encode(), b"", hashlib.sha256).digest()
    return base64.b64encode(digest).decode()


# ── HTTP 基座（可被测试替换）──
def _timeout() -> float:
    try:
        return float(get_settings().notify_http_timeout_s or 10.0)
    except Exception:  # noqa: BLE001 配置异常时退回默认值
        return 10.0


def _client() -> httpx.AsyncClient:
    """创建 HTTP 客户端（测试通过 monkeypatch 本函数注入 MockTransport）。"""
    return httpx.AsyncClient(timeout=_timeout())


async def _post_json(
    url: str,
    body: dict[str, Any],
    judge: Callable[[dict[str, Any]], str | None] | None = None,
    headers: dict[str, str] | None = None,
) -> SendResult:
    """POST JSON：非 2xx / 业务码异常 / 网络错误统一转 SendResult，不抛异常。"""
    try:
        async with _client() as client:
            resp = await client.post(url, json=body, headers=headers)
        text = resp.text or ""
        if resp.status_code < 200 or resp.status_code >= 300:
            return SendResult(False, error=f"HTTP {resp.status_code} {text[:200]}"[:_ERR_MAX])
        parsed: dict[str, Any] | None = None
        try:
            candidate = resp.json()
            if isinstance(candidate, dict):
                parsed = candidate
        except Exception:  # noqa: BLE001 非 JSON 视为成功
            parsed = None
        problem = judge(parsed) if (judge and parsed is not None) else None
        if problem:
            return SendResult(False, error=problem[:_ERR_MAX])
        return SendResult(True)
    except Exception as exc:  # noqa: BLE001 绝不抛异常
        return SendResult(False, error=str(exc)[:_ERR_MAX])


# ── 长消息切分（对齐 Hermes：Telegram 4096 UTF-16 / 企微 4000 字节）──
def _utf16_len(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


def _cut_by(text: str, limit: int, size) -> tuple[str, str]:
    """按字符累积切分，保证 head 的 size 不超过 limit。"""
    used = 0
    for idx, char in enumerate(text):
        used += size(char)
        if used > limit:
            return text[:idx], text[idx:]
    return text, ""


def _split_text(text: str, limit: int, size, sep: str = "\n") -> list[str]:
    """按行累积分段；单行超长时硬切，尽量不产生空段。"""
    if size(text) <= limit:
        return [text] if text else []
    chunks: list[str] = []
    cur = ""
    for line in text.split(sep):
        while size(line) > limit:
            head, line = _cut_by(line, limit, size)
            if cur:
                chunks.append(cur)
                cur = ""
            if head:
                chunks.append(head)
        candidate = line if not cur else f"{cur}{sep}{line}"
        if size(candidate) > limit and cur:
            chunks.append(cur)
            cur = line
        else:
            cur = candidate
    if cur:
        chunks.append(cur)
    return chunks or [text[:limit]]


def _split_utf16(text: str, limit: int = 4000) -> list[str]:
    return _split_text(text, limit, lambda s: _utf16_len(s))


def _split_utf8(text: str, limit: int = 4000) -> list[str]:
    return _split_text(text, limit, lambda s: len(s.encode("utf-8")))


def _strip_html(text: str) -> str:
    """HTML 转纯文本（Telegram 解析失败时的降级内容）。"""
    return html_lib.unescape(re.sub(r"<[^>]+>", "", text))


# ── 飞书 ──
async def send_feishu(endpoint: str, secret: str | None, msg: NotifyMessage) -> SendResult:
    """飞书群机器人 text 消息（可选签名校验）。"""
    if not endpoint:
        return SendResult(True, skipped=True)
    text = (msg.rendered or {}).get("feishu") or render_text(msg)
    body: dict[str, Any] = {"msg_type": "text", "content": {"text": text}}
    if secret:
        timestamp = str(int(time.time()))
        body["timestamp"] = timestamp
        body["sign"] = sign_feishu(secret, timestamp)

    def judge(parsed: dict[str, Any]) -> str | None:
        code = parsed.get("code")
        if code is None or code == 0:
            return None
        return f"飞书 code={code} msg={parsed.get('msg', '')}"

    return await _post_json(endpoint, body, judge)


# ── 企业微信 ──
async def send_wecom(endpoint: str, msg: NotifyMessage) -> SendResult:
    """企业微信群机器人 markdown 消息（按 4096 字节上限切分，逐段发送）。"""
    if not endpoint:
        return SendResult(True, skipped=True)

    def judge(parsed: dict[str, Any]) -> str | None:
        errcode = parsed.get("errcode")
        if errcode is None or errcode == 0:
            return None
        return f"企微 errcode={errcode} errmsg={parsed.get('errmsg', '')}"

    content = (msg.rendered or {}).get("wecom") or render_markdown(msg)
    chunks = _split_utf8(content, 4000)
    for idx, chunk in enumerate(chunks):
        result = await _post_json(
            endpoint, {"msgtype": "markdown", "markdown": {"content": chunk}}, judge
        )
        if not result.ok:
            return result
        if idx < len(chunks) - 1:
            await asyncio.sleep(0.3)  # 避免触发群机器人 20 条/分钟限制
    return SendResult(True)


# ── Telegram ──
async def _telegram_send_once(url: str, body: dict[str, Any]) -> SendResult:
    """Telegram sendMessage 单次请求：429 交给上层按 retry_after 重试。"""
    try:
        async with _client() as client:
            resp = await client.post(url, json=body)
    except Exception as exc:  # noqa: BLE001
        return SendResult(False, error=str(exc)[:_ERR_MAX])
    raw = resp.text or ""
    try:
        parsed = resp.json()
    except ValueError:
        parsed = {}
    if resp.status_code == 429:
        wait = float(((parsed.get("parameters") or {}).get("retry_after")) or 1.0)
        return SendResult(False, error=f"telegram flood_control:{wait}")
    if resp.status_code < 200 or resp.status_code >= 300:
        return SendResult(False, error=f"telegram HTTP {resp.status_code} {raw[:200]}"[:_ERR_MAX])
    if parsed.get("ok") is True:
        return SendResult(True)
    return SendResult(False, error=f"telegram {parsed.get('description', 'failed')}"[:_ERR_MAX])


async def send_telegram(bot_token: str, chat_id: str, msg: NotifyMessage) -> SendResult:
    """Telegram sendMessage（HTML 模式，4096 UTF-16 分片 + 解析失败降级为纯文本）。"""
    if not bot_token or not chat_id:
        return SendResult(True, skipped=True)
    url = f"https://api.telegram.org/bot{bot_token}/sendMessage"
    chunks = _split_utf16(render_telegram_html(msg), 4000)
    for idx, chunk in enumerate(chunks):
        body = {
            "chat_id": chat_id,
            "text": chunk,
            "parse_mode": "HTML",
            "disable_web_page_preview": True,
        }
        result = await _telegram_send_once(url, body)
        # ★ flood control：按 Telegram 返回的 retry_after 等待后重试一次（过长则直接失败）
        match = re.match(r"telegram flood_control:([\d.]+)", result.error or "")
        if match:
            wait = min(float(match.group(1)), 10.0)
            await asyncio.sleep(wait)
            result = await _telegram_send_once(url, body)
        # ★ HTML 实体解析失败：去掉标签以纯文本重发，避免整条丢失
        if not result.ok and "parse" in (result.error or "").lower():
            plain = _strip_html(chunk)
            result = await _telegram_send_once(
                url, {"chat_id": chat_id, "text": plain, "disable_web_page_preview": True}
            )
        if not result.ok:
            return result
        if idx < len(chunks) - 1:
            await asyncio.sleep(0.3)
    return SendResult(True)


# ── QQ 机器人（官方开放平台，对齐 Hermes qqbot 适配器）──
_QQ_TOKEN_CACHE: dict[str, tuple[str, float]] = {}


async def _qqbot_access_token(app_id: str, client_secret: str) -> str:
    """获取并缓存 QQ 机器人 access_token（默认 2 小时，提前 60s 过期）。"""
    now = time.time()
    cached = _QQ_TOKEN_CACHE.get(app_id)
    if cached and cached[1] > now + 30:
        return cached[0]
    async with _client() as client:
        resp = await client.post(
            "https://bots.qq.com/app/getAppAccessToken",
            json={"appId": app_id, "clientSecret": client_secret},
        )
    if resp.status_code != 200:
        raise RuntimeError(f"HTTP {resp.status_code} {(resp.text or '')[:120]}")
    try:
        data = resp.json()
    except ValueError as exc:
        raise RuntimeError("返回非 JSON") from exc
    token = str((data or {}).get("access_token") or "").strip()
    if not token:
        raise RuntimeError(str((data or {}).get("message") or "响应中没有 access_token"))
    try:
        ttl = int((data or {}).get("expires_in") or 7200)
    except (TypeError, ValueError):
        ttl = 7200
    _QQ_TOKEN_CACHE[app_id] = (token, now + max(ttl - 60, 60))
    return token


def _qqbot_credentials(secret: str | None) -> tuple[str, str]:
    """解析 QQ 凭据：支持 ``AppID:AppSecret`` 或 JSON {appId, clientSecret}。"""
    raw = (secret or "").strip()
    if not raw:
        return "", ""
    if raw.startswith("{"):
        try:
            data = json.loads(raw)
        except ValueError:
            return "", ""
        return (
            str(data.get("appId") or data.get("app_id") or "").strip(),
            str(data.get("clientSecret") or data.get("client_secret") or "").strip(),
        )
    if ":" in raw:
        app_id, client_secret = raw.split(":", 1)
        return app_id.strip(), client_secret.strip()
    return "", ""


async def send_qqbot(endpoint: str, secret: str | None, msg: NotifyMessage) -> SendResult:
    """QQ 官方机器人主动消息：依次尝试频道 / 单聊 / 群聊接口，首个 2xx 即成功。"""
    if not endpoint or not secret:
        return SendResult(True, skipped=True)
    app_id, client_secret = _qqbot_credentials(secret)
    if not app_id or not client_secret:
        return SendResult(False, error="QQ 机器人凭据格式应为 AppID:AppSecret")
    try:
        token = await _qqbot_access_token(app_id, client_secret)
    except Exception as exc:  # noqa: BLE001
        return SendResult(False, error=f"QQ 机器人获取 access_token 失败：{exc}"[:_ERR_MAX])

    content = (msg.rendered or {}).get("qqbot") or render_text(msg)
    payload = {"content": content[:4000], "msg_type": 0}
    headers = {"Authorization": f"QQBot {token}", "Content-Type": "application/json"}
    errors: list[str] = []
    async with _client() as client:
        for kind, url in (
            ("频道", f"https://api.sgroup.qq.com/channels/{endpoint}/messages"),
            ("单聊", f"https://api.sgroup.qq.com/v2/users/{endpoint}/messages"),
            ("群聊", f"https://api.sgroup.qq.com/v2/groups/{endpoint}/messages"),
        ):
            try:
                resp = await client.post(url, json=payload, headers=headers)
            except Exception:  # noqa: BLE001 换下一个接口继续尝试
                errors.append(f"{kind}=网络异常")
                continue
            if resp.status_code in (200, 201):
                return SendResult(True)
            detail = ""
            try:
                parsed = resp.json()
                detail = str(parsed.get("message") or parsed.get("code") or "")
            except ValueError:
                detail = (resp.text or "")[:120]
            errors.append(f"{kind}={resp.status_code} {detail}".strip())
    return SendResult(False, error=f"QQ 机器人发送失败：{'；'.join(errors)}"[:_ERR_MAX])


# ── 邮件（复用现有 mailer）──
async def send_email(to: str, msg: NotifyMessage) -> SendResult:
    """通过现有 Mailer 发送 HTML 邮件（SMTP 配置走后台「系统设置」）。"""
    if not to:
        return SendResult(True, skipped=True)
    try:
        from api.services.mailer.service import Mailer

        await Mailer()._dispatch(to, msg.title, render_email_html(msg), render_text(msg))
        return SendResult(True)
    except Exception as exc:  # noqa: BLE001
        return SendResult(False, error=str(exc)[:_ERR_MAX])


# ── 微信 iLink ──
def _ilink_url(auth: WechatAuth, endpoint: str) -> str:
    base = (auth.base_url or ILINK_DEFAULT_BASE_URL).strip()
    if not base.endswith("/"):
        base += "/"
    return f"{base}{endpoint.lstrip('/')}"


def _ilink_headers(token: str) -> dict[str, str]:
    """iLink 鉴权头：Bearer token + 随机 X-WECHAT-UIN（4 字节大端，base64）。"""
    uin = random.randint(0, 0xFFFFFFFF)
    return {
        "Content-Type": "application/json",
        "AuthorizationType": "ilink_bot_token",
        "X-WECHAT-UIN": base64.b64encode(str(uin).encode()).decode(),
        "Authorization": f"Bearer {token.strip()}",
    }


_STALE_SESSION_MSG = {"prepare failed", "unknown error"}


async def send_wechat_text(
    auth: WechatAuth | None,
    peer: str,
    text: str,
    context_token: str | None = None,
) -> SendResult:
    """微信 iLink 主动推送文本消息（与 Hermes weixin 适配器对齐）。

    - 每条消息带唯一 ``client_id``（iLink 依赖它做幂等/投递关联）
    - 会话过期（-14）或 prepare failed 时去掉 context_token 重发一次：
      iLink 接受无 token 的降级推送，保证定时通知仍然可达
    - ret=0 但没有 message_id 视为未受理（微信下行限频/额度）
    """
    if auth is None or not auth.token or not auth.bot_id or not peer:
        return SendResult(True, skipped=True)

    async def _post(token: str | None) -> tuple[SendResult, dict[str, Any]]:
        message: dict[str, Any] = {
            "from_user_id": auth.bot_id,
            "to_user_id": peer,
            "client_id": f"signal-weixin-{uuid.uuid4().hex}",
            "message_type": 2,   # MSG_TYPE_BOT
            "message_state": 2,  # MSG_STATE_FINISH
            "item_list": [{"type": 1, "text_item": {"text": text}}],
        }
        if token:
            message["context_token"] = token
        try:
            async with _client() as client:
                resp = await client.post(
                    _ilink_url(auth, "ilink/bot/sendmessage"),
                    json={"msg": message},
                    headers=_ilink_headers(auth.token),
                )
        except Exception as exc:  # noqa: BLE001 网络异常统一转失败结果
            return SendResult(False, error=f"微信发送失败：{exc}"[:_ERR_MAX]), {}
        raw = resp.text or ""
        if resp.status_code < 200 or resp.status_code >= 300:
            return SendResult(False, error=f"HTTP {resp.status_code} {raw[:200]}"[:_ERR_MAX]), {}
        try:
            parsed = resp.json()
        except ValueError:
            parsed = {}
        return SendResult(True), (parsed if isinstance(parsed, dict) else {})

    token = context_token
    retried_without_token = False
    rate_retried = False
    for _ in range(4):
        result, parsed = await _post(token)
        if not result.ok:
            return result
        ret = parsed.get("ret")
        errcode = parsed.get("errcode")
        errmsg = str(parsed.get("errmsg") or parsed.get("msg") or "")
        ok = ret in (None, 0) and errcode in (None, 0)
        if ok:
            if parsed.get("message_id"):
                return SendResult(True)
            return SendResult(
                False,
                error="微信未受理投递（ret=0 且无 message_id）：短时间内发送过多或触发下行限制，请稍后再试",
            )
        stale = (ret == -2 or errcode == -2) and errmsg.lower() in _STALE_SESSION_MSG
        expired = ret == -14 or errcode == -14 or stale
        if expired and token and not retried_without_token:
            # ★ 会话失效：清掉 token 再发一次（降级推送）
            retried_without_token = True
            token = None
            continue
        if stale:
            return SendResult(False, error="微信会话未就绪：请先在微信里给机器人发一条消息再试")
        if (ret == -2 or errcode == -2) and not rate_retried:
            rate_retried = True
            await asyncio.sleep(3)
            continue
        if ret == -2 or errcode == -2:
            return SendResult(False, error="微信发送频率受限（ret=-2），请稍后再试")
        return SendResult(False, error=f"iLink ret={ret} errcode={errcode} {errmsg}".strip()[:_ERR_MAX])
    return SendResult(False, error="微信发送失败：多次重试仍未成功")
