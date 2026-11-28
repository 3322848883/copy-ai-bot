"""收益曲线聚合（已平仓记录 → 逐日累计收益率）单测。"""
from __future__ import annotations

from datetime import date, datetime

from api.services.strategies.curve import build_curve_points


def test_empty_rows_returns_empty() -> None:
    assert build_curve_points([], 1000.0) == []


def test_zero_base_returns_empty() -> None:
    rows = [(datetime(2026, 1, 1, 10, 0), 10.0)]
    assert build_curve_points(rows, 0.0) == []
    assert build_curve_points(rows, -5.0) == []


def test_daily_accumulation() -> None:
    rows = [
        (datetime(2026, 1, 1, 10, 0), 10.0),
        (datetime(2026, 1, 1, 18, 0), 5.0),
        (datetime(2026, 1, 2, 9, 0), -3.0),
        (datetime(2026, 1, 3, 9, 0), 8.0),
    ]
    points = build_curve_points(rows, 1000.0)
    assert points == [
        (date(2026, 1, 1), 1.5),  # 15/1000
        (date(2026, 1, 2), 1.2),  # 12/1000
        (date(2026, 1, 3), 2.0),  # 20/1000
    ]


def test_none_profit_treated_as_zero() -> None:
    rows = [(datetime(2026, 1, 1, 10, 0), None), (datetime(2026, 1, 2, 10, 0), 20.0)]
    points = build_curve_points(rows, 1000.0)
    assert points == [(date(2026, 1, 1), 0.0), (date(2026, 1, 2), 2.0)]


def test_sorted_by_date() -> None:
    rows = [
        (datetime(2026, 1, 3, 10, 0), 30.0),
        (datetime(2026, 1, 1, 10, 0), 10.0),
    ]
    points = build_curve_points(rows, 1000.0)
    assert [p[0] for p in points] == [date(2026, 1, 1), date(2026, 1, 3)]
    assert [p[1] for p in points] == [1.0, 4.0]
