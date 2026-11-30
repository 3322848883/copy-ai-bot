# 币安成交驱动采集纯函数单测
# 覆盖：符号映射 / 零仓清洗 / 游标去重 / 开加减压平 / 超量平仓不反手 / 快照校准
from __future__ import annotations

from datetime import datetime, timezone

from api.services.scraper.adapters.binance import (
    BinanceCursor,
    BinanceRawClosedPosition,
    BinanceRawOrder,
    DerivedBookPosition,
    apply_order,
    binance_symbol_to_unified,
    book_from_positions,
    build_profile_from_closed,
    calibrate_with_positions,
    extract_new_orders,
    map_closed_position,
    map_positions,
    prime_cursor,
    replay_orders,
)


def make_order(
    *,
    side: str = "BUY",
    position_side: str = "LONG",
    qty: float = 1.0,
    price: float = 100.0,
    ts: int = 1_700_000_000_000,
    order_id: str = "1",
    symbol: str = "BTCUSDT",
) -> BinanceRawOrder:
    return BinanceRawOrder(
        order_id=order_id,
        symbol=symbol,
        side=side,
        position_side=position_side,
        qty=qty,
        price=price,
        order_time=ts,
    )


def test_symbol_mapping() -> None:
    assert binance_symbol_to_unified("BTCUSDT") == "BTC_USDT"
    assert binance_symbol_to_unified("1000SHIBUSDT") == "1000SHIB_USDT"
    assert binance_symbol_to_unified("ETHUSDC") == "ETH_USDC"
    assert binance_symbol_to_unified("UNKNOWN") == "UNKNOWN"


def test_map_positions_filters_zero_and_infers_side() -> None:
    items = [
        {"symbol": "BTCUSDT", "positionAmount": "0.5", "entryPrice": "100", "markPrice": "101",
         "leverage": 5, "positionSide": "LONG", "unrealizedProfit": "1.5"},
        # 零仓残留 → 过滤
        {"symbol": "ETHUSDT", "positionAmount": "-0.0000000001", "entryPrice": "1",
         "positionSide": "SHORT"},
        # BOTH + 负数 → short
        {"symbol": "SOLUSDT", "positionAmount": "-2", "entryPrice": "20", "markPrice": "19",
         "leverage": "3", "positionSide": "BOTH"},
    ]
    out = map_positions(items)
    assert [p.symbol for p in out] == ["BTC_USDT", "SOL_USDT"]
    assert out[0].side == "long" and out[0].size == 0.5 and out[0].leverage == 5
    assert out[1].side == "short" and out[1].size == 2 and out[1].leverage == 3


def test_cursor_prime_does_not_replay_history() -> None:
    orders = [
        make_order(order_id="1", ts=1000),
        make_order(order_id="2", ts=2000),
    ]
    cursor = prime_cursor(orders)
    assert cursor.last_order_time == 2000
    # 冷启动后窗口内旧成交不再产出
    assert extract_new_orders(orders, cursor) == []
    # 新成交可产出
    fresh = extract_new_orders(orders + [make_order(order_id="3", ts=3000)], cursor)
    assert [o.order_id for o in fresh] == ["3"]


def test_extract_new_orders_dedupes_same_ms() -> None:
    cursor = BinanceCursor(last_order_time=1000)
    first = extract_new_orders([make_order(order_id="a", ts=1000)], cursor)
    second = extract_new_orders([make_order(order_id="a", ts=1000)], cursor)
    assert len(first) == 1 and second == []


def test_open_add_reduce_close() -> None:
    book: dict[str, DerivedBookPosition] = {}

    e1 = apply_order(book, make_order(qty=1, price=100, ts=1000, order_id="1"))
    assert e1 and e1.action == "open" and e1.side == "long" and e1.qty == 1
    assert book["BTC_USDT"].size == 1 and book["BTC_USDT"].avg_price == 100

    e2 = apply_order(book, make_order(qty=1, price=200, ts=2000, order_id="2"))
    assert e2 and e2.action == "add"
    assert book["BTC_USDT"].size == 2
    assert book["BTC_USDT"].avg_price == 150  # 加权均价

    e3 = apply_order(book, make_order(side="SELL", qty=0.5, price=300, ts=3000, order_id="3"))
    assert e3 and e3.action == "reduce" and e3.qty == 0.5
    assert e3.percent == 0.25  # ★ 减仓比例 = 0.5 / 2
    assert book["BTC_USDT"].size == 1.5

    e4 = apply_order(book, make_order(side="SELL", qty=1.5, price=310, ts=4000, order_id="4"))
    assert e4 and e4.action == "close" and e4.percent == 1.0
    assert "BTC_USDT" not in book


