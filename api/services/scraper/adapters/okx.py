"""OKX 跟单（Copy Trading）公开数据采集适配器。

数据来源（匿名可访问，无需登录；httpx 直连，实测 2026-11-29）：
  - 榜单: GET /priapi/v5/ecotrade/public/follow-rank?size=20&start=1&latestNum=90...
          → data[0].pages / data[0].ranks[]（uniqueName、nickName、aum、winRatio、yieldRatio、rates）
  - 画像: GET /priapi/v5/ecotrade/public/trade-info?uniqueName=
  - 统计: GET /priapi/v5/ecotrade/public/trader/trade-data?latestNum=0&bizType=SWAP&uniqueName=
  - 平仓: GET /priapi/v5/ecotrade/public/community/user/position-history?uniqueName=&instType=SWAP&limit=
  - 持仓: GET /priapi/v5/ecotrade/public/community/user/position-current?uniqueName=&instType=SWAP
  - 面值: GET /api/v5/public/instruments?instType=SWAP（官方公共接口，ctVal）

约束（实测）：
  - 持仓接口对「隐藏持仓」与「真实空仓」都返回空 posData，二者不可区分——
    调用方必须把空快照视为「未知」，禁止据此判定全平仓（平仓以 position-history 为准）。
  - 相邻请求随机间隔 0.3~0.8s，并发 ≤3；403 视为风控，全局退避 6 小时。
"""
from __future__ import annotations

import asyncio
import logging
import random
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

import httpx

from api.core.config import get_settings

logger = logging.getLogger("signal-saas.scraper.okx")

BASE = "https://www.okx.com/priapi/v5/ecotrade/public"
INSTRUMENTS_URL = "https://www.okx.com/api/v5/public/instruments"
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)
HEADERS = {
    "User-Agent": UA,
    "Accept": "application/json, text/plain, */*",
    "x-utc": "8",
    "x-locale": "zh_CN",
}
# 合约面值（ctVal）缓存：全量 SWAP 一次拉取，6 小时刷新
SPEC_TTL_S = 6 * 3600
# 403 风控全局退避
BLOCKED_BACKOFF_S = 6 * 3600
MAX_CONCURRENCY = 3


@dataclass
class OkxRawTrader:
    """公开榜单上的带单员原始记录（字段口径与 Gate RawTrader 对齐，便于复用画像写入）。"""

    trader_id: str
    name: str
    followers: int = 0
    roi_7d: float = 0.0
    roi_30d: float = 0.0
    roi_90d: float = 0.0
    roi_all: float = 0.0
    win_rate_30d: float = 0.0
    win_rate_all: float = 0.0
    max_drawdown: float = 0.0
    trading_days: int = 0
    # 带单收益额 USDT（榜单 pnl；None=接口未提供）
    profit_usdt: float | None = None
    # OKX 不提供独立的隐藏持仓开关字段；空快照不可判定，统一 None（未知）
    hide_position: bool | None = None
    raw: dict = field(default_factory=dict)


# ───────────────────────── 纯函数（可单测） ─────────────────────────


def okx_inst_to_symbol(inst_id: str) -> str:
    """OKX 合约 → 平台统一符号：BTC-USDT-SWAP → BTC_USDT。"""
    raw = str(inst_id or "").strip().upper()
    if not raw:
        return ""
    if raw.endswith("-SWAP"):
        raw = raw[: -len("-SWAP")]
    parts = raw.split("-")
    if len(parts) >= 2:
        return f"{parts[0]}_{parts[1]}"
    return raw.replace("-", "_")


def _f(value: Any, default: float = 0.0) -> float:
    try:
        if value is None or value == "":
            return default
        return float(value)
    except (TypeError, ValueError):
        return default


def _ms_to_dt(ms: Any) -> datetime | None:
    try:
        value = int(float(ms))
    except (TypeError, ValueError):
        return None
    if value <= 0:
        return None
    return datetime.fromtimestamp(value / 1000, tz=timezone.utc)


def rate_points(item: dict) -> list[tuple[int, float]]:
    """榜单 rates[] → 按时间升序的累计收益率序列 [(毫秒时间戳, 小数)]。"""
    points: list[tuple[int, float]] = []
    for row in item.get("rates") or []:
        try:
            ts = int(float(row.get("statTime") or 0))
            ratio = float(row.get("ratio") or 0)
        except (TypeError, ValueError):
            continue
        if ts > 0:
            points.append((ts, ratio))
    points.sort()
    return points


