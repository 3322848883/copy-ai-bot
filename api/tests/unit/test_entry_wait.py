# 「更优价等待入场」纯决策模块单元测试（不依赖 Redis/DB）
from __future__ import annotations

from api.services.copyengine.entry_wait import (
    EntryWaitConfig,
    decide_entry,
    is_abandon_price,
    is_fill_price,
)


def _cfg(**kw) -> EntryWaitConfig:
    base = dict(
        enabled=True,
        chase_tolerance_bps=20.0,
        wait_seconds=300.0,
        anchor_max_age_seconds=900.0,
        max_pullback_pct=3.0,
    )
    base.update(kw)
    return EntryWaitConfig(**base)


# ── 开关与参数 0 语义 ──
def test_disabled_returns_immediate():
    """功能关闭 → 即使价格劣化也立即入场。"""
    assert decide_entry(side="long", anchor=10000.0, market=10050.0, anchor_age_s=0, cfg=_cfg(enabled=False)) == "immediate"


def test_wait_seconds_zero_returns_immediate():
    """等待时长=0 → 不等待。"""
    assert decide_entry(side="long", anchor=10000.0, market=10050.0, anchor_age_s=0, cfg=_cfg(wait_seconds=0)) == "immediate"


def test_wait_seconds_negative_returns_immediate():
    assert decide_entry(side="short", anchor=10000.0, market=9950.0, anchor_age_s=0, cfg=_cfg(wait_seconds=-1)) == "immediate"


# ── 锚价/行情无效 ──
def test_missing_or_invalid_prices_return_immediate():
    assert decide_entry(side="long", anchor=None, market=10050.0, anchor_age_s=0, cfg=_cfg()) == "immediate"
    assert decide_entry(side="long", anchor=0.0, market=10050.0, anchor_age_s=0, cfg=_cfg()) == "immediate"
    assert decide_entry(side="long", anchor=10000.0, market=None, anchor_age_s=0, cfg=_cfg()) == "immediate"
    assert decide_entry(side="long", anchor=10000.0, market=0.0, anchor_age_s=0, cfg=_cfg()) == "immediate"
    assert decide_entry(side="long", anchor=-1.0, market=-1.0, anchor_age_s=0, cfg=_cfg()) == "immediate"


# ── 锚价时效 ──
def test_stale_anchor_returns_immediate():
    """锚价超时效 → 立即入场。"""
    assert decide_entry(side="long", anchor=10000.0, market=10050.0, anchor_age_s=901, cfg=_cfg()) == "immediate"


def test_anchor_age_exactly_limit_is_not_stale():
    assert decide_entry(side="long", anchor=10000.0, market=10050.0, anchor_age_s=900, cfg=_cfg()) == "wait"


def test_zero_anchor_max_age_means_unlimited():
    assert decide_entry(
        side="long", anchor=10000.0, market=10050.0, anchor_age_s=999999, cfg=_cfg(anchor_max_age_seconds=0)
    ) == "wait"


# ── 劣化容忍边界（做多） ──
def test_long_exactly_at_tolerance_returns_immediate():
    """恰好 20bps 劣化 → 不等待（严格大于才等待）。"""
    assert decide_entry(side="long", anchor=10000.0, market=10020.0, anchor_age_s=0, cfg=_cfg()) == "immediate"


def test_long_beyond_tolerance_returns_wait():
    assert decide_entry(side="long", anchor=10000.0, market=10020.5, anchor_age_s=0, cfg=_cfg()) == "wait"


def test_long_better_than_anchor_returns_immediate():
    assert decide_entry(side="long", anchor=10000.0, market=9990.0, anchor_age_s=0, cfg=_cfg()) == "immediate"


# ── 做多/做空对称 ──
def test_long_short_symmetry():
    # 做多劣化：市场价高于锚价
    assert decide_entry(side="long", anchor=10000.0, market=10010.0, anchor_age_s=0, cfg=_cfg()) == "immediate"
    assert decide_entry(side="long", anchor=10000.0, market=10030.0, anchor_age_s=0, cfg=_cfg()) == "wait"
    # 做空劣化：市场价低于锚价
    assert decide_entry(side="short", anchor=10000.0, market=9990.0, anchor_age_s=0, cfg=_cfg()) == "immediate"
    assert decide_entry(side="short", anchor=10000.0, market=9970.0, anchor_age_s=0, cfg=_cfg()) == "wait"


def test_side_is_case_insensitive():
    assert decide_entry(side="SHORT", anchor=10000.0, market=9970.0, anchor_age_s=0, cfg=_cfg()) == "wait"
    assert decide_entry(side="Long", anchor=10000.0, market=10030.0, anchor_age_s=0, cfg=_cfg()) == "wait"


# ── 容忍=0 语义 ──
def test_zero_tolerance_waits_on_any_degradation():
    assert decide_entry(side="long", anchor=10000.0, market=10000.1, anchor_age_s=0, cfg=_cfg(chase_tolerance_bps=0)) == "wait"
    assert decide_entry(side="short", anchor=10000.0, market=9999.9, anchor_age_s=0, cfg=_cfg(chase_tolerance_bps=0)) == "wait"


def test_zero_tolerance_equal_or_better_returns_immediate():
    assert decide_entry(side="long", anchor=10000.0, market=10000.0, anchor_age_s=0, cfg=_cfg(chase_tolerance_bps=0)) == "immediate"
    assert decide_entry(side="long", anchor=10000.0, market=9999.0, anchor_age_s=0, cfg=_cfg(chase_tolerance_bps=0)) == "immediate"
    assert decide_entry(side="short", anchor=10000.0, market=10000.0, anchor_age_s=0, cfg=_cfg(chase_tolerance_bps=0)) == "immediate"


# ── is_fill_price ──
def test_is_fill_price_long():
    assert is_fill_price("long", 100.0, 100.0) is True
    assert is_fill_price("long", 99.0, 100.0) is True
    assert is_fill_price("long", 100.1, 100.0) is False


def test_is_fill_price_short():
    assert is_fill_price("short", 100.0, 100.0) is True
    assert is_fill_price("short", 101.0, 100.0) is True
    assert is_fill_price("short", 99.9, 100.0) is False


def test_is_fill_price_case_insensitive():
    assert is_fill_price("LONG", 99.0, 100.0) is True
    assert is_fill_price("Short", 101.0, 100.0) is True


# ── is_abandon_price ──
def test_abandon_zero_means_unlimited():
    assert is_abandon_price("long", 1.0, 100.0, 0) is False
    assert is_abandon_price("short", 999.0, 100.0, 0) is False
    assert is_abandon_price("long", 1.0, 100.0, -3) is False


def test_abandon_long_boundary():
    # 反向 3%：P < 97 才放弃
    assert is_abandon_price("long", 96.0, 100.0, 3) is True
    assert is_abandon_price("long", 97.0, 100.0, 3) is False
    assert is_abandon_price("long", 98.0, 100.0, 3) is False


def test_abandon_short_boundary():
    # 反向 3%：P > 103 才放弃
    assert is_abandon_price("short", 104.0, 100.0, 3) is True
    assert is_abandon_price("short", 103.0, 100.0, 3) is False
    assert is_abandon_price("short", 102.0, 100.0, 3) is False
