# 更优价等待入场：入场前劣化判定（纯决策模块）。
# 本模块除 load_entry_wait_config 读取风控参数外，不访问数据库/网络/Redis。
from __future__ import annotations

from dataclasses import dataclass

from api.services.settings.service import risk_rule_bool, risk_rule_float


@dataclass(frozen=True)
class EntryWaitConfig:
    enabled: bool
    chase_tolerance_bps: float
    wait_seconds: float
    anchor_max_age_seconds: float
    max_pullback_pct: float


def load_entry_wait_config() -> EntryWaitConfig:
    """从后台风控规则读取「更优价等待入场」参数。"""
    return EntryWaitConfig(
        enabled=risk_rule_bool("entry_wait_enabled", False),
        chase_tolerance_bps=risk_rule_float("entry_chase_tolerance_bps", 20),
        wait_seconds=risk_rule_float("entry_wait_seconds", 300),
        anchor_max_age_seconds=risk_rule_float("entry_anchor_max_age_seconds", 900),
        max_pullback_pct=risk_rule_float("entry_max_pullback_pct", 3),
    )


def _is_short(side: str) -> bool:
    return str(side).strip().lower() == "short"


def decide_entry(
    *,
    side: str,
    anchor: float | None,
    market: float | None,
    anchor_age_s: float,
    cfg: EntryWaitConfig,
) -> str:
    """入场前决策：返回 "immediate"（立即 IOC）或 "wait"（等待更优价）。"""
    if not cfg.enabled:
        return "immediate"
    if cfg.wait_seconds <= 0:
        return "immediate"
    if anchor is None or anchor <= 0 or market is None or market <= 0:
        return "immediate"
    if cfg.anchor_max_age_seconds > 0 and anchor_age_s > cfg.anchor_max_age_seconds:
        return "immediate"

    if _is_short(side):
        degradation_bps = (anchor - market) / anchor * 10000
    else:
        degradation_bps = (market - anchor) / anchor * 10000
    return "wait" if degradation_bps > cfg.chase_tolerance_bps else "immediate"


def is_fill_price(side: str, market: float, target: float) -> bool:
    """等待期间是否达到成交价：做多 P<=A，做空 P>=A。"""
    if _is_short(side):
        return market >= target
    return market <= target


def is_abandon_price(side: str, market: float, anchor: float, max_pullback_pct: float) -> bool:
    """等待期间是否触发反向放弃：做多 P<A*(1-pct/100)，做空 P>A*(1+pct/100)。"""
    if max_pullback_pct <= 0:
        return False
    if _is_short(side):
        return market > anchor * (1 + max_pullback_pct / 100)
    return market < anchor * (1 - max_pullback_pct / 100)
