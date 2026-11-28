"""实时收益指标（持仓 → 浮盈亏 / 收益率）纯函数单测。"""
from __future__ import annotations

from api.services.strategies.live_metrics import compute_live_metrics


def test_empty_positions_returns_none() -> None:
    assert compute_live_metrics([]) is None
    assert compute_live_metrics(None) is None


def test_gate_margin_basis() -> None:
    metrics = compute_live_metrics(
        [
            {
                "symbol": "BTC_USDT",
                "unrealized_pnl": 120.0,
                "notional_usdt": 12_000.0,
                "margin_usdt": 1_200.0,
                "qty": 0.2,
                "mark_price": 60_000.0,
            }
        ],
        source="gate",
        as_of=1_000.0,
        now=1_000.0,
    )
    assert metrics is not None
    assert metrics.unrealized_pnl_usdt == 120.0
    assert metrics.margin_usdt == 1_200.0
    assert metrics.roi_pct == 10.0  # 120 / 1200
    assert metrics.roi_basis == "margin"
    assert metrics.source == "gate"
    assert metrics.stale is False


def test_binance_notional_basis_without_margin() -> None:
    metrics = compute_live_metrics(
        [
            {
                "symbol": "NVDA_USDT",
                "unrealized_pnl": 300.0,
                "notional_usdt": 10_000.0,
                "margin_usdt": None,
            }
        ],
        source="binance",
        as_of=1_000.0,
        now=1_000.0,
    )
    assert metrics is not None
    assert metrics.roi_pct == 3.0  # 300 / 10000
    assert metrics.roi_basis == "notional"
    assert metrics.margin_usdt is None


def test_notional_fallback_from_qty_and_mark() -> None:
    metrics = compute_live_metrics(
        [{"qty": 2.0, "mark_price": 500.0, "unrealized_pnl": 20.0}],
        now=1.0,
        as_of=1.0,
    )
    assert metrics is not None
    assert metrics.notional_usdt == 1_000.0
    assert metrics.roi_pct == 2.0


def test_negative_pnl_and_stale() -> None:
    metrics = compute_live_metrics(
        [{"unrealized_pnl": -50.0, "notional_usdt": 500.0, "margin_usdt": 0.0}],
        as_of=1_000.0,
        now=1_000.0 + 3_000,
    )
    assert metrics is not None
    assert metrics.unrealized_pnl_usdt == -50.0
    assert metrics.roi_pct == -10.0
    assert metrics.stale is True


def test_no_basis_when_no_notional() -> None:
    metrics = compute_live_metrics([{"unrealized_pnl": 5.0}], now=1.0, as_of=1.0)
    assert metrics is not None
    assert metrics.roi_pct is None
    assert metrics.roi_basis is None


def test_multiple_positions_aggregate() -> None:
    metrics = compute_live_metrics(
        [
            {"unrealized_pnl": 10.0, "margin_usdt": 100.0, "notional_usdt": 1_000.0},
            {"unrealized_pnl": -4.0, "margin_usdt": 100.0, "notional_usdt": 1_000.0},
        ],
        now=1.0,
        as_of=1.0,
    )
    assert metrics is not None
    assert metrics.unrealized_pnl_usdt == 6.0
    assert metrics.margin_usdt == 200.0
    assert metrics.roi_pct == 3.0
    assert metrics.positions_count == 2
