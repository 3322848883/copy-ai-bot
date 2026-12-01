"""币安跟单（Lead Trader）公开数据采集适配器。

数据来源（匿名可访问，无需登录）：
  - 持仓: GET  /bapi/futures/v1/friendly/future/copy-trade/lead-data/positions?portfolioId={id}
  - 画像: GET  /bapi/futures/v1/friendly/future/copy-trade/lead-portfolio/detail?portfolioId={id}
  - 成交: POST /bapi/futures/v1/friendly/future/copy-trade/lead-portfolio/order-history
          body={portfolioId, pageNumber:1, pageSize:50} → {total, list}

鉴权：受 AWS WAF 保护——首次访问返回 202 + x-amzn-waf-action:challenge，
浏览器内 challenge.js 解题后种 awswaf cookie。auto 模式直连遇 challenge 自动降级
浏览器（页面内 fetch，过一次 WAF 后单请求 ~200ms，整页导航需 13~20s）。

约束（实测）：
  - 相邻请求间隔必须 ≥2s，否则 code=11012005；由 throttle() 统一节流
  - order-history 单页上限 50 笔（pageSize≤50），pageNumber 可翻页回补（≤10 页），
    靠高频轮询 + 游标增量；窗口被截断（跨轮成交 >500 笔）时告警并计数 gap
  - 币安无公开榜单接口，fetch_leaders 返回空；portfolioId 由后台人工导入

信号采用「成交驱动」：操作记录逐笔推导持仓变化，产出 open/add/reduce/close，
避免快照差分漏掉两次轮询之间的瞬时开平；冷启动以 positions 快照建底，不发历史信号。
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any
from urllib.parse import quote

import httpx

from api.core.config import get_settings

logger = logging.getLogger("signal-saas.scraper.binance")

BASE = "https://www.binance.com"
FAPI_BASE = "https://fapi.binance.com"
# ★ 美区 IP 直连 fapi 返回 451，标记价格回落 Gate 同名合约行情
GATE_TICKERS_URL = "https://api.gateio.ws/api/v4/futures/usdt/tickers"
# 命中 451 后 5 分钟内跳过 fapi，直接走 Gate 兜底（省一次请求与日志）
_fapi_blocked_until = 0.0
FAPI_BLOCK_COOLDOWN_S = 300
POSITIONS_PATH = "/bapi/futures/v1/friendly/future/copy-trade/lead-data/positions"
DETAIL_PATH = "/bapi/futures/v1/friendly/future/copy-trade/lead-portfolio/detail"
ORDER_HISTORY_PATH = "/bapi/futures/v1/friendly/future/copy-trade/lead-portfolio/order-history"
POSITION_HISTORY_PATH = "/bapi/futures/v1/friendly/future/copy-trade/lead-portfolio/position-history"
# ★ 官方收益曲线（2026-11-28 抓包确认，public 接口，直连可用无需浏览器）：
#   GET chart-data?dataType=ROI&portfolioId={id}&timeRange=90D|180D → [{value, dateTime}]
#   value 为累计收益率百分数（官方口径，含资金进出后的净值曲线），180D 为最长有效范围
ROI_CHART_PATH = "/bapi/futures/v1/public/future/copy-trade/lead-portfolio/chart-data"

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)
# 匿名请求 csrftoken 占位（页面匿名请求同款，md5('')）
CSRF_PLACEHOLDER = "d41d8cd98f00b204e9800998ecf8427e"
# 零仓清洗阈值：|positionAmount| < 1e-9 视为已平仓
SIZE_EPSILON = 1e-9
# ★ 成交翻页：pageSize 上限 50，最多回补 10 页（500 笔）；正常轮次只取第 1 页，
#   仅当本页最早成交仍 >= 游标时间（窗口可能被截断）才继续往前翻。
ORDER_PAGE_SIZE = 50
MAX_ORDER_PAGES = 10
# ★ 采集状态（游标 + 推导持仓簿）与监控计数持久化键：重启后恢复，避免窗口外成交丢失
FEED_STATE_KEY = "binance:feed:state:{trader_id}"
FEED_STATS_KEY = "binance:feed:stats:{trader_id}"
FEED_STATE_TTL_S = 7 * 24 * 3600
# 健康探测成功后缓存时长（浏览器探测=整页加载，避免每轮重复付费）
HEALTH_CACHE_S = 5 * 60


# ───────────────────────── 原始数据结构 ─────────────────────────


@dataclass
class BinanceRawPosition:
    """positions 接口单行（已清洗零仓）。"""

    symbol: str                       # BTCUSDT（未转统一下划线格式）
    side: str                         # long / short
    size: float                       # 绝对值
    entry_price: float
    mark_price: float
    leverage: int
    unrealized_profit: float
    raw: dict = field(default_factory=dict)


@dataclass
class BinanceRawOrder:
    """order-history 单笔成交。"""

    order_id: str
    symbol: str                       # BTCUSDT
    side: str                         # BUY / SELL
    position_side: str                # LONG / SHORT / BOTH
    qty: float                        # executedQty
    price: float                      # avgPrice
    order_time: int                   # 毫秒时间戳
    total_pnl: float = 0.0
    raw: dict = field(default_factory=dict)


@dataclass
class BinanceEffect:
    """成交推导出的持仓变化（一次开/加/减/平）。"""

    symbol: str
    side: str                         # long / short
    action: str                       # open / add / reduce / close
    qty: float
    price: float
    at: datetime
    # ★ 减仓比例：reduce = qty/减仓前持仓，close = 1.0；open/add 为 None。
    #   此前 reduce 信号无比例，跟单侧固定按 50% 减仓，与带单员实际操作不符。
    percent: float | None = None


@dataclass
class BinanceCursor:
    """成交游标：已处理到的最新成交时间 + 同毫秒去重键。"""

    last_order_time: int = 0
    seen: set[str] = field(default_factory=set)


@dataclass
class BinanceRawClosedPosition:
    """position-history 单条已平仓记录（含完整生命周期）。"""

    position_id: str
    symbol: str                       # 统一符号 BTC_USDT
    side: str                         # long / short
    opened_at: datetime
    closed_at: datetime
    avg_cost: float
    avg_close: float
    closing_pnl: float
    roi: float                        # 小数（0.094 = 9.4%）
    leverage: int
    max_open_interest: float
    closed_volume: float
    status: str
    raw: dict = field(default_factory=dict)


@dataclass
class DerivedBookPosition:
    """由成交流水推导出的持仓（不含标记价）。"""

    side: str
    size: float
    avg_price: float
    last_trade_at: int


# ───────────────────────── 纯函数（可单测） ─────────────────────────


def binance_symbol_to_unified(symbol: str) -> str:
    """BTCUSDT → BTC_USDT（与主项目统一符号契约一致；已带下划线则原样返回）。"""
    if "_" in symbol:
        return symbol
    for quote in ("USDT", "BUSD", "USDC", "FDUSD", "USD"):
        if symbol.endswith(quote) and len(symbol) > len(quote):
            return f"{symbol[: -len(quote)]}_{quote}"
    return symbol


def _to_float(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def map_positions(items: list[dict] | None) -> list[BinanceRawPosition]:
    """positions → 清洗后的持仓列表。

    - 过滤 |positionAmount| < 1e-9 的零仓残留（视为已平仓）
    - positionSide=BOTH 时按 positionAmount 符号判方向（负=short）
    """
    out: list[BinanceRawPosition] = []
    for item in items or []:
        symbol = str(item.get("symbol") or "")
        amount = _to_float(item.get("positionAmount"))
        if not symbol or abs(amount) < SIZE_EPSILON:
            continue
        position_side = str(item.get("positionSide") or "BOTH").upper()
        if position_side in ("LONG", "SHORT"):
            side = position_side.lower()
        else:
            side = "short" if amount < 0 else "long"
        out.append(
            BinanceRawPosition(
                symbol=binance_symbol_to_unified(symbol),
                side=side,
                size=abs(amount),
                entry_price=_to_float(item.get("entryPrice")),
                mark_price=_to_float(item.get("markPrice")),
                leverage=max(1, int(round(_to_float(item.get("leverage"), 1)))),
                unrealized_profit=_to_float(item.get("unrealizedProfit")),
                raw=item,
            )
        )
    return out


def map_order(item: dict) -> BinanceRawOrder:
    """order-history 单行 → 统一结构。"""
    return BinanceRawOrder(
        order_id=str(item.get("orderId") or item.get("id") or ""),
        symbol=str(item.get("symbol") or ""),
        side=str(item.get("side") or "").upper(),
        position_side=str(item.get("positionSide") or "BOTH").upper(),
        qty=abs(_to_float(item.get("executedQty"))),
        price=_to_float(item.get("avgPrice")),
        order_time=int(_to_float(item.get("orderTime"))),
        total_pnl=_to_float(item.get("totalPnl")),
        raw=item,
    )


def _ms_to_dt(ms: int | float) -> datetime:
    return datetime.fromtimestamp(float(ms) / 1000, tz=timezone.utc)


def map_closed_position(item: dict) -> BinanceRawClosedPosition | None:
    """position-history 单行 → 已平仓结构；未平仓/异常行返回 None。"""
    closed_ms = _to_float(item.get("closed"))
    position_id = str(item.get("positionId") or item.get("id") or "")
    if not position_id or closed_ms <= 0:
        return None
    side = str(item.get("side") or "").lower()
    if side not in ("long", "short"):
        return None
    return BinanceRawClosedPosition(
        position_id=position_id,
        symbol=binance_symbol_to_unified(str(item.get("symbol") or "")),
        side=side,
        opened_at=_ms_to_dt(_to_float(item.get("opened"), closed_ms)),
        closed_at=_ms_to_dt(closed_ms),
        avg_cost=_to_float(item.get("avgCost")),
        avg_close=_to_float(item.get("avgClosePrice")),
        closing_pnl=_to_float(item.get("closingPnl")),
        roi=_to_float(item.get("roi")),
        leverage=max(1, int(round(_to_float(item.get("leverage"), 1)))),
        max_open_interest=_to_float(item.get("maxOpenInterest")),
        closed_volume=_to_float(item.get("closedVolume")),
        status=str(item.get("status") or ""),
        raw=item,
    )


def map_roi_chart(payload: dict | None) -> list[dict]:
    """官方收益曲线 → [{date, roi_pct}]（按日期升序）。

    payload: {"data": [{"value": 179.75, "dateTime": 1795..., "dataType": "ROI"}]}
    value 已是百分数（179.75 = +179.75%），不做二次换算。
    """
    rows = (payload or {}).get("data") or []
    out: list[dict] = []
    for row in rows:
        try:
            ts = int(row.get("dateTime") or 0)
            value = float(row.get("value"))
        except (TypeError, ValueError):
            continue
        if ts <= 0:
            continue
        out.append({"date": _ms_to_dt(ts).date(), "roi_pct": round(value, 4)})
    out.sort(key=lambda r: r["date"])
    return out


def build_profile_from_closed(
    positions: list[BinanceRawClosedPosition],
    aum: float = 0.0,
    sharpe: float = 0.0,
) -> dict:
    """由已平仓记录聚合画像指标（币安 detail 不提供胜率/回撤）。

    口径说明：
      - 胜率 = closingPnl > 0 的仓位占比；30d 窗口按平仓时间
      - ROI = 窗口盈亏 / 保证金余额(aum)；aum 缺失时 ROI 记 0（不臆造）
      - 最大回撤 = 权益曲线(aum + 累计盈亏)的峰值回撤比，0~1
      - trading_days = 有平仓动作的自然日数
    """
    from datetime import timedelta

    now = datetime.now(timezone.utc)
    ordered = sorted(positions, key=lambda p: p.closed_at)
    total_pnl = sum(p.closing_pnl for p in ordered)
    wins = sum(1 for p in ordered if p.closing_pnl > 0)
    win_rate_all = wins / len(ordered) if ordered else 0.0
    last30 = [p for p in ordered if p.closed_at >= now - timedelta(days=30)]
    win_rate_30d = (
        sum(1 for p in last30 if p.closing_pnl > 0) / len(last30) if last30 else 0.0
    )
    trading_days = len({p.closed_at.date() for p in ordered})

    def window_pnl(days: int) -> float:
        cutoff = now - timedelta(days=days)
        return sum(p.closing_pnl for p in ordered if p.closed_at >= cutoff)

    base = aum if aum > 0 else 0.0
    equity_base = base if base > 0 else max(1.0, abs(total_pnl))
    peak = equity_base
    cum = 0.0
    max_dd = 0.0
    for p in ordered:
        cum += p.closing_pnl
        equity = equity_base + cum
        peak = max(peak, equity)
        if peak > 0:
            max_dd = max(max_dd, (peak - equity) / peak)

    return {
        "roi_7d": (window_pnl(7) / base) if base else 0.0,
        "roi_30d": (window_pnl(30) / base) if base else 0.0,
        "roi_90d": (window_pnl(90) / base) if base else 0.0,
        "roi_all": (total_pnl / base) if base else 0.0,
        "win_rate_all": win_rate_all,
        "win_rate_30d": win_rate_30d,
        "max_drawdown": max_dd,
        "trading_days": trading_days,
        "pnl": total_pnl,
        "aum": aum,
        "sharpe": sharpe,
        "closed_count": len(ordered),
    }


def order_key(order: BinanceRawOrder) -> str:
    """成交去重键：orderId 缺失时退化为 时间+方向+数量。"""
    if order.order_id:
        return f"{order.order_id}:{order.order_time}"
    return f"{order.order_time}:{order.symbol}:{order.side}:{order.qty:.12g}"


def prime_cursor(orders: list[BinanceRawOrder], cursor: BinanceCursor | None = None) -> BinanceCursor:
    """冷启动定位游标：取最新成交时间，并把窗口内成交全部标记已处理。"""
    cursor = cursor or BinanceCursor()
    for order in orders:
        cursor.last_order_time = max(cursor.last_order_time, order.order_time)
        cursor.seen.add(order_key(order))
    cursor.seen = set(list(cursor.seen)[-500:])
    return cursor


def extract_new_orders(
    orders: list[BinanceRawOrder], cursor: BinanceCursor, max_seen: int = 500
) -> list[BinanceRawOrder]:
    """从最新 50 笔窗口中取出游标之后的新成交（时间升序）。

    仅处理 order_time >= 游标时间的成交；游标之前的历史成交一律跳过，
    防止服务重启后把窗口内旧成交重放成信号。
    """
    fresh: list[BinanceRawOrder] = []
    for order in sorted(orders, key=lambda o: (o.order_time, o.order_id)):
        if order.order_time < cursor.last_order_time:
            continue
        key = order_key(order)
        if key in cursor.seen:
            continue
        fresh.append(order)
    for order in fresh:
        cursor.last_order_time = max(cursor.last_order_time, order.order_time)
        cursor.seen.add(order_key(order))
    if len(cursor.seen) > max_seen:
        cursor.seen = set(list(cursor.seen)[-max_seen:])
    return fresh


def should_fetch_next_page(
    page: int,
    page_orders: list[BinanceRawOrder],
    cursor: BinanceCursor,
    page_size: int = ORDER_PAGE_SIZE,
    max_pages: int = MAX_ORDER_PAGES,
) -> bool:
    """是否继续翻下一页成交（纯函数，便于单测）。

    停止条件（任一命中即停）：
      - 已到最大页数（max_pages）；
      - 本页不足 page_size 笔（已到历史末尾）；
      - 本页最早成交时间 < 游标时间（本页已覆盖游标之前，继续翻无新意）。
    本页最早成交仍 >= 游标时间说明窗口可能被截断，需要继续往前翻。
    """
    if page >= max_pages:
        return False
    if len(page_orders) < page_size:
        return False
    earliest = min((o.order_time for o in page_orders), default=0)
    return earliest >= cursor.last_order_time


def book_from_positions(
    positions: list[BinanceRawPosition], at_ms: int | None = None
) -> dict[str, DerivedBookPosition]:
    """快照 → 推导持仓簿（冷启动基线）。"""
    ts = at_ms or int(time.time() * 1000)
    return {
        p.symbol: DerivedBookPosition(
            side=p.side, size=p.size, avg_price=p.entry_price, last_trade_at=ts
        )
        for p in positions
    }


def apply_order(
    book: dict[str, DerivedBookPosition], order: BinanceRawOrder
) -> BinanceEffect | None:
    """把一笔成交应用到持仓簿，返回产生的持仓变化。

    方向判定：positionSide=LONG/SHORT 直接决定；BOTH 时按成交方向与现有持仓判断
    （BUY 默认开多；若已持空仓则为平空，反之同理）。
    超量平仓视为平掉窗口外仓位并清零，不反向开仓。
    """
    symbol = binance_symbol_to_unified(order.symbol)
    if order.qty <= 0:
        return None
    existing = book.get(symbol)
    ps = order.position_side

    if ps == "LONG":
        side, opening = "long", order.side == "BUY"
    elif ps == "SHORT":
        side, opening = "short", order.side == "SELL"
    elif order.side == "BUY":
        if existing is not None and existing.side == "short":
            side, opening = "short", False
        else:
            side, opening = "long", True
    else:
        if existing is not None and existing.side == "long":
            side, opening = "long", False
        else:
            side, opening = "short", True

    at = datetime.fromtimestamp(order.order_time / 1000, tz=timezone.utc)

    if opening:
        if existing is not None and existing.side != side:
            # 反向开仓需要先平旧仓；成交窗口不足以还原，直接忽略防误反手
            logger.warning("binance: 忽略反向开仓 %s %s→%s", symbol, existing.side, side)
            return None
        if existing is not None:
            total = existing.size + order.qty
            avg = (
                (existing.avg_price * existing.size + order.price * order.qty) / total
                if total > 0
                else order.price
            )
            existing.size = total
            existing.avg_price = avg
            existing.last_trade_at = order.order_time
            action = "add"
        else:
            book[symbol] = DerivedBookPosition(
                side=side, size=order.qty, avg_price=order.price, last_trade_at=order.order_time
            )
            action = "open"
        return BinanceEffect(symbol, side, action, order.qty, order.price, at)

    # 平仓/减仓
    if existing is None or existing.side != side:
        # 窗口外仓位已不可见：无持仓可平，忽略
        return None
    qty = min(order.qty, existing.size)
    if qty <= 0:
        return None
    size_before = existing.size
    existing.size -= qty
    existing.last_trade_at = order.order_time
    if existing.size <= SIZE_EPSILON:
        book.pop(symbol, None)
        action = "close"
    else:
        action = "reduce"
    ratio = 1.0 if action == "close" else min(qty / size_before, 1.0)
    return BinanceEffect(symbol, side, action, qty, order.price, at, percent=ratio)


def replay_orders(
    orders: list[BinanceRawOrder], book: dict[str, DerivedBookPosition] | None = None
) -> dict[str, DerivedBookPosition]:
    """按时间顺序回放一段成交，重建持仓簿（不产出信号）。

    用途：冷启动时 positions 快照可能对代币化股票等返回空（盲区），
    若直接以空簿起跑，后续平仓会因“无持仓可平”被忽略。先用窗口内成交重建，
    再用快照校准（快照有记录的标的以快照为准）。
    """
    book = book if book is not None else {}
    for order in sorted(orders, key=lambda o: (o.order_time, o.order_id)):
        apply_order(book, order)
    return book


def calibrate_with_positions(
    book: dict[str, DerivedBookPosition],
    positions: list[BinanceRawPosition],
) -> None:
    """快照校准：有仓标的以快照为准；快照无记录的推导仓保留（币安对部分标的存在盲区）。

    ★ 快照整体为空时不清理推导仓：无法区分“真的空仓”与“接口盲区”，
      清理会导致盲区标的后续平仓信号丢失（实测熬鹰资本 positions 恒为 0）。
    """
    now_ms = int(time.time() * 1000)
    for p in positions:
        cur = book.get(p.symbol)
        if cur is None or abs(cur.size - p.size) > 1e-6 or cur.side != p.side:
            book[p.symbol] = DerivedBookPosition(
                side=p.side,
                size=p.size,
                avg_price=cur.avg_price if cur else p.entry_price,
                last_trade_at=now_ms,
            )


def serialize_feed_state(
    cursor: BinanceCursor, book: dict[str, DerivedBookPosition]
) -> dict[str, Any]:
    """游标 + 推导持仓簿 → 可 JSON 化的状态（Redis 持久化用）。"""
    return {
        "cursor": {
            "last_order_time": int(cursor.last_order_time or 0),
            "seen": list(cursor.seen)[-500:],
        },
        "book": {
            str(symbol): {
                "side": str(pos.side),
                "size": float(pos.size),
                "avg_price": float(pos.avg_price),
                "last_trade_at": int(pos.last_trade_at or 0),
            }
            for symbol, pos in book.items()
        },
    }


def deserialize_feed_state(
    state: dict | None,
) -> tuple[BinanceCursor, dict[str, DerivedBookPosition]]:
    """状态 JSON → (游标, 推导持仓簿)；脏数据按空值容错，不抛异常。"""
    payload = state if isinstance(state, dict) else {}
    raw_cursor = payload.get("cursor") or {}
    cursor = BinanceCursor(
        last_order_time=int(_to_float(raw_cursor.get("last_order_time"))),
        seen={str(key) for key in (raw_cursor.get("seen") or []) if str(key)},
    )
    book: dict[str, DerivedBookPosition] = {}
    for symbol, raw in (payload.get("book") or {}).items():
        if not isinstance(raw, dict):
            continue
        size = _to_float(raw.get("size"))
        if not symbol or size <= SIZE_EPSILON:
            continue
        book[str(symbol)] = DerivedBookPosition(
            side=str(raw.get("side") or "long"),
            size=abs(size),
            avg_price=_to_float(raw.get("avg_price")),
            last_trade_at=int(_to_float(raw.get("last_trade_at"))),
        )
    return cursor, book


# ───────────────────────── 采集器 ─────────────────────────


@dataclass
class _DirectResult:
    status: int
    content_type: str
    body: str


class BinanceScraper:
    """币安公开数据采集（httpx 直连优先 + Playwright 浏览器兜底）。"""

    def __init__(
        self,
        mode: str | None = None,
        proxy: str | None = None,
        data_dir: str | None = None,
    ) -> None:
        settings = get_settings()
        self.mode = (mode or settings.binance_collect_mode or "auto").lower()
        self.proxy = proxy if proxy is not None else settings.binance_proxy_url
        self.locale = settings.binance_locale or "zh-CN"
        # 浏览器代理：币安专用代理优先，未配则复用全局浏览器代理
        self.browser_proxy = self.proxy or settings.browser_proxy_url
        self.min_gap_ms = max(0, settings.binance_min_request_gap_ms)
        self.probe_leader_id = settings.binance_probe_leader_id
        self.data_dir = data_dir
        self._client: httpx.AsyncClient | None = None
        self._playwright = None
        self._browser = None
        self._context = None
        self._page = None
        self._waf_ready = False
        self._page_lock = asyncio.Lock()
        self._throttle_lock = asyncio.Lock()
        self._last_request_at = 0.0
        self._last_error: str | None = None
        self._healthy_at: float | None = None

    # ── 直连 ──
    def _headers(self, portfolio_id: str) -> dict[str, str]:
        return {
            "User-Agent": UA,
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": f"{self.locale},zh;q=0.9,en;q=0.8",
            "clienttype": "web",
            "csrftoken": CSRF_PLACEHOLDER,
            "lang": self.locale,
            "bnc-uuid": str(uuid.uuid4()),
            "Referer": f"{BASE}/{self.locale}/copy-trading/lead-details/{portfolio_id}",
        }

    async def _http(self) -> httpx.AsyncClient:
        if self._client is None:
            kwargs: dict[str, Any] = {"timeout": httpx.Timeout(20.0)}
            if self.proxy:
                kwargs["proxy"] = self.proxy
            self._client = httpx.AsyncClient(**kwargs)
        return self._client

    async def _direct(
        self, path: str, portfolio_id: str, method: str = "GET", body: dict | None = None
    ) -> _DirectResult:
        client = await self._http()
        url = f"{BASE}{path}"
        if method == "GET":
            resp = await client.get(url, params={"portfolioId": portfolio_id}, headers=self._headers(portfolio_id))
        else:
            resp = await client.request(method, url, json=body, headers=self._headers(portfolio_id))
        return _DirectResult(
            status=resp.status_code,
            content_type=resp.headers.get("content-type", ""),
            body=resp.text,
        )

    @staticmethod
    def _is_waf_challenge(result: _DirectResult) -> bool:
        return (
            result.status == 202
            or "text/html" in result.content_type.lower()
            or "awswaf" in result.body[:4096].lower()
        )

    @staticmethod
    def _parse_envelope(body: str) -> Any:
        data = json.loads(body)
        if not isinstance(data, dict):
            raise ValueError("响应非对象")
        if data.get("code") != "000000" or data.get("success") is False:
            raise ValueError(f"binance bapi code={data.get('code')} {data.get('message') or ''}".strip())
        return data.get("data")

    async def _throttle(self) -> None:
        """全局限流：相邻请求间隔 ≥ binance_min_request_gap_ms。"""
        async with self._throttle_lock:
            wait_s = (self.min_gap_ms / 1000.0) - (time.monotonic() - self._last_request_at)
            if wait_s > 0:
                await asyncio.sleep(wait_s)
            self._last_request_at = time.monotonic()

    # ── 浏览器兜底 ──
    async def _ensure_browser(self) -> None:
        if self._page is not None and not self._page.is_closed():
            return
        from playwright.async_api import async_playwright

        settings = get_settings()
        self._playwright = await async_playwright().start()
        launch_kwargs: dict[str, Any] = {
            "headless": True,
            "args": ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
        }
        if settings.binance_browser_path:
            launch_kwargs["executable_path"] = settings.binance_browser_path
        else:
            launch_kwargs["channel"] = "chrome"
        if self.browser_proxy:
            launch_kwargs["proxy"] = {"server": self.browser_proxy}
        try:
            self._browser = await self._playwright.chromium.launch(**launch_kwargs)
        except Exception as exc:  # noqa: BLE001 系统 Chrome 缺失 → 内置 chromium
            logger.warning("binance scraper: chrome 启动失败(%s)，回退内置 chromium", exc)
            launch_kwargs.pop("channel", None)
            launch_kwargs.pop("executable_path", None)
            self._browser = await self._playwright.chromium.launch(**launch_kwargs)
        self._context = await self._browser.new_context(
            user_agent=UA,
            locale=self.locale,
            viewport={"width": 1440, "height": 900},
            extra_http_headers={"Accept-Language": f"{self.locale},zh;q=0.9,en;q=0.8"},
        )
        self._page = await self._context.new_page()
        self._waf_ready = False

    async def _ensure_waf_page(self, portfolio_id: str) -> Any:
        await self._ensure_browser()
        page = self._page
        if self._waf_ready:
            return page
        pid = portfolio_id or self.probe_leader_id
        try:
            await page.goto(
                f"{BASE}/{self.locale}/copy-trading/lead-details/{pid}",
                wait_until="domcontentloaded",
                timeout=45_000,
            )
        except Exception as exc:  # noqa: BLE001 导航失败仍允许尝试页面 fetch
            logger.warning("binance scraper: WAF 页导航失败 %s", exc)
        self._waf_ready = True
        return page

    async def _page_fetch(
        self, path: str, portfolio_id: str, method: str = "GET", body: dict | None = None
    ) -> Any:
        """页面内 fetch：通过 WAF 后单请求 ~200ms，WAF cookie 随会话复用。"""
        await self._throttle()
        url = f"{BASE}{path}"
        if method == "GET":
            # ★ 页面 fetch 不会自动拼 query（直连模式由 httpx params 处理），
            #   漏掉 portfolioId 会被 bapi 判为 code=000002 illegal parameter。
            url += f"?portfolioId={quote(portfolio_id, safe='')}"
        async with self._page_lock:
            page = await self._ensure_waf_page(portfolio_id)
            result = await page.evaluate(
                """async ({ url, method, body }) => {
                    const init = {
                        method,
                        credentials: 'include',
                        headers: { 'Accept': 'application/json, text/plain, */*',
                                   'Content-Type': 'application/json' },
                    };
                    if (body) init.body = JSON.stringify(body);
                    const res = await fetch(url, init);
                    const text = await res.text();
                    let json = null;
                    try { json = JSON.parse(text); } catch (e) {}
                    return { status: res.status, json, text: text.slice(0, 200) };
                }""",
                {"url": url, "method": method, "body": body},
            )
        if not result.get("json"):
            self._waf_ready = False
            raise RuntimeError(f"WAF 拦截（HTTP {result.get('status')}）: {str(result.get('text'))[:80]}")
        payload = result["json"]
        if payload.get("code") != "000000" or payload.get("success") is False:
            raise RuntimeError(
                f"binance bapi code={payload.get('code')} {payload.get('message') or ''}".strip()
            )
        return payload.get("data")

    # ── 统一取数 ──
    async def _fetch(
        self, portfolio_id: str, path: str, method: str = "GET", body: dict | None = None
    ) -> Any:
        if self.mode != "browser":
            for attempt in range(2):
                try:
                    await self._throttle()
                    direct = await self._direct(path, portfolio_id, method, body)
                    if not self._is_waf_challenge(direct):
                        return self._parse_envelope(direct.body)
                    # 明确 WAF challenge：不再重试，直接降级浏览器
                    self._last_error = f"直连被 WAF challenge（HTTP {direct.status}）"
                    break
                except Exception as exc:  # noqa: BLE001 代理首包偶发空错误 → 短重试
                    self._last_error = str(exc)[:160] or exc.__class__.__name__
                    if attempt == 0:
                        await asyncio.sleep(1.0)
            if self.mode == "direct":
                raise RuntimeError(self._last_error or "direct 模式取数失败")
        return await self._page_fetch(path, portfolio_id, method, body)

    # ── 对外接口 ──
    async def fetch_positions(self, portfolio_id: str) -> list[BinanceRawPosition]:
        data = await self._fetch(portfolio_id, POSITIONS_PATH)
        if not isinstance(data, list):
            raise RuntimeError("positions 响应 data 非数组")
        return map_positions(data)

    async def fetch_roi_chart(
        self, portfolio_id: str, time_range: str = "180D"
    ) -> list[dict]:
        """官方收益曲线（public chart-data，直连可用，无需 WAF 浏览器）。

        timeRange：7D/30D/90D/180D（180D 为最长有效，1Y/ALL 返回空）。
        返回 [{date, roi_pct}]，roi_pct 为官方累计收益率百分数。
        """
        try:
            client = await self._http()
            resp = await client.get(
                f"{BASE}{ROI_CHART_PATH}",
                params={"dataType": "ROI", "portfolioId": str(portfolio_id), "timeRange": time_range},
                headers={"Accept": "application/json"},
            )
            resp.raise_for_status()
            return map_roi_chart(resp.json())
        except Exception as exc:  # noqa: BLE001 曲线拉取失败不影响主流程
            logger.warning("binance roi chart fail portfolio=%s: %s", portfolio_id, exc)
            return []

    async def fetch_mark_prices(self, symbols: list[str]) -> dict[str, float]:
        """币安合约最新价（批量一次请求）。失败返回空字典，调用方回退开仓价。

        公开 positions 接口对多数作品集为空，详情页持仓以推导簿为准，
        这里只补最新标记价用于计算名义价值与浮动盈亏。
        """
        global _fapi_blocked_until
        if not symbols:
            return {}
        if time.monotonic() < _fapi_blocked_until:
            return await self._fetch_gate_mark_prices(symbols)
        try:
            client = await self._http()
            resp = await client.get(f"{FAPI_BASE}/fapi/v1/ticker/price")
            resp.raise_for_status()
            rows = resp.json()
            wanted = set(symbols)
            return {
                str(r.get("symbol")): float(r["price"])
                for r in rows
                if isinstance(r, dict) and r.get("symbol") in wanted and r.get("price")
            }
        except Exception:  # noqa: BLE001 行情失败不阻断采集
            _fapi_blocked_until = time.monotonic() + FAPI_BLOCK_COOLDOWN_S
            logger.info("binance fapi 不可用，%ss 内直接使用 Gate 兜底行情", FAPI_BLOCK_COOLDOWN_S)
            return await self._fetch_gate_mark_prices(symbols)

    async def _fetch_gate_mark_prices(self, symbols: list[str]) -> dict[str, float]:
        """币安行情被地区封锁时，用 Gate 同名合约最新价兜底。

        Gate 合约名与统一符号同名（BTC_USDT），实测覆盖 22/24 品种；
        未覆盖的品种不返回，调用方按「无行情」回退开仓价。
        """
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(8.0)) as client:
                resp = await client.get(GATE_TICKERS_URL)
                resp.raise_for_status()
                rows = resp.json()
        except Exception as exc:  # noqa: BLE001
            logger.warning("gate 兜底行情也失败: %s", exc)
            return {}
        wanted = {str(s).replace("_", "") for s in symbols}
        out: dict[str, float] = {}
        for row in rows if isinstance(rows, list) else []:
            if not isinstance(row, dict):
                continue
            contract = str(row.get("contract") or "").replace("_", "")
            if contract not in wanted:
                continue
            try:
                last = float(row.get("last") or 0)
            except (TypeError, ValueError):
                continue
            if last > 0:
                out[contract] = last
        return out

    async def fetch_detail(self, portfolio_id: str) -> dict:
        data = await self._fetch(portfolio_id, DETAIL_PATH)
        if not isinstance(data, dict):
            raise RuntimeError("detail 响应 data 缺失")
        return data

    async def fetch_orders(
        self, portfolio_id: str, page_size: int = 50, page_number: int = 1
    ) -> list[BinanceRawOrder]:
        """成交历史单页（pageSize≤50，pageNumber 从 1 开始）。

        默认只取第 1 页（最新 50 笔）；窗口可能被截断时由调用方翻页回补。
        """
        size = min(max(1, page_size), ORDER_PAGE_SIZE)
        page = max(1, int(page_number))
        data = await self._fetch(
            portfolio_id,
            ORDER_HISTORY_PATH,
            method="POST",
            body={"portfolioId": portfolio_id, "pageNumber": page, "pageSize": size},
        )
        if not isinstance(data, dict) or not isinstance(data.get("list"), list):
            raise RuntimeError("order-history 响应 list 缺失")
        return [map_order(item) for item in data["list"]]

    async def fetch_closed_positions(
        self, portfolio_id: str, max_pages: int = 5, page_size: int = 50
    ) -> list[BinanceRawClosedPosition]:
        """已平仓历史（position-history，分页回补）。

        单页上限 50；max_pages 控制回补深度（默认 5 页=250 条，实测总量 108）。
        相邻页同样受 2s 节流约束。
        """
        size = min(max(1, page_size), 50)
        out: list[BinanceRawClosedPosition] = []
        seen: set[str] = set()
        total: int | None = None
        for page in range(1, max(1, max_pages) + 1):
            data = await self._fetch(
                portfolio_id,
                POSITION_HISTORY_PATH,
                method="POST",
                body={"portfolioId": portfolio_id, "pageNumber": page, "pageSize": size},
            )
            if not isinstance(data, dict) or not isinstance(data.get("list"), list):
                raise RuntimeError("position-history 响应 list 缺失")
            items = data["list"]
            total = int(data.get("total") or 0)
            for item in items:
                pos = map_closed_position(item)
                if pos is not None and pos.position_id not in seen:
                    seen.add(pos.position_id)
                    out.append(pos)
            if not items or len(items) < size:
                break
            if total and len(out) >= total:
                break
        logger.info("binance position-history: portfolio=%s 回补=%s total=%s", portfolio_id, len(out), total)
        return out

    async def fetch_leaders(self, limit: int = 0) -> list[Any]:
        """币安无公开榜单：返回空，portfolioId 由后台人工导入。"""
        return []

    async def health(self) -> dict:
        """健康探测：positions(probe) 成功即健康，成功缓存 5 分钟。

        代理中继/长连接首包偶发空错误（ReadError），做一次短重试避免误报不可用。
        """
        if self._healthy_at and time.time() - self._healthy_at < HEALTH_CACHE_S:
            return {"ok": True, "latency_ms": 0, "last_error": None}
        started = time.monotonic()
        last_error = ""
        for attempt in range(2):
            try:
                await self.fetch_positions(self.probe_leader_id)
                self._healthy_at = time.time()
                return {
                    "ok": True,
                    "latency_ms": int((time.monotonic() - started) * 1000),
                    "last_error": None,
                }
            except Exception as exc:  # noqa: BLE001
                last_error = str(exc)[:160] or exc.__class__.__name__
                self._last_error = last_error
                if attempt == 0:
                    await asyncio.sleep(1.0)
        return {
            "ok": False,
            "latency_ms": int((time.monotonic() - started) * 1000),
            "last_error": last_error,
        }

    async def close(self) -> None:
        if self._client is not None:
            try:
                await self._client.aclose()
            except Exception:  # noqa: BLE001
                pass
            self._client = None
        try:
            if self._browser is not None:
                await self._browser.close()
        except Exception:  # noqa: BLE001
            pass
        self._browser = None
        self._context = None
        self._page = None
        self._waf_ready = False
        if self._playwright is not None:
            try:
                await self._playwright.stop()
            except Exception:  # noqa: BLE001
                pass
            self._playwright = None