def test_overt_close_clamps_without_reverse() -> None:
    """超量平仓只平掉已知仓位，不反向开仓。"""
    book = {"BTC_USDT": DerivedBookPosition(side="long", size=1, avg_price=100, last_trade_at=0)}
    effect = apply_order(book, make_order(side="SELL", qty=5, price=120, ts=5000, order_id="9"))
    assert effect and effect.action == "close" and effect.qty == 1
    assert "BTC_USDT" not in book


def test_short_open_and_cover() -> None:
    book: dict[str, DerivedBookPosition] = {}
    o1 = apply_order(book, make_order(side="SELL", position_side="SHORT", qty=2, price=50, ts=1000, order_id="1"))
    assert o1 and o1.action == "open" and o1.side == "short"
    o2 = apply_order(book, make_order(side="BUY", position_side="SHORT", qty=1, price=40, ts=2000, order_id="2"))
    assert o2 and o2.action == "reduce" and o2.side == "short"
    assert book["BTC_USDT"].size == 1


def test_both_mode_uses_existing_position() -> None:
    """positionSide=BOTH 时：BUY 遇到空仓 → 开多；SELL 遇到多仓 → 平多。"""
    book: dict[str, DerivedBookPosition] = {}
    a = apply_order(book, make_order(side="BUY", position_side="BOTH", qty=1, ts=1000, order_id="1"))
    assert a and a.action == "open" and a.side == "long"
    b = apply_order(book, make_order(side="SELL", position_side="BOTH", qty=1, ts=2000, order_id="2"))
    assert b and b.action == "close" and b.side == "long"
    assert "BTC_USDT" not in book


def test_calibrate_keeps_blind_spot_position() -> None:
    """快照为空时不清理推导仓：无法区分空仓与接口盲区（熬鹰资本 positions 恒为 0）。"""
    now = int(datetime.now(timezone.utc).timestamp() * 1000)
    book = {"AAPL_USDT": DerivedBookPosition(side="long", size=1, avg_price=100, last_trade_at=now)}
    calibrate_with_positions(book, [])
    assert "AAPL_USDT" in book
    # 即使很久没成交也保留（盲区标的靠推导仓兜底）
    book["AAPL_USDT"].last_trade_at = now - 24 * 3600 * 1000
    calibrate_with_positions(book, [])
    assert "AAPL_USDT" in book


def test_replay_orders_rebuilds_blind_spot_book() -> None:
    """冷启动：positions 为空时，用窗口成交重建持仓，避免后续平仓丢失。"""
    orders = [
        make_order(order_id="1", ts=1000, qty=100, price=10),
        make_order(order_id="2", ts=2000, qty=50, price=12),
        make_order(side="SELL", order_id="3", ts=3000, qty=30, price=13),
    ]
    book = replay_orders(orders)
    assert "BTC_USDT" in book
    assert book["BTC_USDT"].size == 120
    # 快照为空也不清理重建仓
    calibrate_with_positions(book, [])
    assert book["BTC_USDT"].size == 120
    # 快照有记录时以快照为准
    positions = map_positions(
        [{"symbol": "BTCUSDT", "positionAmount": "120", "entryPrice": "10", "positionSide": "LONG"}]
    )
    calibrate_with_positions(book, positions)
    assert book["BTC_USDT"].size == 120


def test_calibrate_overrides_snapshot() -> None:
    book = {"BTC_USDT": DerivedBookPosition(side="long", size=1, avg_price=100, last_trade_at=0)}
    positions = map_positions(
        [{"symbol": "BTCUSDT", "positionAmount": "2", "entryPrice": "90", "positionSide": "LONG"}]
    )
    calibrate_with_positions(book, positions)
    assert book["BTC_USDT"].size == 2
    # 保留原均价（快照建底用快照价，已有仓不清洗成本）
    assert book["BTC_USDT"].avg_price == 100


