# -*- coding: utf-8 -*-
"""stage 06 — 订阅与支付：套餐 → 建单 → TxHash 负路径(failed) → DB 置 manual → admin 确认 → 订阅激活。"""
from __future__ import annotations

import time

import pytest

from conftest import load_state, save_state
from helpers import db as db_helpers


def test_plans_list(api):
    resp = api.request("GET", "/v1/subscriptions/plans")
    assert resp.status_code == 200
    plans = {p["plan_id"]: p for p in resp.json()["plans"]}
    assert plans["trial_5u"]["price_usdt"] == 5.0
    assert plans["monthly_19_9u"]["price_usdt"] == 19.9


def test_userA_create_order(api, save):
    state = load_state()
    resp = api.request(
        "POST", "/v1/payments",
        json={"plan_id": "monthly_19_9u", "network": "trc20"},
        token=state["userA_token"],
    )
    assert resp.status_code == 200, f"建单失败: {resp.status_code} {resp.text}"
    data = resp.json()
    assert data["status"] == "pending"
    assert data["amount_usdt"] == 19.9
    assert data["required_confirmations"] == 12
    state["orderA_id"] = data["order_id"]
    save(state)


def test_userB_create_trial_order(api, save):
    state = load_state()
    resp = api.request(
        "POST", "/v1/payments",
        json={"plan_id": "trial_5u", "network": "trc20"},
        token=state["userB_token"],
    )
    assert resp.status_code == 200, f"建单失败: {resp.status_code} {resp.text}"
    assert resp.json()["status"] == "pending"
    state["orderB_id"] = resp.json()["order_id"]
    save(state)


@pytest.mark.asyncio
async def test_prep_platform_address(save):
    """支付校验依赖平台 active 收款地址；e2e 环境预插，避免"未配置收款地址"提前拦截。"""
    from helpers import db as db_helpers

    await db_helpers.prep_platform_address("trc20", "TQmqKjv7wv9kYp5qU2N5Jh8Z3sL7hX5wJw")


def test_submit_tx_dev_mock_confirmed(api):
    """dev 环境链客户端为 Mock：提交 TxHash 即按已确认处理（订单 A 直接生效）。"""
    state = load_state()
    resp = api.request(
        "POST", f"/v1/payments/{state['orderA_id']}/tx",
        json={"tx_hash": "mock_confirm_" + "ab" * 12},
        token=state["userA_token"],
    )
    assert resp.status_code == 200, f"dev mock 确认失败: {resp.status_code} {resp.text}"
    data = resp.json()
    assert data["status"] == "confirmed"
    assert data["confirmations"] >= data["required"]


@pytest.mark.asyncio
async def test_db_set_orderB_manual(save):
    """订单 B 不经链上确认，直接置 manual 走管理员人工处理链路。"""
    state = load_state()
    res = await db_helpers.set_order_manual(state["orderB_id"])
    assert "UPDATE 1" in res, f"置 manual 失败: {res}"


def test_admin_manual_rejects_confirmed_order(api, admin_token):
    """已确认订单不可人工再处理（状态机校验）。"""
    state = load_state()
    resp = api.request(
        "POST", f"/admin/v1/payments/{state['orderA_id']}/manual",
        json={"status": "confirmed"},
        token=admin_token,
    )
    assert resp.status_code in (400, 409, 422), f"已确认单应拒绝: {resp.status_code} {resp.text}"


def test_admin_manual_confirm_orderB(api, admin_token):
    state = load_state()
    resp = api.request(
        "POST", f"/admin/v1/payments/{state['orderB_id']}/manual",
        json={"status": "confirmed"},
        token=admin_token,
    )
    assert resp.status_code == 200 and resp.json()["status"] == "confirmed"
    # 重复确认 → 状态机拒绝
    resp2 = api.request(
        "POST", f"/admin/v1/payments/{state['orderB_id']}/manual",
        json={"status": "confirmed"},
        token=admin_token,
    )
    assert resp2.status_code in (400, 409, 422), f"重复确认应拒绝: {resp2.status_code}"


def test_subscription_active_after_payment(api):
    state = load_state()
    for email_key, expect_plan in (("userA_token", "monthly_19_9u"), ("userB_token", "trial_5u")):
        resp = api.request("GET", "/v1/subscriptions/me", token=state[email_key])
        assert resp.status_code == 200
        data = resp.json()
        assert data.get("active") is True, f"{email_key} 订阅未激活: {data}"
        assert data.get("plan_id") == expect_plan


def test_trial_limit_conflict(api):
    """trial_5u 限购 1 次：userB 再建 → 409。"""
    state = load_state()
    resp = api.request(
        "POST", "/v1/payments",
        json={"plan_id": "trial_5u", "network": "trc20"},
        token=state["userB_token"],
    )
    assert resp.status_code == 409, f"试用限购应 409: {resp.status_code} {resp.text}"


def test_invite_reward_triggered(api):
    """userA 邀请 userB → userB 支付后 userA 得 10% 奖励（verifying）。"""
    state = load_state()
    resp = api.request("GET", "/v1/rewards/ledger", token=state["userA_token"])
    assert resp.status_code == 200
    items = resp.json().get("items", [])
    hit = [i for i in items if i.get("source_user_id") and i.get("amount_usdt") == 0.5]
    assert hit, f"应有 0.5U 邀请奖励: {items[:3]}"
