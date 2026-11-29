# OKX 公开采集适配器 + 持仓差分单测
# 覆盖：符号映射 / 榜单画像口径 / 持仓与平仓字段映射 / 空快照不误判平仓 / 事件幂等
from __future__ import annotations

import asyncio
import time
from datetime import datetime, timedelta, timezone

from api.services.scraper.adapters.okx import (
    map_history_row,
    map_position_row,
    map_rank_item,
    okx_inst_to_symbol,
    window_return_pct,
)
from api.workers.okx_signal import _closed_seq, _poll_trader


class FakeRedis:
    def __init__(self) -> None:
        self.store: dict[str, str] = {}

    async def get(self, key: str) -> str | None:
        return self.store.get(key)

    async def set(self, key: str, value: str, ex: int | None = None) -> None:
        self.store[key] = value


class FakeOkxScraper:
    """按轮次返回持仓/平仓历史；None 表示接口失败。"""

    def __init__(self, positions: list, history: list | None = None) -> None:
        self._positions = list(positions)
        self._history = history
        self.history_calls = 0

    async def fetch_current_positions(self, unique_name: str, *, with_specs: bool = True):
        return self._positions.pop(0) if self._positions else []

    async def fetch_position_history(self, unique_name: str, limit: int = 50):
        self.history_calls += 1
        return self._history


def run(coro):
    return asyncio.run(coro)


def pos(symbol: str, contracts: float, side: str = "long", notional: float = 1000.0,
        ct: int | None = None) -> dict:
    return {
        "pos_id": f"p-{symbol}",
        "inst_id": f"{symbol.split('_')[0]}-USDT-SWAP",
        "symbol": symbol,
        "side": side,
        "contracts": contracts,
        "qty": contracts,
        "entry_price": 100.0,
        "mark_price": 101.0,
        "notional_usdt": notional,
        "margin_usdt": 200.0,
        "leverage": 10,
        "unrealized_pnl": 1.0,
        "c_time": ct or int(time.time() * 1000),
    }


def test_symbol_mapping() -> None:
    assert okx_inst_to_symbol("BTC-USDT-SWAP") == "BTC_USDT"
    assert okx_inst_to_symbol("1000PEPE-USDT-SWAP") == "1000PEPE_USDT"
    assert okx_inst_to_symbol("") == ""


def test_map_rank_item_profile_units() -> None:
    base = 1_700_000_000_000
    rates = [
        {"statTime": str(base + i * 86_400_000), "ratio": str(ratio)}
        for i, ratio in enumerate([0.0, 0.1, 0.2, 0.1, 0.3, 0.5, 0.4, 0.6, 0.7, 0.693])
    ]
    trader = map_rank_item({
        "uniqueName": "UID123",
        "nickName": "测试带单员",
        "followerNum": "137",
        "initialDay": "998",
        "winRatio": "0.5062",
        "yieldRatio": "0.693",
        "pnl": "161593.07",
        "rates": rates,
    })
    assert trader is not None
    assert trader.trader_id == "UID123"
    assert trader.followers == 137
    assert trader.trading_days == 998
    assert trader.win_rate_all == 50.62          # 小数 → 百分数
    assert trader.roi_90d == 69.3
    assert trader.roi_all == 69.3
    assert trader.roi_7d > 0                      # 近 7 天区间收益
    assert trader.max_drawdown >= 0
    assert trader.profit_usdt == 161593.07        # 带单收益额 USDT

    # 榜单未提供 pnl → None（不能当 0）
    no_pnl = map_rank_item({"uniqueName": "UID9", "nickName": "x", "yieldRatio": "0.1"})
    assert no_pnl is not None and no_pnl.profit_usdt is None

    # 序列覆盖不足 7 天 → 不臆造，返回 0
    assert window_return_pct([(base, 0.0), (base + 86_400_000, 0.1)], 7) == 0.0


def test_map_position_row_uses_ctval() -> None:
    row = {
        "instId": "BTC-USDT-SWAP", "pos": "-3", "posSide": "short",
        "avgPx": "100", "markPx": "101", "notionalUsd": "303", "margin": "30",
        "lever": "10", "upl": "-1", "cTime": "1700000000000", "posId": "1",
    }
    mapped = map_position_row(row, ctval=0.01)
    assert mapped is not None
    assert mapped["symbol"] == "BTC_USDT"
    assert mapped["side"] == "short"
    assert mapped["contracts"] == 3
    assert abs(mapped["qty"] - 0.03) < 1e-12      # 张数 × ctVal
    # 无 ctVal → 用名义/标记价回推币数量
    fallback = map_position_row(row, ctval=None)
    assert fallback is not None
    assert abs(fallback["qty"] - 3.0) < 1e-9
    # 零仓过滤
    assert map_position_row({**row, "pos": "0"}, ctval=0.01) is None


