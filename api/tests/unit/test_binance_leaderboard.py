# 币安带单榜画像映射单测（单位/兜底口径）
from __future__ import annotations

import time

from api.workers.binance_leaderboard import _profile_values


def test_profile_values_percent_units() -> None:
    """榜单百分数原样落库（与 Gate 画像口径一致）。"""
    start_ms = int((time.time() - 10 * 86_400) * 1000)
    item30 = {"roi": 231.3, "winRate": 100.0, "mdd": 17.8, "startTime": start_ms}
    values = _profile_values(item30, {"roi": 55.5}, {"roi": 300.0})

    assert values["roi_30d"] == 231.3
    assert values["roi_7d"] == 55.5
    assert values["roi_90d"] == 300.0
    assert values["roi_all"] == 300.0
    assert values["win_rate_30d"] == 100.0
    assert values["win_rate_all"] == 100.0
    assert values["max_drawdown"] == 17.8
    assert values["trading_days"] == 10


def test_profile_values_missing_periods() -> None:
    """缺失周期/脏值兜底：不臆造数据，避免写入 NULL 或 500。"""
    values = _profile_values({"roi": 12, "winRate": "75", "mdd": None, "startTime": None})

    assert values["roi_7d"] == 0.0
    assert values["roi_90d"] == 0.0
    assert values["roi_all"] == 12
    assert values["win_rate_30d"] == 75.0
    assert values["max_drawdown"] == 0.0
    assert values["trading_days"] == 0
