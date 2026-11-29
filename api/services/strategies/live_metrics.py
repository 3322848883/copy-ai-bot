"""实时收益指标：实时持仓 + 标记价 → 当前浮盈亏与实时收益率。

数据源（与详情页持仓同源，均为 Redis 缓存）：
  - Gate  `gate:leader:live_pos:{tid}`    → 含真实 margin（保证金）
  - 币安  `binance:leader:live_pos:{tid}` → 无 margin / 杠杆（公开接口不提供）
  - OKX   `okx:leader:live_pos:{tid}`     → 含 margin / 杠杆 / 名义价值

口径（不臆造）：
  - `unrealized_pnl_usdt` = Σ 未实现盈亏（真实值）
  - 收益率优先按保证金：`pnl / margin`（含杠杆的保证金收益率）
  - 保证金缺失（币安）退化为价格变动率：`pnl / notional`，并用 roi_basis 标注
  - 缓存超过新鲜度窗口 → stale=true（前端显示为「延迟」而非实时）
"""
from __future__ import annotations

import json
import time
from dataclasses import asdict, dataclass

LIVE_POS_TTL_S = 2400
# 交易所隔离：币安交易员用币安成本/行情，Gate 交易员用 Gate 成本/行情，OKX 用自身缓存
_EXCHANGES: tuple[str, ...] = ("gate", "binance", "okx")


@dataclass
class LiveMetrics:
    """一次实时收益快照。"""

    unrealized_pnl_usdt: float
    notional_usdt: float
    margin_usdt: float | None
    roi_pct: float | None
    roi_basis: str | None  # margin / notional
    positions_count: int
    source: str | None  # gate / binance
    as_of: int | None  # 缓存写入时间（epoch 秒）
    stale: bool = False

    def to_dict(self) -> dict:
        return asdict(self)


def _num(value) -> float | None:
    try:
        if value is None or value == "":
            return None
        return float(value)
    except (TypeError, ValueError):
        return None


def compute_live_metrics(
    positions: list[dict] | None,
    *,
    source: str | None = None,
    as_of: float | None = None,
    now: float | None = None,
    max_age_s: float = LIVE_POS_TTL_S,
) -> LiveMetrics | None:
    """持仓行 → 实时收益指标（纯函数，便于单测）。空持仓返回 None。"""
    if not positions:
        return None
    pnl = 0.0
    notional = 0.0
    margin = 0.0
    has_margin = False
    for row in positions:
        if not isinstance(row, dict):
            continue
        p = _num(row.get("unrealized_pnl"))
        if p is not None:
            pnl += p
        n = _num(row.get("notional_usdt"))
        if n is None:
            qty = _num(row.get("qty")) or 0.0
            mark = _num(row.get("mark_price")) or 0.0
            n = qty * mark
        notional += n or 0.0
        m = _num(row.get("margin_usdt"))
        if m is not None and m > 0:
            margin += m
            has_margin = True

    roi_pct: float | None = None
    basis: str | None = None
    if has_margin and margin > 0:
        roi_pct = round(pnl / margin * 100, 2)
        basis = "margin"
    elif notional > 0:
        roi_pct = round(pnl / notional * 100, 2)
        basis = "notional"

    ts_now = time.time() if now is None else now
    stale = bool(as_of is not None and (ts_now - float(as_of)) > max_age_s)
    return LiveMetrics(
        unrealized_pnl_usdt=round(pnl, 2),
        notional_usdt=round(notional, 2),
        margin_usdt=round(margin, 2) if has_margin else None,
        roi_pct=roi_pct,
        roi_basis=basis,
        positions_count=len([r for r in positions if isinstance(r, dict)]),
        source=source,
        as_of=int(as_of) if as_of is not None else None,
        stale=stale,
    )


def _parse(raw: str | None, source: str) -> LiveMetrics | None:
    if not raw:
        return None
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    return compute_live_metrics(data.get("positions"), source=source, as_of=data.get("ts"))


def compute_from_cost(
    cost_rows: list[dict] | None,
    prices: dict[str, float],
    *,
    source: str | None = None,
    as_of: float | None = None,
    now: float | None = None,
    max_age_s: float = LIVE_POS_TTL_S,
) -> LiveMetrics | None:
    """持仓成本（开仓价 + 数量）+ 行情最新价 → 实时收益（纯函数）。

    采集侧只需给出成本，价格由公开行情接口提供，
    因此收益计算不再依赖「抓取带单员实时持仓」。
    """
    rows: list[dict] = []
    for row in cost_rows or []:
        if not isinstance(row, dict):
            continue
        symbol = str(row.get("symbol") or "")
        size = _num(row.get("size"))
        avg = _num(row.get("avg_price"))
        mark = _num(prices.get(symbol))
        if not symbol or not size or not avg or not mark:
            continue
        sign = -1.0 if str(row.get("side") or "").lower() == "short" else 1.0
        rows.append(
            {
                "symbol": symbol,
                "unrealized_pnl": (mark - avg) * size * sign,
                "notional_usdt": size * mark,
                "margin_usdt": row.get("margin_usdt"),
            }
        )
    return compute_live_metrics(rows, source=source, as_of=as_of, now=now, max_age_s=max_age_s)


