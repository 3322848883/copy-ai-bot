# 外部消息推送单元测试
# 覆盖：飞书签名 / Telegram HTML 转义 / 空配置跳过 / dedupe 唯一冲突跳过 / endpoint 脱敏
from __future__ import annotations

import base64
import hashlib
import hmac

import httpx
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

import api.models  # noqa: F401 触发全部 ORM 模型注册（含 users 表）
from api.services.notification import channels, fanout
from api.services.notification.channels import (
    NotifyMessage,
    SendResult,
    escape_html,
    render_email_html,
    render_markdown,
    render_telegram_html,
    render_text,
    send_feishu,
    send_telegram,
    send_wechat_text,
    sign_feishu,
)
from api.services.notification.fanout import NotifyFanoutService


def _msg() -> NotifyMessage:
    return NotifyMessage(type="SIGNAL", title="开仓 BTC_USDT 多", lines=["带单员：张三"], dedupe_key="signal:1")


class TestFeishuSign:
    def test_sign_matches_hmac(self):
        timestamp, secret = "1700000000", "test-secret"
        expected = base64.b64encode(
            hmac.new(f"{timestamp}\n{secret}".encode(), b"", hashlib.sha256).digest()
        ).decode()
        assert sign_feishu(secret, timestamp) == expected

    def test_sign_depends_on_timestamp(self):
        assert sign_feishu("secret", "1") != sign_feishu("secret", "2")


class TestTelegramEscape:
    def test_escape_special_chars(self):
        assert escape_html('<b>&"') == "&lt;b&gt;&amp;&quot;"

    def test_render_escapes_title_and_lines(self):
        msg = NotifyMessage(type="SIGNAL", title="<script>", lines=["a & b"], url="https://x.test/?a=1&b=2")
        html = render_telegram_html(msg)
        assert "<script>" not in html
        assert "&lt;script&gt;" in html
        assert "a &amp; b" in html
        assert "https://x.test/?a=1&amp;b=2" in html


class TestEmptyConfigSkipped:
    async def test_feishu_empty_endpoint(self):
        res = await send_feishu("", None, _msg())
        assert res.ok is True and res.skipped is True

    async def test_telegram_missing_token(self):
        res = await send_telegram("", "123", _msg())
        assert res.ok is True and res.skipped is True

    async def test_wechat_missing_auth(self):
        res = await send_wechat_text(None, "peer", "text")
        assert res.ok is True and res.skipped is True


class TestHttpNeverRaises:
    async def test_feishu_non_2xx_returns_error(self, monkeypatch):
        transport = httpx.MockTransport(lambda request: httpx.Response(500, text="boom"))

        def fake_client() -> httpx.AsyncClient:
            return httpx.AsyncClient(transport=transport)

        monkeypatch.setattr(channels, "_client", fake_client)
        res = await send_feishu("https://open.feishu.cn/open-apis/bot/v2/hook/x", None, _msg())
        assert res.ok is False
        assert res.error is not None and "HTTP 500" in res.error

    async def test_feishu_business_code_failure(self, monkeypatch):
        transport = httpx.MockTransport(
            lambda request: httpx.Response(200, json={"code": 19001, "msg": "sign match fail"})
        )

        def fake_client() -> httpx.AsyncClient:
            return httpx.AsyncClient(transport=transport)

        monkeypatch.setattr(channels, "_client", fake_client)
        res = await send_feishu("https://open.feishu.cn/open-apis/bot/v2/hook/x", "sec", _msg())
        assert res.ok is False
        assert res.error is not None and "19001" in res.error


class TestDedupe:
    async def test_duplicate_dedupe_key_skipped(self, monkeypatch):
        engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        from api.db.base import Base

        tables = [
            Base.metadata.tables[name]
            for name in ("users", "user_notify_channels", "notify_logs")
        ]
        async with engine.begin() as conn:
            await conn.run_sync(lambda sync_conn: Base.metadata.create_all(sync_conn, tables=tables))
        session_factory = async_sessionmaker(engine, expire_on_commit=False)

        calls: list[str] = []

        async def fake_send(channel, endpoint, secret, msg) -> SendResult:  # noqa: ANN001
            calls.append(channel)
            return SendResult(True)

        monkeypatch.setattr(fanout, "send_to_target", fake_send)

        async with session_factory() as db:
            svc = NotifyFanoutService(db)
            msg = _msg()
            await svc._deliver(
                channel="FEISHU", endpoint="https://open.feishu.cn/hook", secret=None, msg=msg, user_id=None,
            )
            # 同一 dedupe_key + 渠道 + endpoint → 唯一键冲突，应跳过
            await svc._deliver(
                channel="FEISHU", endpoint="https://open.feishu.cn/hook", secret=None, msg=msg, user_id=None,
            )
            total = await db.scalar(select(func.count(fanout.NotifyLog.id)))

        await engine.dispose()
        assert calls == ["FEISHU"]
        assert total == 1


class TestMaskEndpoint:
    def test_webhook_token_masked(self):
        from api.routers.v1.notify import _mask_endpoint

        masked = _mask_endpoint(
            "FEISHU", "https://open.feishu.cn/open-apis/bot/v2/hook/xxx?access_token=secret&foo=1"
        )
        assert "access_token=***" in masked
        assert "secret" not in masked
        assert "foo=1" in masked

    def test_email_masked(self):
        from api.routers.v1.notify import _mask_endpoint

        assert _mask_endpoint("EMAIL", "alice@example.com") == "al***@example.com"


def test_render_prefers_channel_overrides() -> None:
    msg = NotifyMessage(
        type="SIGNAL",
        title="开仓 BTC_USDT 多",
        lines=["带单员：张三"],
        rendered={
            "text": "TXT",
            "markdown": "**MD**",
            "telegram": "<b>TG</b>",
            "email": "<p>EM</p>",
        },
    )
    assert render_text(msg) == "TXT"
    assert render_markdown(msg) == "**MD**"
    assert render_telegram_html(msg) == "<b>TG</b>"
    assert render_email_html(msg) == "<p>EM</p>"


def test_signal_template_placeholders() -> None:
    from api.services.notification.fanout import _render_template

    tpl = "**{action} {symbol} {side}**\n> 带单员：{leader}\n> {status}"
    out = _render_template(
        tpl,
        {"action": "开仓", "symbol": "BTC_USDT", "side": "多", "leader": "张三", "status": ""},
    )
    assert out == "**开仓 BTC_USDT 多**\n> 带单员：张三\n> "
    # 未知占位符与 CSS 花括号原样保留
    assert _render_template("{unknown} {margin:0}", {"action": "x"}) == "{unknown} {margin:0}"


def test_signal_template_escapes_html_variables() -> None:
    from api.services.notification.fanout import _channel_overrides

    tpl = {"telegram": "<b>{symbol}</b>", "email": "<p>{status}</p>", "text": "{symbol}"}
    out = _channel_overrides(tpl, {"symbol": "A<B>", "status": "失败（x&y）"})
    assert out["telegram"] == "<b>A&lt;B&gt;</b>"
    assert out["email"] == "<p>失败（x&amp;y）</p>"
    assert out["text"] == "A<B>"
