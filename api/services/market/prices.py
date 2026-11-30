"""公共行情价格：持仓成本（开仓价 + 数量）已知时，用最新价实时计算浮盈亏。

设计要点：
  - 只访问交易所公开行情接口（Gate / 币安合约 ticker），不需要登录、不走带单员页面的 WAF；
  - 全量快照缓存 5 秒，详情页/广场高频请求不会打爆上游；
  - 与「带单员持仓抓取」解耦：采集器只负责产出成本，收益在读取时用行情现算。
"""
from __future__ import annotations

import logging
import time

import httpx

from api.core.config import get_settings

logger = logging.getLogger("signal-saas.market.prices")

GATE_TICKERS_URL = "https://api.gateio.ws/api/v4/futures/usdt/tickers"
BINANCE_TICKERS_URL = "https://fapi.binance.com/fapi/v1/ticker/price"
OKX_TICKERS_URL = "https://www.okx.com/api/v5/market/tickers"
SNAPSHOT_TTL_S = 5.0

# exchange -> (fetched_at, {统一符号: 最新价})
_snapshots: dict[str, tuple[float, dict[str, float]]] = {}


def to_unified(symbol: str) -> str:
    """BTCUSDT → BTC_USDT（已带下划线原样返回）。"""
    if "_" in symbol:
        return symbol
    for quote in ("USDT", "BUSD", "USDC", "FDUSD", "USD"):
        if symbol.endswith(quote) and len(symbol) > len(quote):
            return f"{symbol[: -len(quote)]}_{quote}"
    return symbol


def to_raw(symbol: str) -> str:
    """BTC_USDT → BTCUSDT（币安行情接口用）。"""
    return symbol.replace("_", "")


def parse_gate_tickers(rows: list[dict] | None) -> dict[str, float]:
    """Gate v4 tickers → {统一符号: last}。"""
    out: dict[str, float] = {}
    for row in rows or []:
        try:
            contract = str(row.get("contract") or "")
            last = float(row.get("last") or 0)
        except (TypeError, ValueError):
            continue
        if contract and last > 0:
            out[to_unified(contract)] = last
    return out


def parse_binance_tickers(rows: list[dict] | None) -> dict[str, float]:
    """币安 ticker/price → {统一符号: price}。"""
    out: dict[str, float] = {}
    for row in rows or []:
        try:
            symbol = str(row.get("symbol") or "")
            price = float(row.get("price") or 0)
        except (TypeError, ValueError):
            continue
        if symbol and price > 0:
            out[to_unified(symbol)] = price
    return out


def _proxy(exchange: str) -> str | None:
    settings = get_settings()
    if exchange == "binance":
        return settings.binance_proxy_url or None
    if exchange == "okx":
        return settings.okx_proxy_url or None
    return settings.gate_ws_proxy_url or None


def parse_okx_tickers(rows: list[dict] | None) -> dict[str, float]:
    """OKX v5 tickers → {统一符号: last}（仅 USDT 永续）。"""
    out: dict[str, float] = {}
    for row in rows or []:
        inst_id = str(row.get("instId") or "")
        if not inst_id.endswith("-USDT-SWAP"):
            continue
        try:
            last = float(row.get("last") or 0)
        except (TypeError, ValueError):
            continue
        if last > 0:
            out[f"{inst_id[: -len('-USDT-SWAP')]}_USDT"] = last
    return out


async def _fetch_exchange_snapshot(exchange: str) -> dict[str, float]:
    if exchange == "binance":
        url = BINANCE_TICKERS_URL
    elif exchange == "okx":
        url = OKX_TICKERS_URL
    else:
        url = GATE_TICKERS_URL
    kwargs: dict = {"timeout": httpx.Timeout(8.0)}
    if exchange == "okx":
        kwargs["params"] = {"instType": "SWAP"}
    proxy = _proxy(exchange)
    if proxy:
        kwargs["proxy"] = proxy
    async with httpx.AsyncClient(**kwargs) as client:
        resp = await client.get(url)
        resp.raise_for_status()
        payload = resp.json()
    if exchange == "okx":
        rows = (payload.get("data") if isinstance(payload, dict) else None) or []
        return parse_okx_tickers(rows if isinstance(rows, list) else [])
    if not isinstance(payload, list):
        return {}
    return parse_binance_tickers(payload) if exchange == "binance" else parse_gate_tickers(payload)


BINANCE_BLOCK_COOLDOWN_S = 300
_binance_blocked_until = 0.0


async def _fetch_snapshot(exchange: str) -> dict[str, float]:
    """取行情快照；币安被地区封锁（451）时用 Gate 同名合约兜底。"""
    global _binance_blocked_until
    if exchange == "binance" and time.monotonic() < _binance_blocked_until:
        return await _fetch_exchange_snapshot("gate")
    try:
        return await _fetch_exchange_snapshot(exchange)
    except Exception:  # noqa: BLE001
        if exchange != "binance":
            raise
        _binance_blocked_until = time.monotonic() + BINANCE_BLOCK_COOLDOWN_S
        logger.warning("binance 行情不可用，%ss 内直接用 Gate 兜底", BINANCE_BLOCK_COOLDOWN_S)
        return await _fetch_exchange_snapshot("gate")


async def get_prices(symbols: list[str], exchange: str = "binance") -> dict[str, float]:
    """按统一符号取最新价；取不到的不返回（调用方按「无行情」处理）。"""
    wanted = {to_unified(s) for s in symbols if s}
    if not wanted:
        return {}
    now = time.monotonic()
    cached = _snapshots.get(exchange)
    if cached is None or now - cached[0] > SNAPSHOT_TTL_S:
        try:
            snapshot = await _fetch_snapshot(exchange)
            _snapshots[exchange] = (time.monotonic(), snapshot)
        except Exception:  # noqa: BLE001 行情失败沿用旧快照，避免收益整体闪空
            snapshot = cached[1] if cached else {}
    else:
        snapshot = cached[1]
    return {sym: snapshot[sym] for sym in wanted if sym in snapshot}
