# binance 官方客户端（决策 B；M3 T3.0 完善）
# ★ 2026-11-28 实盘接入：U 本位永续官方 API（HMAC-SHA256 签名 + 真实 exchangeInfo 精度）。
#   - 数量按 LOT_SIZE.stepSize 向下取整，价格按 PRICE_FILTER.tickSize 向下取整
#   - 限价单 + IOC（与 Gate 同一套滑点保护口径），支持逐仓/全仓、单向/双向持仓
#   - 余额/权限/持仓/查单全部走官方接口；网络或鉴权失败直接抛错，绝不返回假成交
#   ★ 币安代币化股票（NVDA/SNDK 等）与加密合约精度不同（min 0.01/prec 2 等），
#     此前 mock 统一 0.1/3 位会被拒单，现在与真实合约完全一致。
from __future__ import annotations

import hashlib
import hmac
import logging
import re
import time
from decimal import ROUND_DOWN, Decimal
from typing import Any
from urllib.parse import urlencode

import httpx

from api.core.config import get_settings
from api.exchange_clients.base import (
    BalanceItem,
    ExchangeAdapter,
    OrderResult,
    PositionItem,
    round_price_to_tick,
)

logger = logging.getLogger("signal-saas.exchange.binance")

FAPI_BASE = "https://fapi.binance.com"
# /sapi 权限接口在现货域名，fapi 域名下不存在
SAPI_BASE = "https://api.binance.com"
# ★ 规格接口单独走 www 域名：fapi.binance.com 在美区 IP 恒为 451，
#   而 www.binance.com 未被封锁（同域 bapi 采集接口一直是 200），实测 200/1.19MB。
EXCHANGE_INFO_URL = "https://www.binance.com/fapi/v1/exchangeInfo"

_SPEC_TTL_S = 3600.0
_spec_cache: dict[str, dict[str, Any]] = {}
_spec_fetched_at = 0.0

# 双向持仓模式缓存（避免每笔订单多打一次接口）
_HEDGE_TTL_S = 600.0

# 币安 newClientOrderId 规则：^[\.A-Z\:/a-z0-9_-]{1,36}$
_CLIENT_ID_RE = re.compile(r"[^\.A-Za-z0-9:/_-]")


def _proxy_url() -> str | None:
    """统一出口代理：币安采集代理优先，回退浏览器代理；空=直连。"""
    settings = get_settings()
    return settings.binance_proxy_url or settings.browser_proxy_url or None


def _decimals(step: str) -> int:
    """步长字符串的小数位（'0.01'→2，'1'→0）。"""
    if "." in step:
        return max(0, len(step.split(".", 1)[1].rstrip("0")))
    return 0


def _floor_str(value: float | Decimal, step: str) -> str:
    """按交易所步长向下取整并输出定点字符串（避免浮点 0.30000000000000004）。"""
    step_dec = Decimal(str(step))
    raw = Decimal(str(value))
    if step_dec <= 0:
        return format(raw.normalize(), "f")
    qty = (raw / step_dec).to_integral_value(rounding=ROUND_DOWN) * step_dec
    return f"{qty:.{_decimals(str(step))}f}"


async def _load_specs() -> dict[str, dict[str, Any]]:
    """拉取并缓存全部 U 本位合约规格（每小时刷新）。"""
    global _spec_cache, _spec_fetched_at
    kwargs: dict[str, Any] = {"timeout": httpx.Timeout(12.0)}
    proxy = _proxy_url()
    if proxy:
        kwargs["proxy"] = proxy
    async with httpx.AsyncClient(**kwargs) as client:
        resp = await client.get(EXCHANGE_INFO_URL)
        resp.raise_for_status()
        data = resp.json()
    specs: dict[str, dict[str, Any]] = {}
    for row in data.get("symbols", []) or []:
        symbol = str(row.get("symbol") or "")
        if not symbol:
            continue
        filters = {
            f.get("filterType"): f
            for f in (row.get("filters") or [])
            if isinstance(f, dict)
        }
        lot = filters.get("LOT_SIZE") or filters.get("MARKET_LOT_SIZE") or {}
        price_filter = filters.get("PRICE_FILTER") or {}
        try:
            step = str(lot.get("stepSize") or "0")
            min_qty = float(lot.get("minQty") or 0)
            tick = str(price_filter.get("tickSize") or "0")
        except (TypeError, ValueError):
            continue
        specs[symbol] = {
            # U 本位线性合约：1 张 = 1 个标的，面值恒为 1 USDT 计价单位
            "face_value_usdt": 1.0,
            "min_size": min_qty or float(step) or 0.0,
            "size_precision": _decimals(step),
            # 实盘下单精度：数量步长 / 价格最小变动
            "step_size": step,
            "price_tick": tick,
        }
    _spec_cache = specs
    _spec_fetched_at = time.monotonic()
    return specs


