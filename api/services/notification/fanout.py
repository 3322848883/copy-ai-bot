"""外部推送扇出：信号通知 + 运营告警 + 投递日志。

所有投递 best-effort：异常只落 notify_logs / 日志，绝不影响下单主链路。
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from api.core.config import get_settings
from api.models.notify import NotifyLog, UserNotifyChannel
from api.services.notification.channels import (
    NotifyMessage,
    SendResult,
    WechatAuth,
    escape_html,
    render_text,
    send_email,
    send_feishu,
    send_qqbot,
    send_telegram,
    send_wechat_text,
    send_wecom,
)
from api.services.notification import templates as tpl_svc
from api.services.notification.service import NotificationService
from api.services.settings import service as settings_svc

logger = logging.getLogger("signal-saas.notify")

_ACTION_CN = {"open": "开仓", "add": "加仓", "reduce": "减仓", "close": "平仓"}
_CHANNELS = {"FEISHU", "WECOM", "TELEGRAM", "EMAIL", "QQBOT", "WECHAT_ILINK"}

# 信号模板变量：{action} {symbol} {side} {leader} {qty} {percent} {leverage} {time} {status} {title}
_PLACEHOLDER_RE = re.compile(r"\{([a-z_]+)\}")


def _render_template(template: str, variables: dict[str, str], escape=None) -> str:
    """占位符替换（只替换已知变量，CSS 花括号等原样保留；未知变量不处理便于发现拼写错误）。"""

    def repl(match: re.Match[str]) -> str:
        key = match.group(1)
        if key not in variables:
            return match.group(0)
        value = variables[key]
        return escape(value) if escape else value

    return _PLACEHOLDER_RE.sub(repl, template)


def load_signal_templates() -> dict[str, str]:
    """信号模板（默认 ← 旧版 notify_signal_template_json ← 新通知模板中心）。"""
    return tpl_svc.event_templates("SIGNAL")


def _channel_overrides(
    templates: dict[str, str], variables: dict[str, str]
) -> dict[str, str]:
    """按渠道渲染模板；telegram/email 对变量做 HTML 转义，模板字面量保持原样。"""
    out: dict[str, str] = {}
    for key in ("text", "markdown", "feishu", "wecom", "qqbot", "wechat"):
        if templates.get(key):
            out[key] = _render_template(templates[key], variables)
    for key in ("telegram", "email"):
        if templates.get(key):
            out[key] = _render_template(templates[key], variables, escape_html)
    return out


# ── secret 加解密（复用 AES-256-GCM 保险库，AAD 绑定用户与渠道）──
def _notify_aad(user_id: int, channel: str) -> str:
    return f"notify:{user_id}:{channel}"


def encrypt_secret(user_id: int, channel: str, plaintext: str) -> str:
    """加密渠道密钥，返回单列密文（ciphertext.nonce.tag.aad）。"""
    from api.core.security import ApiKeyVault

    ciphertext, nonce, tag, aad = ApiKeyVault().encrypt(plaintext, _notify_aad(user_id, channel))
    return f"{ciphertext}.{nonce}.{tag}.{aad}"


def decrypt_secret(user_id: int, channel: str, secret_enc: str | None) -> str | None:
    """解密渠道密钥；密文损坏 / AAD 不匹配时返回 None（不抛异常）。"""
    if not secret_enc:
        return None
    try:
        from api.core.security import ApiKeyVault

        ciphertext, nonce, tag, aad = secret_enc.split(".", 3)
        return ApiKeyVault().decrypt(ciphertext, nonce, tag, aad)
    except Exception:  # noqa: BLE001 密文损坏时按未配置处理
        logger.warning("notify secret 解密失败: user=%s channel=%s", user_id, channel)
        return None


def _wechat_secret_data(secret: str | None) -> dict | None:
    """解析微信渠道密钥 JSON（token/botId/baseUrl/contextToken）。"""
    if not secret:
        return None
    try:
        data = json.loads(secret)
    except (TypeError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def wechat_auth_from_secret(secret: str | None) -> WechatAuth | None:
    """从渠道密钥解析用户自己的 bot 凭据（JSON：token/botId/baseUrl）。"""
    data = _wechat_secret_data(secret)
    if data is None:
        return None
    token = str(data.get("token") or "").strip()
    bot_id = str(data.get("botId") or data.get("bot_id") or "").strip()
    if not token or not bot_id:
        return None
    base_url = str(data.get("baseUrl") or data.get("base_url") or "")
    return WechatAuth(token=token, bot_id=bot_id, base_url=base_url)


def wechat_context_from_secret(secret: str | None) -> str | None:
    """取该对话方最近一次入站消息的 context_token（主动推送必需）。"""
    data = _wechat_secret_data(secret)
    token = str((data or {}).get("contextToken") or "").strip()
    return token or None


# ── 统一发送入口 ──
async def send_to_target(channel: str, endpoint: str, secret: str | None, msg: NotifyMessage) -> SendResult:
    """按渠道分发到具体发送实现（未知渠道返回失败结果）。"""
    if channel == "FEISHU":
        return await send_feishu(endpoint, secret, msg)
    if channel == "WECOM":
        return await send_wecom(endpoint, msg)
    if channel == "TELEGRAM":
        return await send_telegram(secret or "", endpoint, msg)
    if channel == "EMAIL":
        return await send_email(endpoint, msg)
    if channel == "QQBOT":
        return await send_qqbot(endpoint, secret, msg)
    if channel == "WECHAT_ILINK":
        # ★ 每个用户用自己的 bot 凭据推送到自己的微信（endpoint = 扫码人 ilink_user_id）
        auth = wechat_auth_from_secret(secret)
        if auth is None:
            return SendResult(True, skipped=True, error="微信未绑定或凭据已失效，请重新扫码")
        context_token = wechat_context_from_secret(secret)
        if not context_token:
            # iLink 主动推送必须带对端最近一条入站消息的 context_token
            return SendResult(False, error="微信尚未激活：请先在微信里给机器人发一条消息，再点「完成验证」")
        text = (msg.rendered or {}).get("wechat") or render_text(msg)
        return await send_wechat_text(auth, endpoint, text, context_token)
    return SendResult(False, error=f"未知渠道: {channel}")


class NotifyFanoutService:
    """外部推送服务：信号扇出到用户渠道，运营告警扇出到运营渠道。"""

    def __init__(self, db: AsyncSession) -> None:
        self.db = db

    # ── 信号通知 ──
    async def notify_signal(
        self,
        signal,
        user_ids: list[int],
        leader_name: str,
        user_status: dict[int, tuple[bool, str | None]] | None = None,
    ) -> None:
        """站内消息 + WS 落库后，逐渠道推送外部通知（best-effort）。

        user_status：user_id → (是否成交, 失败原因)，用于在通知里附执行结果。
        """
        try:
            ids = sorted({int(uid) for uid in user_ids if uid})
            if not ids:
                return
            external_enabled = bool(get_settings().notify_signal_enabled)
            action = _ACTION_CN.get(signal.action, signal.action)
            side_cn = "多" if signal.side == "long" else "空"
            templates = load_signal_templates()
            qty = float(getattr(signal, "qty", 0) or 0)
            percent_value = getattr(signal, "percent", None)
            variables = {
                "action": action,
                "symbol": str(signal.symbol),
                "side": side_cn,
                "leader": leader_name,
                "qty": f"{qty:g}" if qty > 0 else "",
                "percent": f"{float(percent_value) * 100:.2f}%" if percent_value is not None else "",
                "leverage": str(signal.leverage),
                "time": self._fmt_time(signal.opened_at or signal.received_at),
            }
            title = (
                _render_template(templates["title"], variables)
                if templates.get("title")
                else f"{action} {signal.symbol} {side_cn}"
            )
            variables["title"] = title
            base_lines = [
                f"带单员：{leader_name}",
                f"币种：{signal.symbol}",
                f"方向：{side_cn}",
            ]
            if qty > 0:
                base_lines.append(f"数量：{qty:g}")
            elif percent_value is not None:
                base_lines.append(f"仓位占比：{float(percent_value) * 100:.2f}%")
            base_lines.extend(
                [
                    f"杠杆：{signal.leverage}x",
                    f"成交时间：{variables['time']}",
                ]
            )
            dedupe_key = getattr(signal, "dedupe_key", None) or f"signal:{signal.id}"
            for user_id in ids:
                try:
                    lines = list(base_lines)
                    status = (user_status or {}).get(user_id)
                    status_text = ""
                    if status is not None:
                        ok, err = status
                        status_text = "执行：" + ("成功" if ok else f"失败（{(err or '未知原因')[:80]}）")
                        lines.append(status_text)
                    rendered = _channel_overrides(templates, {**variables, "status": status_text})
                    msg = NotifyMessage(
                        type="SIGNAL",
                        title=title,
                        lines=lines,
                        dedupe_key=dedupe_key,
                        rendered=rendered or None,
                    )
                    await self._push_inbox(user_id, title, lines)
                    if not external_enabled:
                        continue
                    rows = (
                        await self.db.execute(
                            select(UserNotifyChannel).where(
                                UserNotifyChannel.user_id == user_id,
                                UserNotifyChannel.enabled.is_(True),
                            )
                        )
                    ).scalars().all()
                    # ★ 订阅权益：套餐降级后旧渠道不再推送（站点内消息不受影响）
                    from api.services.billing.entitlements import user_entitlement

                    ent = await user_entitlement(self.db, user_id)
                    rows = [row for row in rows if ent.allows_channel(row.channel)]
                except Exception:  # noqa: BLE001 单个用户失败不影响其他用户
                    logger.exception("用户 %s 外部渠道读取失败（已忽略）", user_id)
                    await self._safe_rollback()
                    continue
                for row in rows:
                    await self._deliver(
                        channel=row.channel,
                        endpoint=row.endpoint,
                        secret=decrypt_secret(user_id, row.channel, row.secret_enc),
                        msg=msg,
                        user_id=user_id,
                    )
        except Exception:  # noqa: BLE001 推送失败不影响主链路
            logger.exception("外部信号推送失败（已忽略）")

    async def notify_event(
        self,
        user_id: int,
        event: str,
        variables: dict[str, str],
        *,
        external: bool = True,
        dedupe_key: str | None = None,
        skip_channels: tuple[str, ...] = (),
    ) -> None:
        """按通知类型模板推送：站内消息 + 外部渠道（best-effort，不影响主链路）。"""
        try:
            key = event.upper()
            templates = tpl_svc.event_templates(key)
            if not templates:
                logger.warning("未知通知类型: %s（已忽略）", event)
                return
            variables = {**variables, "title": ""}
            title = (
                _render_template(templates["title"], variables)
                if templates.get("title")
                else tpl_svc.NOTIFICATION_TYPES[key]["label"]
            )
            variables["title"] = title
            text = (
                _render_template(templates["text"], variables)
                if templates.get("text")
                else title
            )
            lines = [line for line in text.split("\n") if line.strip()] or [title]
            rendered = _channel_overrides(templates, variables)
            await self._push_inbox(user_id, title, lines, notify_type=key.lower())
            if not external or not bool(get_settings().notify_signal_enabled):
                return
            rows = (
                await self.db.execute(
                    select(UserNotifyChannel).where(
                        UserNotifyChannel.user_id == user_id,
                        UserNotifyChannel.enabled.is_(True),
                    )
                )
            ).scalars().all()
            from api.services.billing.entitlements import user_entitlement

            ent = await user_entitlement(self.db, user_id)
            rows = [
                row
                for row in rows
                if ent.allows_channel(row.channel) and row.channel not in skip_channels
            ]
            msg = NotifyMessage(
                type=key,
                title=title,
                lines=lines,
                dedupe_key=dedupe_key or f"{key.lower()}:{user_id}",
                rendered=rendered or None,
            )
            for row in rows:
                await self._deliver(
                    channel=row.channel,
                    endpoint=row.endpoint,
                    secret=decrypt_secret(user_id, row.channel, row.secret_enc),
                    msg=msg,
                    user_id=user_id,
                )
        except Exception:  # noqa: BLE001 通知失败不影响业务
            logger.exception("通知事件推送失败: user=%s event=%s（已忽略）", user_id, event)
            await self._safe_rollback()

    async def _push_inbox(
        self, user_id: int, title: str, lines: list[str], notify_type: str = "signal"
    ) -> None:
        """站内消息 + WS（失败仅记录，不中断外部推送）。"""
        try:
            await NotificationService(self.db).push(user_id, notify_type, title, "\n".join(lines))
        except Exception:  # noqa: BLE001
            logger.exception("站内信号消息写入失败: user=%s", user_id)
            try:
                await self.db.rollback()
            except Exception:  # noqa: BLE001
                pass

    # ── 运营告警 ──
    async def notify_operator(
        self,
        type: str,
        level: str,
        message: str,
        target: str | None = None,
    ) -> None:
        """运营告警：渠道配置读取 sys:setting:notify_operator_json。"""
        try:
            targets = self._operator_targets()
            if not targets:
                return
            title = f"[{level}] {type}"
            lines = [message]
            if target:
                lines.append(f"对象：{target}")
            # ★ 去重加小时桶：同一告警内容允许每小时复发提醒，避免首次之后永久静默
            bucket = datetime.now(timezone.utc).strftime("%Y%m%d%H")
            msg = NotifyMessage(
                type="ALERT",
                title=title,
                lines=lines,
                dedupe_key=f"alert:{type}:{target or ''}:{bucket}:{message[:40]}",
            )
            for channel, endpoint, secret in targets:
                await self._deliver(
                    channel=channel, endpoint=endpoint, secret=secret, msg=msg, user_id=None,
                )
        except Exception:  # noqa: BLE001
            logger.exception("运营告警推送失败（已忽略）")

    @staticmethod
    def _operator_targets() -> list[tuple[str, str, str | None]]:
        """解析运营渠道配置，返回 (channel, endpoint, secret) 列表。"""
        raw = settings_svc.get_rule("notify_operator_json") or "{}"
        try:
            data = json.loads(raw) if isinstance(raw, str) else raw
        except (TypeError, ValueError):
            logger.warning("notify_operator_json 不是合法 JSON，已忽略")
            return []
        if not isinstance(data, dict):
            return []
        targets: list[tuple[str, str, str | None]] = []
        feishu = data.get("feishu") if isinstance(data.get("feishu"), dict) else {}
        if feishu.get("webhook"):
            targets.append(("FEISHU", str(feishu["webhook"]), str(feishu.get("secret") or "") or None))
        wecom = data.get("wecom") if isinstance(data.get("wecom"), dict) else {}
        if wecom.get("webhook"):
            targets.append(("WECOM", str(wecom["webhook"]), None))
        telegram = data.get("telegram") if isinstance(data.get("telegram"), dict) else {}
        bot_token = str(telegram.get("botToken") or "")
        chat_id = str(telegram.get("chatId") or "")
        if bot_token and chat_id:
            targets.append(("TELEGRAM", chat_id, bot_token))
        email = data.get("email") if isinstance(data.get("email"), dict) else {}
        to = email.get("to")
        if isinstance(to, list):
            for addr in to:
                if isinstance(addr, str) and addr:
                    targets.append(("EMAIL", addr, None))
        return targets

    # ── 投递 + 日志 ──
    async def _deliver(
        self,
        *,
        channel: str,
        endpoint: str,
        secret: str | None,
        msg: NotifyMessage,
        user_id: int | None,
    ) -> None:
        """先落 PENDING 日志（dedupe 唯一），再发送并回写状态。"""
        if channel not in _CHANNELS or not endpoint:
            return
        owner = str(user_id) if user_id is not None else "op"
        digest = hashlib.sha256(f"{msg.dedupe_key}|{owner}|{channel}|{endpoint}".encode()).hexdigest()
        log = NotifyLog(
            dedupe_key=digest,
            user_id=user_id,
            channel=channel,
            type=msg.type,
            target=endpoint[:256],
            title=msg.title[:200],
            body=render_text(msg)[:4000],
            status="PENDING",
            attempts=0,
        )
        self.db.add(log)
        try:
            await self.db.commit()
        except IntegrityError:
            # 唯一键冲突 = 该信号已投递过，直接跳过
            await self.db.rollback()
            return
        except Exception:  # noqa: BLE001
            await self.db.rollback()
            logger.exception("通知日志写入失败，跳过 %s", channel)
            return

        res: SendResult
        attempts = 1
        try:
            res = await send_to_target(channel, endpoint, secret, msg)
        except Exception as exc:  # noqa: BLE001 渠道实现异常同样转失败结果
            res = SendResult(False, error=str(exc)[:300])
        # ★ 瞬时失败（网络抖动/5xx）重试一次；SKIPPED 不重试
        if not res.ok and not res.skipped:
            await asyncio.sleep(1.0)
            attempts = 2
            try:
                res = await send_to_target(channel, endpoint, secret, msg)
            except Exception as exc:  # noqa: BLE001
                res = SendResult(False, error=str(exc)[:300])
        try:
            log.status = "SKIPPED" if res.skipped else ("SENT" if res.ok else "FAILED")
            log.attempts = attempts
            log.last_error = (res.error or "")[:300] or None
            log.sent_at = datetime.now(timezone.utc) if res.ok and not res.skipped else None
            await self.db.commit()
        except Exception:  # noqa: BLE001 状态回写失败不影响主业务
            await self.db.rollback()
            logger.exception("通知日志状态回写失败: channel=%s", channel)

    # ── 工具 ──
    async def _safe_rollback(self) -> None:
        try:
            await self.db.rollback()
        except Exception:  # noqa: BLE001
            pass

    @staticmethod
    def _fmt_time(value: datetime | None) -> str:
        if value is None:
            return "—"
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