def _parse_cost(raw: str | None, exchange: str) -> tuple[list[dict], float | None] | None:
    if not raw:
        return None
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    positions = data.get("positions")
    if not isinstance(positions, list) or not positions:
        return None
    return positions, data.get("ts")


async def _redis():
    import redis.asyncio as aioredis

    from api.core.config import get_settings

    return aioredis.from_url(get_settings().redis_url, decode_responses=True)


async def read_live_metrics(trader_id: str, exchange: str | None = None) -> LiveMetrics | None:
    """单交易员实时收益：优先「成本 + 公共行情」，回退旧 live_pos 缓存。

    exchange 指定时只读该交易所的数据与行情源（币安交易员用币安行情，
    Gate 交易员用 Gate 行情），避免两所 ID 空间/符号混用导致错配。
    """
    exchanges = (exchange,) if exchange in _EXCHANGES else _EXCHANGES
    try:
        r = await _redis()
        try:
            cost_raws = {ex: await r.get(f"{ex}:leader:cost:{trader_id}") for ex in exchanges}
            pos_raws = {ex: await r.get(f"{ex}:leader:live_pos:{trader_id}") for ex in exchanges}
        finally:
            await r.aclose()
    except Exception:  # noqa: BLE001 缓存不可用不阻断页面
        return None

    for ex in exchanges:
        parsed = _parse_cost(cost_raws.get(ex), ex)
        if parsed is None:
            continue
        cost_rows, ts = parsed
        from api.services.market.prices import get_prices

        prices = await get_prices([str(p.get("symbol") or "") for p in cost_rows], ex)
        metrics = compute_from_cost(cost_rows, prices, source=ex, as_of=ts)
        if metrics is not None:
            return metrics

    for ex in exchanges:
        metrics = _parse(pos_raws.get(ex), ex)
        if metrics is not None:
            return metrics
    return None



async def read_live_metrics_bulk(
    items: list[tuple[str, str | None]] | list[str],
) -> dict[str, LiveMetrics]:
    """批量读取（广场卡片用）：成本缓存优先（用对应交易所行情现算），回退 live_pos。"""
    pairs: list[tuple[str, str | None]] = []
    for item in items:
        if isinstance(item, str):
            pairs.append((str(item), None))
        else:
            tid, ex = item
            if tid:
                pairs.append((str(tid), ex if ex in _EXCHANGES else None))
    if not pairs:
        return {}

    reqs: list[tuple[str, str]] = []  # (trader_id, exchange)
    for tid, ex in pairs:
        for e in ((ex,) if ex else _EXCHANGES):
            reqs.append((tid, e))
    try:
        r = await _redis()
        try:
            cost_vals = await r.mget([f"{e}:leader:cost:{t}" for t, e in reqs])
            pos_vals = await r.mget([f"{e}:leader:live_pos:{t}" for t, e in reqs])
        finally:
            await r.aclose()
    except Exception:  # noqa: BLE001
        return {}

    costs: dict[str, tuple[str, list[dict], float | None]] = {}
    poss: dict[str, LiveMetrics] = {}
    for (tid, ex), c_raw, p_raw in zip(reqs, cost_vals, pos_vals):
        if tid in costs or tid in poss:
            continue
        parsed = _parse_cost(c_raw, ex)
        if parsed is not None:
            costs[tid] = (ex, parsed[0], parsed[1])
            continue
        metrics = _parse(p_raw, ex)
        if metrics is not None:
            poss[tid] = metrics

    price_map: dict[str, dict[str, float]] = {}
    if costs:
        from api.services.market.prices import get_prices

        for exchange in _EXCHANGES:
            symbols = sorted(
                {
                    str(p.get("symbol") or "")
                    for ex, rows, _ts in costs.values()
                    if ex == exchange
                    for p in rows
                    if p.get("symbol")
                }
            )
            if symbols:
                price_map[exchange] = await get_prices(symbols, exchange)

    out: dict[str, LiveMetrics] = {}
    for tid, (exchange, rows, ts) in costs.items():
        metrics = compute_from_cost(rows, price_map.get(exchange, {}), source=exchange, as_of=ts)
        if metrics is not None:
            out[tid] = metrics
    for tid, metrics in poss.items():
        out.setdefault(tid, metrics)
    return out