def test_map_history_row() -> None:
    row = {
        "posId": "4136856969265639425", "instId": "ETH-USDT-SWAP", "posSide": "short",
        "realizedPnl": "81.42", "pnlRatio": "0.0129", "openAvgPx": "1673.7",
        "closeAvgPx": "1671.4", "closeAmount": "754.47", "ctVal": "0.1",
        "lever": "20", "cTime": "1795790345069", "uTime": "1795793743604",
        "closeType": "allClose",
    }
    mapped = map_history_row(row)
    assert mapped is not None
    assert mapped["external_id"] == "4136856969265639425"
    assert mapped["symbol"] == "ETH_USDT"
    assert mapped["side"] == "short"
    assert abs(mapped["qty"] - 75.447) < 1e-9     # closeAmount × ctVal
    assert mapped["close_type"] == "allClose"
    assert mapped["close_time"] is not None


def test_closed_seq_stable() -> None:
    assert _closed_seq("4136856969265639425") == 4136856969265639425
    assert _closed_seq("4136856969265639425") == _closed_seq("4136856969265639425")
    # 超 BIGINT 取后 18 位，跨轮稳定
    big = "99999999999999999999"
    assert _closed_seq(big) == int(big[-18:])


def test_first_poll_builds_baseline() -> None:
    r = FakeRedis()
    scraper = FakeOkxScraper([[pos("BTC_USDT", 2), pos("ETH_USDT", 5)]])
    events, has_close = run(_poll_trader(scraper, r, "UID"))
    assert events == []
    assert has_close is False
    assert r.store  # 已写基线 + 持仓缓存


def test_open_close_and_resize_events() -> None:
    r = FakeRedis()
    now_ms = int(time.time() * 1000)
    scraper = FakeOkxScraper([
        [pos("BTC_USDT", 2, notional=2000), pos("ETH_USDT", 5, notional=2000)],
        # ETH 消失（close）；BTC 从 2 → 3（add）；新增 SOL（open）
        [pos("BTC_USDT", 3, notional=3000), pos("SOL_USDT", 2, side="short", notional=1000)],
    ])
    run(_poll_trader(scraper, r, "UID"))
    events, has_close = run(_poll_trader(scraper, r, "UID"))
    by_key = {(e.symbol, e.action): e for e in events}
    assert has_close is True
    assert by_key[("ETH_USDT", "close")].side == "long"
    assert ("BTC_USDT", "add") in by_key
    assert by_key[("SOL_USDT", "open")].side == "short"
    assert abs(by_key[("SOL_USDT", "open")].percent - 0.25) < 1e-9  # 1000/4000
    assert now_ms > 0


def test_hedge_mode_sides_are_independent() -> None:
    """同一合约双向持仓：多空分开记账，空头平仓不应吞掉多头加仓。"""
    r = FakeRedis()
    scraper = FakeOkxScraper([
        [pos("BTC_USDT", 2, side="long", notional=2000), pos("BTC_USDT", 1, side="short", notional=1000)],
        [pos("BTC_USDT", 3, side="long", notional=3000)],
    ])
    run(_poll_trader(scraper, r, "UID"))
    events, has_close = run(_poll_trader(scraper, r, "UID"))
    actions = {(e.symbol, e.side, e.action) for e in events}
    assert ("BTC_USDT", "short", "close") in actions
    assert ("BTC_USDT", "long", "add") in actions
    assert has_close is True


def test_empty_snapshot_without_close_history_keeps_baseline() -> None:
    """空快照可能只是隐藏持仓：无新 allClose 不得产出平仓，也不清基线。"""
    r = FakeRedis()
    scraper = FakeOkxScraper(
        [[pos("BTC_USDT", 2)], []],
        history=[],  # 无平仓记录
    )
    run(_poll_trader(scraper, r, "UID"))
    events, has_close = run(_poll_trader(scraper, r, "UID"))
    assert events == []
    assert has_close is False
    assert scraper.history_calls == 1
    # 基线仍在（下一轮持仓恢复时不会误产出 open）
    scraper._positions = [[pos("BTC_USDT", 2)]]
    events, _ = run(_poll_trader(scraper, r, "UID"))
    assert events == []


def test_empty_snapshot_with_allclose_emits_close_once() -> None:
    r = FakeRedis()
    close_at = datetime.now(timezone.utc) + timedelta(seconds=5)
    history = [{
        "external_id": "1", "symbol": "BTC_USDT", "side": "long",
        "close_type": "allClose", "close_time": close_at,
    }]
    scraper = FakeOkxScraper([[pos("BTC_USDT", 2)], []], history=history)
    run(_poll_trader(scraper, r, "UID"))
    events, has_close = run(_poll_trader(scraper, r, "UID"))
    assert has_close is True
    assert [(e.symbol, e.action) for e in events] == [("BTC_USDT", "close")]
    # 同一平仓记录下一轮不重复产出（基线已移除该 symbol）
    events2, has_close2 = run(_poll_trader(scraper, r, "UID"))
    assert events2 == []
    assert has_close2 is False


def test_history_failure_does_not_clear_baseline() -> None:
    r = FakeRedis()
    scraper = FakeOkxScraper([[pos("BTC_USDT", 2)], []], history=None)
    run(_poll_trader(scraper, r, "UID"))
    events, _ = run(_poll_trader(scraper, r, "UID"))
    assert events == []
    scraper._positions = [[pos("BTC_USDT", 2)]]
    assert run(_poll_trader(scraper, r, "UID"))[0] == []
