"""公共行情解析与成本法收益计算单测。"""
from __future__ import annotations

from api.services.market.prices import (
    parse_binance_tickers,
    parse_gate_tickers,
    to_raw,
    to_unified,
)
from api.services.strategies.live_metrics import compute_from_cost


def test_symbol_helpers() -> None:
    assert to_unified("NVDAUSDT") == "NVDA_USDT"
    assert to_unified("NVDA_USDT") == "NVDA_USDT"
    assert to_raw("NVDA_USDT") == "NVDAUSDT"


def test_parse_gate_tickers() -> None:
    prices = parse_gate_tickers(
        [
            {"contract": "BTC_USDT", "last": "60000"},
            {"contract": "ETH_USDT", "last": "0"},
            {"contract": "", "last": "1"},
        ]
    )
    assert prices == {"BTC_USDT": 60000.0}


def test_parse_binance_tickers() -> None:
    prices = parse_binance_tickers(
        [{"symbol": "BTCUSDT", "price": "59948.60"}, {"symbol": "BAD", "price": "x"}]
    )
    assert prices == {"BTC_USDT": 59948.6}


def test_compute_from_cost_long() -> None:
    metrics = compute_from_cost(
        [{"symbol": "NVDA_USDT", "side": "long", "size": 10.0, "avg_price": 100.0}],
        {"NVDA_USDT": 110.0},
        source="binance",
        as_of=1_000.0,
        now=1_000.0,
    )
    assert metrics is not None
    assert metrics.unrealized_pnl_usdt == 100.0  # (110-100)*10
    assert metrics.notional_usdt == 1_100.0
    assert metrics.roi_pct == 9.09  # 100 / 1100
    assert metrics.roi_basis == "notional"


def test_compute_from_cost_short() -> None:
    metrics = compute_from_cost(
        [{"symbol": "BTC_USDT", "side": "short", "size": 2.0, "avg_price": 100.0}],
        {"BTC_USDT": 90.0},
        now=1.0,
        as_of=1.0,
    )
    assert metrics is not None
    assert metrics.unrealized_pnl_usdt == 20.0  # (90-100)*2*(-1)
    assert metrics.notional_usdt == 180.0


def test_compute_from_cost_gate_margin() -> None:
    metrics = compute_from_cost(
        [{"symbol": "BTC_USDT", "side": "long", "size": 1.0, "avg_price": 100.0, "margin_usdt": 50.0}],
        {"BTC_USDT": 110.0},
        now=1.0,
        as_of=1.0,
    )
    assert metrics is not None
    assert metrics.roi_pct == 20.0  # 10 / 50
    assert metrics.roi_basis == "margin"


def test_compute_from_cost_skips_missing_price() -> None:
    assert compute_from_cost(
        [{"symbol": "BTC_USDT", "side": "long", "size": 1.0, "avg_price": 100.0}],
        {},
        now=1.0,
        as_of=1.0,
    ) is None


def test_compute_from_cost_skips_zero_size() -> None:
    assert compute_from_cost(
        [{"symbol": "BTC_USDT", "side": "long", "size": 0.0, "avg_price": 100.0}],
        {"BTC_USDT": 110.0},
        now=1.0,
        as_of=1.0,
    ) is None
