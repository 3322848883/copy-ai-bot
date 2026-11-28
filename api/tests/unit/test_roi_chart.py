"""币安官方收益曲线解析单测。"""
from __future__ import annotations

from datetime import date

from api.services.scraper.adapters.binance import map_roi_chart


def test_map_empty_or_none() -> None:
    assert map_roi_chart(None) == []
    assert map_roi_chart({}) == []
    assert map_roi_chart({"data": None}) == []


def test_map_and_sort() -> None:
    payload = {
        "data": [
            {"value": 21.5, "dateTime": 1795564800000, "dataType": "ROI"},
            {"value": 4.05, "dateTime": 1795305600000, "dataType": "ROI"},
        ]
    }
    rows = map_roi_chart(payload)
    assert [r["roi_pct"] for r in rows] == [4.05, 21.5]
    assert rows[0]["date"] < rows[1]["date"]


def test_skip_invalid_rows() -> None:
    rows = map_roi_chart(
        {"data": [{"value": None, "dateTime": 1}, {"value": 1.0, "dateTime": 0}, {"value": 2.0}]}
    )
    assert rows == []


def test_negative_value_kept() -> None:
    rows = map_roi_chart({"data": [{"value": -41.07, "dateTime": 1793750400000}]})
    assert rows[0]["roi_pct"] == -41.07


def test_date_is_utc_date() -> None:
    rows = map_roi_chart({"data": [{"value": 1.0, "dateTime": 1795849200000}]})
    assert isinstance(rows[0]["date"], date)
