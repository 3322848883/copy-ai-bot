"""订阅权益（套餐 → 监控数量 / 推送渠道）纯函数单测。"""
from __future__ import annotations

from api.services.billing.entitlements import (
    ALL_CHANNELS,
    entitlements_from_plan,
)


def test_no_plan_means_no_monitor_and_no_channel() -> None:
    ent = entitlements_from_plan(None)
    assert ent.max_bots == 0
    assert ent.push_channels == []
    assert not ent.allows_channel("FEISHU")


def test_trial_plan_defaults() -> None:
    ent = entitlements_from_plan({"plan_id": "trial_5u", "name": "试用套餐"})
    assert ent.max_bots == 1
    assert ent.push_channels == ["EMAIL"]
    assert ent.allows_channel("EMAIL")
    assert not ent.allows_channel("TELEGRAM")


def test_monthly_plan_defaults() -> None:
    ent = entitlements_from_plan({"plan_id": "monthly_19_9u", "name": "正式套餐"})
    assert ent.max_bots == 10
    assert set(ent.push_channels) == set(ALL_CHANNELS)


def test_plan_fields_override_defaults() -> None:
    ent = entitlements_from_plan(
        {
            "plan_id": "trial_5u",
            "name": "试用套餐",
            "max_bots": 3,
            "push_channels": ["FEISHU", "EMAIL"],
        }
    )
    assert ent.max_bots == 3
    assert ent.push_channels == ["FEISHU", "EMAIL"]
    assert ent.allows_channel("FEISHU")
    assert not ent.allows_channel("WECOM")


def test_null_means_unlimited_and_all_channels() -> None:
    ent = entitlements_from_plan(
        {"plan_id": "vip", "name": "VIP", "max_bots": None, "push_channels": None}
    )
    assert ent.max_bots is None
    assert set(ent.push_channels) == set(ALL_CHANNELS)


def test_unknown_channel_types_filtered_out() -> None:
    ent = entitlements_from_plan(
        {"plan_id": "x", "name": "X", "max_bots": 2, "push_channels": ["FEISHU", "BAD"]}
    )
    assert ent.push_channels == ["FEISHU"]


def test_exempt_user_unlimited_all_channels() -> None:
    ent = entitlements_from_plan({"plan_id": "trial_5u", "name": "试用套餐"}, exempt=True)
    assert ent.exempt is True
    assert ent.max_bots is None
    assert set(ent.push_channels) == set(ALL_CHANNELS)


def test_zero_bots_blocks_everything() -> None:
    ent = entitlements_from_plan(
        {"plan_id": "x", "name": "X", "max_bots": 0, "push_channels": []}
    )
    assert ent.max_bots == 0
    assert ent.push_channels == []
