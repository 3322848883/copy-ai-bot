"""通知类型与模板：默认模板 + 后台覆盖 + 按渠道渲染。

设计：
- 代码内维护类型注册表（标签/说明/变量/默认模板），保证开箱即用；
- 后台可把某类型的模板写入 sys:setting:notify_templates_json（按类型嵌套）；
- 信号类型兼容旧设置项 notify_signal_template_json（新配置优先，旧配置兜底）；
- 模板字段：title / text / markdown / telegram / email / feishu / wecom / qqbot / wechat。
"""
from __future__ import annotations

import json
import logging
import re
from typing import Any

from api.services.settings import service as settings_svc

logger = logging.getLogger("signal-saas.notify.templates")

TEMPLATE_RULE = "notify_templates_json"
LEGACY_SIGNAL_RULE = "notify_signal_template_json"
FIELDS = (
    "title",
    "text",
    "markdown",
    "telegram",
    "email",
    "feishu",
    "wecom",
    "qqbot",
    "wechat",
)

_PLACEHOLDER_RE = re.compile(r"\{([a-z_]+)\}")


def _variables(*names: str) -> list[dict[str, str]]:
    return [{"name": name, "desc": name} for name in names]


# ── 通知类型注册表 ──
NOTIFICATION_TYPES: dict[str, dict[str, Any]] = {
    "SIGNAL": {
        "label": "信号通知",
        "description": "开仓 / 加仓 / 减仓 / 平仓信号（跟随推送渠道发送）",
        "variables": _variables(
            "action", "symbol", "side", "leader", "qty", "percent",
            "leverage", "time", "status", "title",
        ),
        # 信号默认仍由代码按行拼装（qty/percent 为空时不显示对应行），这里只给标题
        "defaults": {"title": "{action} {symbol} {side} · {leader}"},
        "default_note": "text 留空时使用默认排版（自动省略空的数量/仓位行）",
    },
    "SUBSCRIPTION": {
        "label": "订阅到期提醒",
        "description": "订阅到期前 24h / 72h 的提醒",
        "variables": _variables("window", "expires_at", "email"),
        "defaults": {
            "title": "订阅将于 {window} 小时内到期",
            "text": "到期时间 {expires_at}；到期后暂停开仓/加仓，续费后恢复。",
        },
    },
    "WITHDRAWAL": {
        "label": "提现状态",
        "description": "提现被拒绝 / 打款完成 / 打款失败 / 已退还",
        "variables": _variables("withdrawal_id", "amount", "status_label", "tx_line", "reason_line", "reason"),
        "defaults": {
            "title": "提现{status_label}",
            "text": "提现单 #{withdrawal_id}\n金额：{amount} USDT\n状态：{status_label}\n{tx_line}{reason_line}",
        },
    },
    "EXCHANGE_INVITE": {
        "label": "交易所邀请码审核",
        "description": "交易所邀请码复核通过 / 未通过",
        "variables": _variables("result", "detail"),
        "defaults": {
            "title": "交易所邀请码复核{result}",
            "text": "{detail}",
        },
    },
    "REWARD": {
        "label": "邀请奖励",
        "description": "奖励核实期结束、解冻为可用余额",
        "variables": _variables("amount", "reward_id"),
        "defaults": {
            "title": "邀请奖励已解冻",
            "text": "你有一笔 {amount} USDT 邀请奖励已解冻，可在「奖励余额」查看。",
        },
    },
    "SYSTEM": {
        "label": "系统通知",
        "description": "系统测试 / 通用通知",
        "variables": _variables("content"),
        "defaults": {"title": "系统通知", "text": "{content}"},
    },
}


def render(template: str, variables: dict[str, str]) -> str:
    """占位符替换：只替换已知变量，未知占位符原样保留便于排查拼写。"""

    def repl(match: re.Match[str]) -> str:
        key = match.group(1)
        return variables.get(key, match.group(0))

    return _PLACEHOLDER_RE.sub(repl, template)


def _load_map(raw: Any) -> dict[str, dict[str, str]]:
    """把 JSON 字符串/对象归一化为 {类型: {字段: 模板}}。"""
    if isinstance(raw, str):
        try:
            raw = json.loads(raw or "{}")
        except ValueError:
            logger.warning("通知模板 JSON 解析失败，使用默认模板")
            return {}
    if not isinstance(raw, dict):
        return {}
    out: dict[str, dict[str, str]] = {}
    for event, conf in raw.items():
        key = str(event).upper()
        if key not in NOTIFICATION_TYPES or not isinstance(conf, dict):
            continue
        out[key] = {
            field: str(value)
            for field, value in conf.items()
            if field in FIELDS and isinstance(value, str) and value
        }
    return out


def stored_templates() -> dict[str, dict[str, str]]:
    return _load_map(settings_svc.get_rule(TEMPLATE_RULE) or "{}")


def legacy_signal_templates() -> dict[str, str]:
    """旧版信号模板（仅信号类型，保持向后兼容）。"""
    return _load_map({"SIGNAL": settings_svc.get_rule(LEGACY_SIGNAL_RULE) or "{}"}).get("SIGNAL", {})


def event_templates(event: str) -> dict[str, str]:
    """某类型的生效模板：默认 ← 旧信号配置 ← 后台新配置。"""
    key = event.upper()
    conf = NOTIFICATION_TYPES.get(key)
    if conf is None:
        return {}
    merged = dict(conf["defaults"])
    if key == "SIGNAL":
        merged.update(legacy_signal_templates())
    merged.update(stored_templates().get(key, {}))
    return {field: value for field, value in merged.items() if value}


def describe() -> dict[str, Any]:
    """后台编辑器数据：类型元信息 + 当前生效模板 + 默认模板。"""
    stored = stored_templates()
    types = []
    for key, conf in NOTIFICATION_TYPES.items():
        types.append(
            {
                "key": key,
                "label": conf["label"],
                "description": conf["description"],
                "variables": conf["variables"],
                "defaults": conf["defaults"],
                "templates": event_templates(key),
                "overridden": sorted(stored.get(key, {}).keys()),
                "default_note": conf.get("default_note", ""),
            }
        )
    return {"types": types, "fields": list(FIELDS)}


def save(payload: dict[str, dict[str, str]]) -> dict[str, dict[str, str]]:
    """保存模板（按类型覆盖；空字符串表示恢复该字段默认）。未知类型/字段直接报错。"""
    from api.core.errors import ValidationError

    current = stored_templates()
    for event, conf in (payload or {}).items():
        key = str(event).upper()
        if key not in NOTIFICATION_TYPES:
            raise ValidationError(f"未知通知类型: {event}")
        if not isinstance(conf, dict):
            raise ValidationError(f"{event} 的模板必须是对象")
        target = current.setdefault(key, {})
        for field, value in conf.items():
            if field not in FIELDS:
                raise ValidationError(f"未知模板字段: {field}")
            if value is None or value == "":
                target.pop(field, None)
            else:
                target[field] = str(value)
        if not target:
            current.pop(key, None)
    settings_svc.set_rule(
        TEMPLATE_RULE, json.dumps(current, ensure_ascii=False)
    )
    return current