def test_book_from_positions() -> None:
    positions = map_positions(
        [{"symbol": "ETHUSDT", "positionAmount": "3", "entryPrice": "10", "positionSide": "LONG"}]
    )
    book = book_from_positions(positions, 1234)
    assert book["ETH_USDT"].size == 3 and book["ETH_USDT"].last_trade_at == 1234


def test_map_closed_position() -> None:
    item = {
        "positionId": "1178122069407793152",
        "symbol": "牛来USDT",
        "side": "Long",
        "opened": 1795650989796,
        "closed": 1795675360878,
        "avgCost": 0.0417741,
        "avgClosePrice": 0.04573366,
        "closingPnl": 1888.5989641,
        "roi": "0.09414943",
        "leverage": "1",
        "maxOpenInterest": 480192.0,
        "closedVolume": 480192.0,
        "status": "All Closed",
    }
    pos = map_closed_position(item)
    assert pos is not None
    assert pos.symbol == "牛来_USDT" and pos.side == "long"
    assert abs(pos.closing_pnl - 1888.5989641) < 1e-6
    assert abs(pos.roi - 0.09414943) < 1e-8
    assert pos.leverage == 1
    assert pos.closed_at > pos.opened_at
    # 未平仓行忽略
    assert map_closed_position({**item, "closed": 0}) is None
    assert map_closed_position({"positionId": "x", "closed": 1}) is None


def _closed(pnl: float, days_ago: int, position_id: str) -> BinanceRawClosedPosition:
    from datetime import timedelta

    closed_at = datetime.now(timezone.utc) - timedelta(days=days_ago)
    return BinanceRawClosedPosition(
        position_id=position_id, symbol="BTC_USDT", side="long",
        opened_at=closed_at - timedelta(hours=2), closed_at=closed_at,
        avg_cost=100, avg_close=110, closing_pnl=pnl, roi=0.1, leverage=1,
        max_open_interest=1, closed_volume=1, status="All Closed",
    )


def test_build_profile_from_closed() -> None:
    positions = [
        _closed(10, 0, "1"),
        _closed(-5, 0, "2"),
        _closed(20, 1, "3"),
        _closed(5, 1, "4"),
        _closed(100, 40, "5"),
    ]
    p = build_profile_from_closed(positions, aum=1000.0, sharpe=1.5)
    assert abs(p["pnl"] - 130) < 1e-9
    assert abs(p["win_rate_all"] - 0.8) < 1e-9
    assert abs(p["win_rate_30d"] - 0.75) < 1e-9
    assert p["trading_days"] == 3
    assert abs(p["roi_all"] - 0.13) < 1e-9
    assert abs(p["roi_30d"] - 0.03) < 1e-9
    # 权益 1000→1100→1120→1125→1135→1130 的最大回撤 = 5/1135
    assert abs(p["max_drawdown"] - 5 / 1135) < 1e-6
    assert p["closed_count"] == 5


def test_build_profile_without_aum_does_not_fabricate_roi() -> None:
    p = build_profile_from_closed([_closed(10, 0, "1")], aum=0)
    assert p["roi_all"] == 0 and p["roi_30d"] == 0
    assert p["win_rate_all"] == 1.0 and p["trading_days"] == 1


def test_position_rows_short_pnl_is_negative_when_price_rises() -> None:
    """空单浮亏必须为负：标记价高于开仓价时不能显示成正收益。"""
    from api.workers.binance_signal import _position_rows

    book = {
        "SKHYNIX_USDT": DerivedBookPosition(
            side="short", size=1203.59, avg_price=901.5072084971808, last_trade_at=0
        )
    }
    rows = _position_rows(book, {"SKHYNIX_USDT": 923.95})
    assert rows[0]["side"] == "short"
    assert abs(rows[0]["unrealized_pnl"] - (-27011.9198)) < 1e-3


def test_position_rows_long_pnl_stays_positive() -> None:
    from api.workers.binance_signal import _position_rows

    book = {"BTC_USDT": DerivedBookPosition(side="long", size=2, avg_price=100, last_trade_at=0)}
    rows = _position_rows(book, {"BTC_USDT": 110})
    assert rows[0]["unrealized_pnl"] == 20.0