def window_return_pct(points: list[tuple[int, float]], days: int) -> float:
    """由累计收益率序列推算近 N 天区间收益（百分数）。

    累计序列 ratio_i 表示自统计起点至 t_i 的累计收益，区间收益 =
    (1 + r_last) / (1 + r_base) - 1，r_base 取 cutoff 之前最后一个点。
    序列覆盖不足（无 base 点）返回 0，不臆造。
    """
    if len(points) < 2 or days <= 0:
        return 0.0
    last_ts, last_ratio = points[-1]
    cutoff = last_ts - days * 86_400_000
    base: float | None = None
    for ts, ratio in points:
        if ts <= cutoff:
            base = ratio
    if base is None:
        return 0.0
    try:
        return round(((1 + last_ratio) / (1 + base) - 1) * 100, 4)
    except ZeroDivisionError:
        return 0.0


def max_drawdown_pct(points: list[tuple[int, float]]) -> float:
    """累计收益率序列 → 最大回撤（百分数）。"""
    peak = 1.0
    max_dd = 0.0
    for _, ratio in points:
        equity = 1 + ratio
        peak = max(peak, equity)
        if peak > 0:
            max_dd = max(max_dd, (peak - equity) / peak)
    return round(max_dd * 100, 4)


def map_rank_item(item: dict) -> OkxRawTrader | None:
    """榜单单行 → OkxRawTrader（ROI/胜率/回撤统一为百分数，与 Gate 口径一致）。"""
    uid = str(item.get("uniqueName") or "").strip()
    if not uid:
        return None
    name = str(item.get("nickName") or "").strip()[:64] or uid
    points = rate_points(item)
    yield_ratio = _f(item.get("yieldRatio"))
    roi_90d = round(yield_ratio * 100, 4)
    pnl_raw = item.get("pnl")
    profit_usdt = _f(pnl_raw) if pnl_raw not in (None, "") else None
    return OkxRawTrader(
        trader_id=uid,
        name=name,
        followers=int(_f(item.get("followerNum"))),
        roi_7d=window_return_pct(points, 7),
        roi_30d=window_return_pct(points, 30),
        roi_90d=roi_90d,
        roi_all=roi_90d,
        win_rate_30d=round(_f(item.get("winRatio")) * 100, 4),
        win_rate_all=round(_f(item.get("winRatio")) * 100, 4),
        max_drawdown=max_drawdown_pct(points),
        trading_days=int(_f(item.get("initialDay"))),
        profit_usdt=profit_usdt,
        raw=item,
    )


def map_position_row(row: dict, ctval: float | None = None) -> dict | None:
    """position-current 单行 → 精简持仓（contracts 为张数，qty 为币数量）。"""
    inst_id = str(row.get("instId") or "")
    symbol = okx_inst_to_symbol(inst_id)
    raw_pos = _f(row.get("pos"))
    contracts = abs(raw_pos)
    if not symbol or contracts <= 0:
        return None
    pos_side = str(row.get("posSide") or "").lower()
    side = pos_side if pos_side in ("long", "short") else ("short" if raw_pos < 0 else "long")
    mark = _f(row.get("markPx"))
    notional = abs(_f(row.get("notionalUsd")))
    if ctval and ctval > 0:
        qty = contracts * ctval
    elif mark > 0:
        qty = notional / mark
    else:
        qty = contracts
    margin = _f(row.get("margin"))
    return {
        "pos_id": str(row.get("posId") or ""),
        "inst_id": inst_id,
        "symbol": symbol,
        "side": side,
        "contracts": contracts,
        "qty": qty,
        "entry_price": _f(row.get("avgPx")),
        "mark_price": mark,
        "notional_usdt": notional,
        "margin_usdt": margin if margin > 0 else None,
        "leverage": max(1, int(round(_f(row.get("lever"), 1)))),
        "unrealized_pnl": _f(row.get("upl")),
        "c_time": int(_f(row.get("cTime"))),
    }