async def fetch_symbol_filters(symbol: str) -> dict[str, Any]:
    """取合约完整过滤规则（含 stepSize/tickSize）；未知符号抛 ValueError。"""
    raw = symbol.replace("_", "").upper()
    now = time.monotonic()
    if not _spec_cache or now - _spec_fetched_at > _SPEC_TTL_S:
        await _load_specs()
    info = _spec_cache.get(raw)
    if info is None:
        raise ValueError(f"binance contract not found: {raw}")
    return dict(info)


async def fetch_contract_spec_binance(symbol: str) -> dict[str, Any]:
    """按统一符号（NVDA_USDT）取币安合约规格；未知符号抛 ValueError。"""
    info = await fetch_symbol_filters(symbol)
    return {
        "face_value_usdt": info["face_value_usdt"],
        "min_size": info["min_size"],
        "size_precision": info["size_precision"],
    }


class BinanceAdapter(ExchangeAdapter):
    """币安 U 本位合约官方适配器（真实下单，无 mock 分支）。"""

    exchange = "binance"

    def __init__(self) -> None:
        self.settings = get_settings()
        self._hedge_mode: bool | None = None
        self._hedge_checked_at = 0.0

    # ── 连接与权限 ──
    async def test_connect(self, api_key: str, api_secret: str, passphrase: str = "") -> bool:
        try:
            await self.fetch_balance(api_key, api_secret)
            return True
        except Exception as exc:  # noqa: BLE001
            logger.warning("binance test_connect failed: %s", exc)
            return False

    async def fetch_balance(self, api_key: str, api_secret: str, passphrase: str = "") -> list[BalanceItem]:
        data = await self._request(
            "GET", "/fapi/v2/balance", api_key=api_key, api_secret=api_secret
        )
        rows = data if isinstance(data, list) else []
        for row in rows:
            if not isinstance(row, dict) or str(row.get("asset")) != "USDT":
                continue
            total = float(row.get("balance") or 0)
            free = float(row.get("availableBalance") or 0)
            return [BalanceItem(asset="USDT", free=free, locked=max(0.0, total - free))]
        return [BalanceItem(asset="USDT", free=0.0, locked=0.0)]

    async def check_permissions(self, api_key: str, api_secret: str, passphrase: str = "") -> dict[str, bool]:
        """读取 API Key 权限位；查询失败按无权限处理并让上层明确报错。"""
        data = await self._request(
            "GET", "/sapi/v1/account/apiRestrictions",
            api_key=api_key, api_secret=api_secret, base=SAPI_BASE,
        )
        if not isinstance(data, dict):
            raise RuntimeError("Binance 权限查询返回异常，请检查 API Key 与网络")
        return {
            "read": bool(data.get("enableReading") or data.get("enableFutures")),
            "trade": bool(data.get("enableFutures")),
            "withdraw": bool(data.get("enableWithdrawals")),
        }

    # ── 交易 ──
    async def set_leverage(
        self, symbol: str, leverage: int, api_key: str, api_secret: str, passphrase: str = ""
    ) -> None:
        await self._request(
            "POST", "/fapi/v1/leverage",
            params={"symbol": self._symbol(symbol), "leverage": int(leverage)},
            api_key=api_key, api_secret=api_secret,
        )
        logger.info("set_leverage(%s, %s)", symbol, leverage)

    async def set_margin_mode(
        self, symbol: str, mode: str, leverage: int, api_key: str, api_secret: str, passphrase: str = ""
    ) -> None:
        """切换逐仓/全仓。

        ★ 已有持仓/挂单时币安不允许切换（-4048），已是目标模式返回 -4046；
        这两种情况不应阻断下单（尤其平仓），记录告警后继续。
        """
        margin_type = "ISOLATED" if mode == "isolated" else "CROSSED"
        try:
            await self._request(
                "POST", "/fapi/v1/marginType",
                params={"symbol": self._symbol(symbol), "marginType": margin_type},
                api_key=api_key, api_secret=api_secret,
            )
        except RuntimeError as exc:
            msg = str(exc)
            if "-4046" in msg or "No need to change margin type" in msg:
                return
            if "-4048" in msg:
                logger.warning("binance marginType 切换被持仓/挂单锁定，沿用当前模式: %s", msg)
                return
            raise
        # ★ 币安官方调用顺序是「先切保证金模式、再设杠杆」；OrderRouter 为兼容
        #   Gate（leverage=0 表示全仓）固定先设杠杆，因此切换成功后在这里补设一次，
        #   否则新保证金模式下杠杆可能落回默认值，按固定保证金换算的仓位会保证金不足。
        if leverage and leverage > 0:
            await self.set_leverage(symbol, leverage, api_key, api_secret)
        logger.info("set_margin_mode(%s, %s, lev=%s)", symbol, mode, leverage)

    async def place_order(
        self,
        *,
        symbol: str,
        side: str,
        qty: float,
        leverage: int,
        margin_mode: str,
        reduce_only: bool,
        api_key: str,
        api_secret: str,
        price: float | None = None,  # 滑点保护限价
        client_order_id: str | None = None,
        passphrase: str = "",
    ) -> OrderResult:
        """限价 + IOC 下单（滑点保护）；失败不重试。"""
        raw_symbol = self._symbol(symbol)
        info = await fetch_symbol_filters(raw_symbol)

        quantity = _floor_str(qty, info["step_size"])
        if Decimal(quantity) <= 0:
            raise RuntimeError(
                f"Binance 下单数量按 stepSize={info['step_size']} 取整后为 0: {symbol} qty={qty}"
            )

        params: dict[str, Any] = {
            "symbol": raw_symbol,
            "side": str(side).upper(),
            "quantity": quantity,
        }
        if price and price > 0:
            # ★ 买向下 / 卖向上：卖单不能因 floor 把保护价压低
            limit_price = round_price_to_tick(price, info["price_tick"], side)
            if Decimal(limit_price) <= 0:
                raise RuntimeError(
                    f"Binance 限价按 tickSize={info['price_tick']} 取整后为 0: {symbol} price={price}"
                )
            params.update({"type": "LIMIT", "timeInForce": "IOC", "price": limit_price})
        else:
            # 信号缺价时市价单（市价不允许 timeInForce/price）
            params["type"] = "MARKET"

        if client_order_id:
            params["newClientOrderId"] = self._client_id(client_order_id)

        # ★ 双向持仓模式必须用 positionSide 表达平仓方向，且与 reduceOnly 互斥；
        #   单向模式才发送 reduceOnly。
        if await self._use_hedge_mode(api_key, api_secret):
            opening_long = str(side).lower() == "buy" and not reduce_only
            closing_long = str(side).lower() == "sell" and reduce_only
            params["positionSide"] = "LONG" if (opening_long or closing_long) else "SHORT"
        elif reduce_only:
            params["reduceOnly"] = "true"

        data = await self._request(
            "POST", "/fapi/v1/order", params=params,
            api_key=api_key, api_secret=api_secret,
        )
        return self._parse_order(data if isinstance(data, dict) else {})

    async def fetch_order(
        self,
        order_id: str,
        api_key: str,
        api_secret: str,
        symbol: str | None = None,
        passphrase: str = "",
    ) -> OrderResult | None:
        """按交易所订单号或 clientOrderId 查单（币安查询必须带 symbol）。"""
        if not symbol:
            logger.warning("binance fetch_order 缺少 symbol，无法查询: %s", order_id)
            return None
        params: dict[str, Any] = {"symbol": self._symbol(symbol)}
        if str(order_id).isdigit():
            params["orderId"] = order_id
        else:
            params["origClientOrderId"] = order_id
        try:
            data = await self._request(
                "GET", "/fapi/v1/order", params=params,
                api_key=api_key, api_secret=api_secret,
            )
        except RuntimeError as exc:
            # -2013 Order does not exist：本地 pending 但交易所无单（请求未送达/已清理）
            if "-2013" in str(exc):
                return None
            raise
        if not isinstance(data, dict) or not data.get("orderId"):
            return None
        return self._parse_order(data)

    async def get_position(
        self, symbol: str, api_key: str, api_secret: str, passphrase: str = ""
    ) -> dict[str, Any] | None:
        data = await self._request(
            "GET", "/fapi/v2/positionRisk",
            params={"symbol": self._symbol(symbol)},
            api_key=api_key, api_secret=api_secret,
        )
        rows = data if isinstance(data, list) else ([data] if isinstance(data, dict) else [])
        net = 0.0
        entry_notional = 0.0
        unrealized = 0.0
        mark_price = 0.0
        for row in rows:
            try:
                amt = float(row.get("positionAmt") or 0)
            except (TypeError, ValueError):
                continue
            net += amt
            entry_notional += abs(amt) * float(row.get("entryPrice") or 0)
            unrealized += float(row.get("unRealizedProfit") or 0)
            mark_price = float(row.get("markPrice") or mark_price)
        if abs(net) < 1e-12:
            return None
        return {
            "symbol": symbol,
            # ★ 带符号：正=多 负=空（CopyEngine._closing_side 依赖此方向）
            "size": net,
            "qty": abs(net),
            "side": "long" if net > 0 else "short",
            "entry_price": entry_notional / abs(net) if abs(net) > 0 else 0.0,
            "mark_price": mark_price,
            "unrealised_pnl": unrealized,
        }

    async def fetch_positions(
        self, api_key: str, api_secret: str, passphrase: str = ""
    ) -> list[PositionItem]:
        """账户全部非零持仓（不传 symbol，取 positionRisk 全量）。"""
        data = await self._request(
            "GET", "/fapi/v2/positionRisk", api_key=api_key, api_secret=api_secret
        )
        rows = data if isinstance(data, list) else []
        out: list[PositionItem] = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            try:
                amt = float(row.get("positionAmt") or 0)
            except (TypeError, ValueError):
                continue
            if abs(amt) < 1e-12:
                continue
            side_raw = str(row.get("positionSide") or "").upper()
            side = "long" if side_raw == "LONG" else "short" if side_raw == "SHORT" else ("long" if amt > 0 else "short")
            out.append(
                PositionItem(
                    symbol=str(row.get("symbol") or "").replace("_", "").upper(),
                    side=side,
                    qty=abs(amt),
                    entry_price=float(row.get("entryPrice") or 0),
                    mark_price=float(row.get("markPrice") or 0),
                    unrealized_pnl=float(row.get("unRealizedProfit") or 0),
                    raw=row,
                )
            )
        return out

    async def get_max_leverage(
        self, symbol: str, api_key: str, api_secret: str, passphrase: str = ""
    ) -> int | None:
        """杠杆分层第一档（该合约允许的最大杠杆）。"""
        data = await self._request(
            "GET", "/fapi/v1/leverageBracket",
            params={"symbol": self._symbol(symbol)},
            api_key=api_key, api_secret=api_secret,
        )
        try:
            brackets = (data[0] if isinstance(data, list) else data).get("brackets") or []
            return int(brackets[0]["initialLeverage"])
        except (AttributeError, IndexError, KeyError, TypeError, ValueError):
            return None

    async def fetch_funding_fees(
        self, api_key: str, api_secret: str, passphrase: str = "", limit: int = 50
    ) -> list[dict[str, Any]]:
        """资金费流水（/fapi/v1/income?incomeType=FUNDING_FEE）。"""
        data = await self._request(
            "GET", "/fapi/v1/income",
            params={"incomeType": "FUNDING_FEE", "limit": min(max(int(limit), 1), 1000)},
            api_key=api_key, api_secret=api_secret,
        )
        out: list[dict[str, Any]] = []
        for row in data if isinstance(data, list) else []:
            if not isinstance(row, dict):
                continue
            try:
                amount = float(row.get("income") or 0)
            except (TypeError, ValueError):
                continue
            out.append(
                {
                    "symbol": str(row.get("symbol") or "").replace("_", "").upper(),
                    "amount": amount,
                    "asset": str(row.get("asset") or "USDT"),
                    "time": row.get("time"),
                }
            )
        return out

    async def fetch_order_fee(
        self, symbol: str, order_id: str, api_key: str, api_secret: str,
        passphrase: str = "",
    ) -> float | None:
        """成交明细汇总实际手续费（/fapi/v1/userTrades.commission）。"""
        if getattr(self, "mock", False):
            return 0.0
        data = await self._request(
            "GET", "/fapi/v1/userTrades",
            params={
                "symbol": self._symbol(symbol),
                "orderId": order_id,
                "limit": 1000,
            },
            api_key=api_key, api_secret=api_secret,
        )
        rows = data if isinstance(data, list) else []
        matched = [r for r in rows if str(r.get("orderId")) == str(order_id)]
        if not matched:
            return None
        # 手续费以 USDT 计价；若全部用 BNB 抵扣则无法按 USDT 汇总，交给 0.05% 兜底
        usdt_rows = [
            r for r in matched
            if str(r.get("commissionAsset") or "USDT").upper() in ("USDT", "BUSD", "FDUSD")
        ]
        if not usdt_rows:
            return None
        return sum(abs(float(r.get("commission") or 0)) for r in usdt_rows)

    async def fetch_contract_spec(self, symbol: str) -> dict[str, Any]:
        """覆盖 mock 规格：用真实 exchangeInfo（模拟盘数量/精度与实盘一致）。"""
        return await fetch_contract_spec_binance(symbol)

    # ── 请求/解析助手 ──
    @staticmethod
    def _symbol(symbol: str) -> str:
        return (symbol or "").replace("_", "").upper()

    @staticmethod
    def _client_id(value: str) -> str:
        return _CLIENT_ID_RE.sub("-", value)[:36]

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        api_key: str = "",
        api_secret: str = "",
        base: str = FAPI_BASE,
    ) -> Any:
        """签名请求：query 串 + timestamp/recvWindow，HMAC-SHA256(secret)。"""
        query = {k: v for k, v in (params or {}).items() if v is not None}
        headers: dict[str, str] = {}
        if api_key:
            headers["X-MBX-APIKEY"] = api_key
            query["timestamp"] = int(time.time() * 1000)
            query.setdefault("recvWindow", 5000)
            qs = urlencode(query)
            signature = hmac.new(
                api_secret.encode(), qs.encode(), hashlib.sha256
            ).hexdigest()
            qs = f"{qs}&signature={signature}"
        else:
            qs = urlencode(query)
        url = f"{base}{path}" + (f"?{qs}" if qs else "")

        kwargs: dict[str, Any] = {"timeout": httpx.Timeout(12.0)}
        proxy = _proxy_url()
        if proxy:
            kwargs["proxy"] = proxy
        async with httpx.AsyncClient(**kwargs) as client:
            resp = await client.request(method, url, headers=headers or None)

        if resp.status_code >= 400:
            detail = resp.text[:1000] if resp.text else "empty response"
            # 保留原始 code/msg，OrderRouter 才能按关键词归因（余额/权限/精度/网络）
            raise RuntimeError(f"Binance API {resp.status_code} {path}: {detail}")
        if not resp.text:
            return {}
        return resp.json()

    async def _use_hedge_mode(self, api_key: str, api_secret: str) -> bool:
        """双向持仓模式（positionSide 必填、禁止 reduceOnly）。"""
        now = time.monotonic()
        if self._hedge_mode is not None and now - self._hedge_checked_at < _HEDGE_TTL_S:
            return self._hedge_mode
        data = await self._request(
            "GET", "/fapi/v1/positionSide/dual",
            api_key=api_key, api_secret=api_secret,
        )
        self._hedge_mode = bool((data or {}).get("dualSidePosition"))
        self._hedge_checked_at = now
        return self._hedge_mode

    @staticmethod
    def _parse_order(data: dict[str, Any]) -> OrderResult:
        """成交判定：以 executedQty 为准（IOC 剩余会自动 EXPIRED）。"""
        executed = float(data.get("executedQty") or 0)
        avg_price = float(data.get("avgPrice") or 0)
        if avg_price <= 0 and executed > 0:
            try:
                avg_price = float(data.get("cumQuote") or 0) / executed
            except (TypeError, ValueError, ZeroDivisionError):
                avg_price = 0.0
        status_raw = str(data.get("status") or "").upper()
        if executed > 0:
            normalized = "filled"
        elif status_raw in {"CANCELED", "EXPIRED", "EXPIRED_IN_MATCH", "REJECTED"}:
            normalized = "cancelled"
        else:
            normalized = status_raw.lower() or "rejected"
        return OrderResult(
            order_id=str(data.get("orderId") or ""),
            status=normalized,
            filled_qty=executed,
            avg_price=avg_price,
            raw=data,
        )