def map_history_row(row: dict) -> dict | None:
    """position-history 单行 → 已平仓记录（ClosePosition 展示字段）。"""
    pos_id = str(row.get("posId") or "")
    symbol = okx_inst_to_symbol(row.get("instId"))
    side = str(row.get("posSide") or "").lower()
    if not pos_id or not symbol or side not in ("long", "short"):
        return None
    ctval = _f(row.get("ctVal"), 1.0) or 1.0
    close_amount = abs(_f(row.get("closeAmount")))
    return {
        "external_id": pos_id,
        "symbol": symbol,
        "side": side,
        "profit": _f(row.get("realizedPnl")),
        "profit_rate": _f(row.get("pnlRatio")),
        "entry_price": _f(row.get("openAvgPx")) or None,
        "close_price": _f(row.get("closeAvgPx")) or None,
        "qty": close_amount * ctval if close_amount else None,
        "leverage": _f(row.get("lever")) or None,
        "margin": None,
        "open_time": _ms_to_dt(row.get("cTime")),
        "close_time": _ms_to_dt(row.get("uTime")),
        "close_type": str(row.get("closeType") or ""),
    }


# ───────────────────────── 采集器 ─────────────────────────


class OkxScraper:
    """OKX 公开跟单数据采集（httpx，无浏览器依赖）。"""

    def __init__(self, proxy: str | None = None, gap_s: float | None = None) -> None:
        settings = get_settings()
        # ★ 默认直连（实测 OKX 公开接口无需代理）；仅显式配置 OKX_PROXY_URL 才走代理。
        #   不复用 BINANCE_PROXY_URL——代理是按币安出口配置的，币安代理故障会连带 OKX 采集中断。
        self.proxy = proxy if proxy is not None else settings.okx_proxy_url
        self.min_gap = gap_s if gap_s is not None else max(0.1, settings.okx_request_gap_s)
        self._client: httpx.AsyncClient | None = None
        self._sem = asyncio.Semaphore(MAX_CONCURRENCY)
        self._rate_lock = asyncio.Lock()
        self._last_request_at = 0.0
        self._blocked_until = 0.0
        self._specs: dict[str, float] = {}
        self._specs_at = 0.0

    # ── 生命周期 ──
    def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            kwargs: dict[str, Any] = {"timeout": httpx.Timeout(20.0), "headers": HEADERS}
            if self.proxy:
                kwargs["proxy"] = self.proxy
            self._client = httpx.AsyncClient(**kwargs)
        return self._client

    async def close(self) -> None:
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()
        self._client = None

    # ── 请求节流/重试 ──
    async def _throttle(self) -> None:
        async with self._rate_lock:
            gap = random.uniform(self.min_gap, self.min_gap + 0.5)
            wait = self._last_request_at + gap - time.monotonic()
            if wait > 0:
                await asyncio.sleep(wait)
            self._last_request_at = time.monotonic()

    async def _get(self, url: str, params: dict[str, Any] | None = None) -> dict | None:
        """GET → payload；风控/网络失败返回 None（调用方区分失败与空结果）。"""
        if time.monotonic() < self._blocked_until:
            return None
        async with self._sem:
            for attempt in range(3):
                await self._throttle()
                try:
                    resp = await self._get_client().get(url, params=params)
                except httpx.HTTPError as exc:
                    logger.warning("OKX 请求失败 %s: %s", url, exc)
                    await asyncio.sleep(0.8 * (attempt + 1))
                    continue
                if resp.status_code == 403:
                    self._blocked_until = time.monotonic() + BLOCKED_BACKOFF_S
                    logger.error("OKX 403 风控：暂停采集 %ss", BLOCKED_BACKOFF_S)
                    return None
                if resp.status_code == 429:
                    await asyncio.sleep(2.0 * (attempt + 1))
                    continue
                if resp.status_code >= 400:
                    logger.warning("OKX HTTP %s %s", resp.status_code, url)
                    await asyncio.sleep(0.5 * (attempt + 1))
                    continue
                try:
                    payload = resp.json()
                except ValueError:
                    logger.warning("OKX 返回非 JSON: %s", url)
                    return None
                code = str(payload.get("code") if payload.get("code") is not None else "0")
                if code not in ("0", "200"):
                    logger.warning("OKX api code=%s %s msg=%s", code, url, payload.get("msg"))
                    return None
                return payload if isinstance(payload, dict) else None
        return None

    # ── 观众/统计 ──
    async def fetch_top_traders(self, pages: int = 9, page_size: int = 20) -> list[OkxRawTrader]:
        """公开带单榜 → 带单员列表（按榜单顺序，默认 9 页 ≈ 180 人）。"""
        out: list[OkxRawTrader] = []
        seen: set[str] = set()
        total_pages = max(1, pages)
        for page in range(1, total_pages + 1):
            payload = await self._get(
                f"{BASE}/follow-rank",
                {
                    "size": page_size,
                    "type": "",
                    "start": page,
                    "latestNum": 90,
                    "fullState": 2,
                    "apiTrader": 0,
                    "instNumLimit": 4,
                },
            )
            if payload is None:
                break
            data = payload.get("data") or []
            block = data[0] if isinstance(data, list) and data else {}
            if page == 1:
                try:
                    total_pages = min(total_pages, max(1, int(block.get("pages") or total_pages)))
                except (TypeError, ValueError):
                    pass
            for item in block.get("ranks") or []:
                trader = map_rank_item(item if isinstance(item, dict) else {})
                if trader is not None and trader.trader_id not in seen:
                    seen.add(trader.trader_id)
                    out.append(trader)
        return out

    async def fetch_trader_info(self, unique_name: str) -> dict | None:
        """带单员画像（trade-info）：aum/followerNum/pnl/leadMode/shareRatio 等。"""
        payload = await self._get(f"{BASE}/trade-info", {"uniqueName": unique_name})
        if payload is None:
            return None
        data = payload.get("data") or []
        return data[0] if isinstance(data, list) and data and isinstance(data[0], dict) else None

    async def fetch_trade_data(self, unique_name: str) -> dict | None:
        """带单统计（trade-data）：带单天数/盈利亏损天数/胜率/分润比例，扁平为 {functionId: value}。"""
        payload = await self._get(
            f"{BASE}/trader/trade-data",
            {"latestNum": 0, "bizType": "SWAP", "uniqueName": unique_name},
        )
        if payload is None:
            return None
        data = payload.get("data") or []
        block = data[0] if isinstance(data, list) and data and isinstance(data[0], dict) else {}
        out: dict[str, Any] = {}
        for part in ("nonPeriodicPart", "periodicPart"):
            for row in block.get(part) or []:
                if not isinstance(row, dict):
                    continue
                key = str(row.get("functionId") or "")
                if key:
                    out[key] = row.get("value")
        return out or None

    # ── 持仓/平仓 ──
    async def _ensure_specs(self) -> dict[str, float]:
        if self._specs and time.monotonic() - self._specs_at < SPEC_TTL_S:
            return self._specs
        payload = await self._get(INSTRUMENTS_URL, {"instType": "SWAP"})
        if payload is None:
            return self._specs
        specs: dict[str, float] = {}
        for row in payload.get("data") or []:
            if not isinstance(row, dict):
                continue
            inst_id = str(row.get("instId") or "")
            if inst_id:
                specs[inst_id] = _f(row.get("ctVal"), 1.0) or 1.0
        if specs:
            self._specs = specs
            self._specs_at = time.monotonic()
        return self._specs

    async def fetch_current_positions(
        self, unique_name: str, *, with_specs: bool = True
    ) -> list[dict] | None:
        """当前持仓（真实方向/张数/均价/标记价/名义/保证金）。

        返回 None=接口失败（调用方跳过本轮，不更新基线）；
        返回 []=空快照（隐藏持仓或真空仓，二者不可区分——禁止据此判定平仓）。

        with_specs=False：跳过全量合约规格请求，qty 用「名义价值/标记价」回推
        （高频轮询用；差分本身用张数，不依赖 ctVal）。
        """
        payload = await self._get(
            f"{BASE}/community/user/position-current",
            {"uniqueName": unique_name, "instType": "SWAP"},
        )
        if payload is None:
            return None
        data = payload.get("data") or []
        rows = (data[0].get("posData") or []) if data and isinstance(data[0], dict) else []
        if not rows:
            return []
        specs = await self._ensure_specs() if with_specs else {}
        out: list[dict] = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            inst_id = str(row.get("instId") or "")
            mapped = map_position_row(row, specs.get(inst_id))
            if mapped is not None:
                out.append(mapped)
        return out

    async def fetch_position_history(self, unique_name: str, limit: int = 50) -> list[dict] | None:
        """已平仓记录（真实方向/已实现盈亏/开平仓均价/平仓时间）。

        None=接口失败；[]=无记录。close_type=allClose 表示完全平仓。
        """
        payload = await self._get(
            f"{BASE}/community/user/position-history",
            {"uniqueName": unique_name, "instType": "SWAP", "limit": max(1, min(int(limit), 100))},
        )
        if payload is None:
            return None
        data = payload.get("data")
        if not isinstance(data, list):
            return []
        out: list[dict] = []
        for row in data:
            if not isinstance(row, dict):
                continue
            mapped = map_history_row(row)
            if mapped is not None:
                out.append(mapped)
        return out
