# bybit 官方客户端（决策 B；★ 2026-11-28 实盘接入）
# Bybit V5 U 本位永续：HMAC-SHA256 签名，GET 签名串 = timestamp + api_key + recv_window + query，
# POST 末尾再拼「与实际发送字节完全一致」的 JSON body（因此统一用 content= 发送）。
# 数量按 lotSizeFilter.qtyStep、价格按 priceFilter.tickSize 向下取整；
# 网络/鉴权/业务错误一律抛 RuntimeError（保留原始 retCode/retMsg），绝不返回假成交。
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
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

logger = logging.getLogger("signal-saas.exchange.bybit")

BYBIT_BASE = "https://api.bybit.com"
# Bybit 要求 recv_window 与签名串中的值一致（毫秒字符串）
RECV_WINDOW = "5000"

# 合约规格进程内缓存（TTL 1 小时）：symbol -> (monotonic 抓取时刻, 规格)
_SPEC_TTL_S = 3600.0
_spec_cache: dict[str, tuple[float, dict[str, Any]]] = {}

# Bybit orderLinkId 规则：^[A-Za-z0-9_-]{1,36}$（非法字符替换、超长截断）
_CLIENT_ID_RE = re.compile(r"[^A-Za-z0-9_-]")

# ── 业务错误码（按 retCode 精确忽略，避免误吞真实失败）──
_LEVERAGE_UNCHANGED = 110043            # leverage not modified：已是目标杠杆
_MARGIN_MODE_LOCKED = (110025, 110026, 110028)  # 保证金/持仓模式未变更（有持仓时常见）
_ORDER_NOT_FOUND = 110001               # order not exist：实时/历史表查无此单


class BybitAPIError(RuntimeError):
    """Bybit 业务错误（retCode != 0）。

    继承 RuntimeError，上层（executor / OrderRouter）无需改动捕获逻辑；
    额外保留 code 供 set_leverage / set_margin_mode 精确忽略「未变更」类错误码。
    """

    def __init__(self, code: int | None, message: str, path: str = "") -> None:
        self.code = code
        self.message = message
        text = f"Bybit API {code}: {message}"
        if path:
            text = f"{text} ({path})"
        super().__init__(text)


def _normalize_symbol(symbol: str) -> str:
    """内部符号统一为 BTCUSDT（去下划线/连字符、大写）。"""
    return (symbol or "").replace("_", "").replace("-", "").upper()


def _decimals(step: str) -> int:
    """步长字符串的小数位（'0.001'→3，'1'→0）。"""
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


def _proxy_url() -> str | None:
    """统一出口代理：与币安/OKX 口径一致；空=直连。"""
    settings = get_settings()
    return settings.binance_proxy_url or settings.browser_proxy_url or None


async def _load_symbol_spec(symbol: str) -> dict[str, Any]:
    """公共接口拉取单合约规格（category=linear）。"""
    kwargs: dict[str, Any] = {"timeout": httpx.Timeout(12.0)}
    proxy = _proxy_url()
    if proxy:
        kwargs["proxy"] = proxy
    async with httpx.AsyncClient(**kwargs) as client:
        try:
            resp = await client.get(
                f"{BYBIT_BASE}/v5/market/instruments-info",
                params={"category": "linear", "symbol": symbol},
            )
        except httpx.HTTPError as exc:
            raise RuntimeError(f"Bybit 合约规格请求失败 {symbol}: {exc}") from exc
    if not resp.text:
        raise RuntimeError(f"Bybit 合约规格返回空响应: {symbol}")
    try:
        data = resp.json()
    except ValueError:
        raise RuntimeError(f"Bybit 合约规格返回非 JSON: {resp.text[:300]}") from None
    code = data.get("retCode")
    if int(code or 0) != 0:
        raise BybitAPIError(int(code or -1), str(data.get("retMsg") or ""), "/v5/market/instruments-info")
    rows = (data.get("result") or {}).get("list") or []
    row = rows[0] if rows else None
    if not isinstance(row, dict):
        raise ValueError(f"Bybit 合约不存在: {symbol}")
    lot = row.get("lotSizeFilter") or {}
    price_filter = row.get("priceFilter") or {}
    qty_step = str(lot.get("qtyStep") or "")
    if not qty_step:
        raise RuntimeError(f"Bybit 合约规格缺少 qtyStep: {symbol}")
    return {
        # U 本位线性永续：1 张 = 1 个标的，面值恒为 1 USDT 计价单位
        "face_value_usdt": 1.0,
        "min_size": float(lot.get("minOrderQty") or 0) or float(qty_step) or 0.0,
        "size_precision": _decimals(qty_step),
        # 实盘下单精度：数量步长 / 价格最小变动
        "qty_step": qty_step,
        "price_tick": str(price_filter.get("tickSize") or "0"),
    }


async def fetch_symbol_spec(symbol: str) -> dict[str, Any]:
    """按内部符号取合约规格（进程内缓存 1 小时）；未知符号抛 ValueError。"""
    raw = _normalize_symbol(symbol)
    now = time.monotonic()
    cached = _spec_cache.get(raw)
    if cached is not None and now - cached[0] < _SPEC_TTL_S:
        return dict(cached[1])
    spec = await _load_symbol_spec(raw)
    _spec_cache[raw] = (time.monotonic(), spec)
    return dict(spec)


class BybitAdapter(ExchangeAdapter):
    """Bybit V5 U 本位永续官方适配器（真实下单，无 mock 分支）。"""

    exchange = "bybit"

    # ── 连接与权限 ──
    async def test_connect(self, api_key: str, api_secret: str, passphrase: str = "") -> bool:
        try:
            await self.fetch_balance(api_key, api_secret)
            return True
        except Exception as exc:  # noqa: BLE001
            logger.warning("bybit test_connect failed: %s", exc)
            return False

    async def fetch_balance(self, api_key: str, api_secret: str, passphrase: str = "") -> list[BalanceItem]:
        data = await self._request(
            "GET", "/v5/account/wallet-balance",
            params={"accountType": "UNIFIED", "coin": "USDT"},
            api_key=api_key, api_secret=api_secret,
        )
        for row in (data or {}).get("list") or []:
            if not isinstance(row, dict):
                continue
            for coin in row.get("coin") or []:
                if not isinstance(coin, dict) or str(coin.get("coin")) != "USDT":
                    continue
                wallet = float(coin.get("walletBalance") or 0)
                locked = float(coin.get("locked") or 0)
                # ★ 统一账户的 availableToWithdraw 可能是空串（无划转权限/风控期间），
                #   此时用 walletBalance - locked 兜底，避免把可用余额误报成 0。
                free_raw = coin.get("availableToWithdraw")
                if free_raw in (None, ""):
                    free = max(0.0, wallet - locked)
                else:
                    free = float(free_raw)
                return [BalanceItem(asset="USDT", free=free, locked=locked)]
        return [BalanceItem(asset="USDT", free=0.0, locked=0.0)]

    async def check_permissions(self, api_key: str, api_secret: str, passphrase: str = "") -> dict[str, bool]:
        """GET /v5/user/query-api 读取 Key 权限位；查询失败必须抛错（不能伪装成无权限）。"""
        data = await self._request(
            "GET", "/v5/user/query-api", api_key=api_key, api_secret=api_secret
        )
        if not isinstance(data, dict):
            raise RuntimeError("Bybit 权限查询返回异常，请检查 API Key 与网络")
        permissions = data.get("permissions") or {}
        contract = {str(x) for x in permissions.get("ContractTrade") or []}
        wallet = {str(x) for x in permissions.get("Wallet") or []}
        # readOnly=1 的 Key 只能读，即便挂了下单权限也禁止实盘交易
        read_only = bool(int(data.get("readOnly") or 0))
        return {
            "read": True,
            "trade": bool({"Order", "Position"} & contract) and not read_only,
            "withdraw": "Withdraw" in wallet,
        }

    # ── 交易 ──
    async def set_leverage(
        self, symbol: str, leverage: int, api_key: str, api_secret: str, passphrase: str = ""
    ) -> None:
        lev = str(max(int(leverage), 1))
        payload = {
            "category": "linear",
            "symbol": self._symbol(symbol),
            "buyLeverage": lev,
            "sellLeverage": lev,
        }
        try:
            await self._request(
                "POST", "/v5/position/set-leverage", payload=payload,
                api_key=api_key, api_secret=api_secret,
            )
        except BybitAPIError as exc:
            # 110043 leverage not modified：已是目标杠杆，属于成功语义
            if exc.code != _LEVERAGE_UNCHANGED:
                raise
            logger.info("bybit set_leverage 已是 %s 倍（110043 忽略）: %s", leverage, symbol)
        logger.info("set_leverage(%s, %s)", symbol, leverage)

    async def set_margin_mode(
        self, symbol: str, mode: str, leverage: int, api_key: str, api_secret: str, passphrase: str = ""
    ) -> None:
        """切换全仓/逐仓（tradeMode 0=cross 1=isolated）。

        ★ 有持仓或挂单时 Bybit 拒绝切换（110025/110026/110028），已是目标模式也会报
          "not modified"；这些情况不能阻断下单（尤其平仓），记录告警后继续。
        """
        lev = str(max(int(leverage), 1))
        payload = {
            "category": "linear",
            "symbol": self._symbol(symbol),
            "tradeMode": 0 if mode == "cross" else 1,
            "buyLeverage": lev,
            "sellLeverage": lev,
        }
        try:
            await self._request(
                "POST", "/v5/position/switch-isolated", payload=payload,
                api_key=api_key, api_secret=api_secret,
            )
        except BybitAPIError as exc:
            msg = str(exc.message or "").lower()
            if exc.code in _MARGIN_MODE_LOCKED or "not modified" in msg:
                logger.warning("bybit switch-isolated 未生效（沿用当前保证金模式）: %s", exc)
                return
            raise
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
        """限价 IOC（滑点保护）/ 市价下单；失败不重试。"""
        raw_symbol = self._symbol(symbol)
        spec = await fetch_symbol_spec(raw_symbol)

        qty_str = _floor_str(qty, spec["qty_step"])
        if Decimal(qty_str) <= 0:
            raise RuntimeError(
                f"Bybit 下单数量按 qtyStep={spec['qty_step']} 取整后为 0: {symbol} qty={qty}"
            )

        is_buy = str(side).lower() == "buy"
        payload: dict[str, Any] = {
            "category": "linear",
            "symbol": raw_symbol,
            "side": "Buy" if is_buy else "Sell",
            "orderType": "Limit",
            "qty": qty_str,
        }
        if price and price > 0:
            # ★ 买向下 / 卖向上：卖单不能因 floor 把保护价压低
            px = round_price_to_tick(price, spec["price_tick"], side)
            if Decimal(px) <= 0:
                raise RuntimeError(
                    f"Bybit 限价按 tickSize={spec['price_tick']} 取整后为 0: {symbol} price={price}"
                )
            # ★ 限价单必须带 timeInForce；IOC = 立即成交、剩余自动撤销（滑点保护口径）
            payload.update({"price": px, "timeInForce": "IOC"})
        else:
            # 市价单不允许传 price / timeInForce
            payload["orderType"] = "Market"

        if client_order_id:
            cid = _CLIENT_ID_RE.sub("-", str(client_order_id))[:36]
            if cid:
                payload["orderLinkId"] = cid

        # ★ 单向/双向是账户级「持仓模式」（3=双向），必须先查：
        #   双向模式用 positionIdx 表达方向（1=多 2=空），且不能传 reduceOnly；
        #   单向模式 positionIdx 固定 0，平仓用 reduceOnly=true。
        if await self._position_mode(raw_symbol, api_key, api_secret) == 3:
            opening_long = is_buy and not reduce_only
            closing_long = (not is_buy) and reduce_only
            payload["positionIdx"] = 1 if (opening_long or closing_long) else 2
        else:
            payload["positionIdx"] = 0
            if reduce_only:
                payload["reduceOnly"] = True

        result = await self._request(
            "POST", "/v5/order/create", payload=payload,
            api_key=api_key, api_secret=api_secret,
        )
        result = result if isinstance(result, dict) else {}
        order_id = str(result.get("orderId") or "")
        if not order_id:
            raise RuntimeError(f"Bybit 下单成功但未返回 orderId: {result}")

        # ★ /v5/order/create 只返回 orderId（不含成交量），必须回查最终状态；
        #   IOC 通常 1 秒内成交，短轮询拿 cumExecQty/avgPrice，绝不凭空填 filled。
        if "cumExecQty" in result or "avgPrice" in result:
            return self._parse_order(result)
        order: OrderResult | None = None
        # 实时表只含未结束委托，已成交/已撤销要到历史表才看得到，且历史表有秒级延迟；
        # 轮询 5 次（约 2 秒）避免把已成交订单误判为 pending。
        for attempt in range(5):
            order = await self.fetch_order(order_id, api_key, api_secret, symbol, passphrase)
            if order is not None and order.status in ("filled", "cancelled"):
                return order
            if attempt < 4:
                await asyncio.sleep(0.4)
        if order is not None:
            return order
        return OrderResult(
            order_id=order_id, status="pending", filled_qty=0.0, avg_price=0.0, raw=result
        )

    async def fetch_order(
        self,
        order_id: str,
        api_key: str,
        api_secret: str,
        symbol: str | None = None,
        passphrase: str = "",
    ) -> OrderResult | None:
        """按交易所订单号或 orderLinkId 查单：实时表查不到再查历史表一次。"""
        params: dict[str, Any] = {"category": "linear"}
        if symbol:
            params["symbol"] = self._symbol(symbol)
        if str(order_id).isdigit():
            params["orderId"] = str(order_id)
        else:
            params["orderLinkId"] = str(order_id)
        row = await self._find_order("/v5/order/realtime", params, api_key, api_secret)
        if row is None:
            row = await self._find_order("/v5/order/history", params, api_key, api_secret)
        if row is None:
            return None
        return self._parse_order(row)

    async def get_position(
        self, symbol: str, api_key: str, api_secret: str, passphrase: str = ""
    ) -> dict[str, Any] | None:
        data = await self._request(
            "GET", "/v5/position/list",
            params={"category": "linear", "symbol": self._symbol(symbol)},
            api_key=api_key, api_secret=api_secret,
        )
        rows = (data or {}).get("list") if isinstance(data, dict) else None
        net = 0.0
        entry_notional = 0.0
        unrealized = 0.0
        mark_price = 0.0
        for row in rows or []:
            if not isinstance(row, dict):
                continue
            try:
                size = float(row.get("size") or 0)
            except (TypeError, ValueError):
                continue
            if size <= 0:
                continue
            sign = self._row_sign(row)
            net += size * sign
            entry_notional += size * float(row.get("avgPrice") or 0)
            unrealized += float(row.get("unrealisedPnl") or 0)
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
        """账户全部非零持仓（立即同步 / 手动仓位归属）。"""
        data = await self._request(
            "GET", "/v5/position/list",
            params={"category": "linear", "settleCoin": "USDT"},
            api_key=api_key, api_secret=api_secret,
        )
        rows = (data or {}).get("list") if isinstance(data, dict) else None
        out: list[PositionItem] = []
        for row in rows or []:
            if not isinstance(row, dict):
                continue
            try:
                size = float(row.get("size") or 0)
            except (TypeError, ValueError):
                continue
            if size <= 0:
                continue
            out.append(
                PositionItem(
                    symbol=_normalize_symbol(str(row.get("symbol") or "")),
                    side="long" if self._row_sign(row) > 0 else "short",
                    qty=size,
                    entry_price=float(row.get("avgPrice") or 0),
                    mark_price=float(row.get("markPrice") or 0),
                    unrealized_pnl=float(row.get("unrealisedPnl") or 0),
                    raw=row,
                )
            )
        return out

    async def get_max_leverage(
        self, symbol: str, api_key: str = "", api_secret: str = "", passphrase: str = ""
    ) -> int | None:
        """风险限额第一档的 maxLeverage（公共接口，无需签名）。"""
        data = await self._request(
            "GET", "/v5/market/risk-limit",
            params={"category": "linear", "symbol": self._symbol(symbol)},
            signed=False,
        )
        rows = (data or {}).get("list") if isinstance(data, dict) else None
        try:
            return int(float(rows[0]["maxLeverage"])) or None
        except (IndexError, KeyError, TypeError, ValueError):
            return None

    async def fetch_funding_fees(
        self, api_key: str, api_secret: str, passphrase: str = "", limit: int = 50
    ) -> list[dict[str, Any]]:
        """资金费流水（/v5/account/transaction-log type=SETTLEMENT）。"""
        data = await self._request(
            "GET", "/v5/account/transaction-log",
            params={
                "accountType": "UNIFIED",
                "category": "linear",
                "type": "SETTLEMENT",
                # Bybit transaction-log 单页上限 50
                "limit": min(max(int(limit), 1), 50),
            },
            api_key=api_key, api_secret=api_secret,
        )
        out: list[dict[str, Any]] = []
        rows = (data or {}).get("list") if isinstance(data, dict) else None
        for row in rows or []:
            if not isinstance(row, dict):
                continue
            # funding 为空时回退 cashFlow（不同账户类型字段填充不一致）
            raw_amount = row.get("funding")
            if raw_amount in (None, ""):
                raw_amount = row.get("cashFlow")
            try:
                amount = float(raw_amount or 0)
            except (TypeError, ValueError):
                continue
            try:
                ts = int(row.get("transactionTime") or 0) or None
            except (TypeError, ValueError):
                ts = None
            out.append(
                {
                    "symbol": _normalize_symbol(str(row.get("symbol") or "")),
                    "amount": amount,
                    "asset": str(row.get("currency") or "USDT"),
                    "time": ts,
                }
            )
        return out

    async def fetch_order_fee(
        self, symbol: str, order_id: str, api_key: str, api_secret: str,
        passphrase: str = "",
    ) -> float | None:
        """成交明细汇总实际手续费（/v5/execution/list.execFee）。"""
        if getattr(self, "mock", False):
            return 0.0
        data = await self._request(
            "GET", "/v5/execution/list",
            params={"category": "linear", "orderId": order_id, "limit": 100},
            api_key=api_key, api_secret=api_secret,
        )
        rows = (data or {}).get("list") if isinstance(data, dict) else None
        matched = [r for r in (rows or []) if str(r.get("orderId")) == str(order_id)]
        if not matched:
            return None
        return sum(abs(float(r.get("execFee") or 0)) for r in matched)

    async def fetch_contract_spec(self, symbol: str) -> dict[str, Any]:
        """★ G08 回退兜底；正常从 ContractSpec 表读取。"""
        spec = await fetch_symbol_spec(symbol)
        return {
            "face_value_usdt": spec["face_value_usdt"],
            "min_size": spec["min_size"],
            "size_precision": spec["size_precision"],
        }

    # ── 请求/解析助手 ──
    @staticmethod
    def _symbol(symbol: str) -> str:
        return _normalize_symbol(symbol)

    @staticmethod
    def _row_sign(row: dict[str, Any]) -> float:
        """持仓行方向：双向模式按 positionIdx（1 多 / 2 空），单向模式按 side。"""
        try:
            idx = int(row.get("positionIdx") or 0)
        except (TypeError, ValueError):
            idx = 0
        if idx == 2:
            return -1.0
        if idx == 1:
            return 1.0
        return -1.0 if str(row.get("side") or "").lower() == "sell" else 1.0

    async def _position_mode(self, symbol: str, api_key: str, api_secret: str) -> int:
        """账户持仓模式：0=单向 3=双向。

        不缓存：适配器实例被多个用户共用，缓存会把 A 账户模式套到 B 账户，
        双向模式下 positionIdx 传错可能反手开仓，代价远大于一次查询。
        """
        data = await self._request(
            "GET", "/v5/position/position-mode",
            params={"category": "linear", "symbol": symbol},
            api_key=api_key, api_secret=api_secret,
        )
        try:
            return int((data or {}).get("mode") or 0)
        except (TypeError, ValueError):
            return 0

    async def _find_order(
        self,
        path: str,
        params: dict[str, Any],
        api_key: str,
        api_secret: str,
    ) -> dict[str, Any] | None:
        try:
            data = await self._request(
                "GET", path, params=params, api_key=api_key, api_secret=api_secret
            )
        except BybitAPIError as exc:
            if exc.code == _ORDER_NOT_FOUND:
                return None
            raise
        rows = (data or {}).get("list") if isinstance(data, dict) else None
        if not rows:
            return None
        first = rows[0]
        return first if isinstance(first, dict) else None

    @staticmethod
    def _parse_order(row: dict[str, Any]) -> OrderResult:
        """成交判定以 cumExecQty 为准：IOC 未成交会变 Cancelled，部分成交仍是真实仓位。"""
        try:
            filled = float(row.get("cumExecQty") or 0)
        except (TypeError, ValueError):
            filled = 0.0
        try:
            avg_price = float(row.get("avgPrice") or 0)
        except (TypeError, ValueError):
            avg_price = 0.0
        if avg_price <= 0 and filled > 0:
            try:
                avg_price = float(row.get("cumExecValue") or 0) / filled
            except (TypeError, ValueError, ZeroDivisionError):
                avg_price = 0.0
        status_raw = str(row.get("orderStatus") or "")
        if filled > 0:
            # PartiallyFilled（含 PartiallyFilledCanceled）只要有成交就按 filled 记账
            status = "filled"
        elif status_raw in {"Cancelled", "Rejected", "PartiallyFilledCanceled", "Deactivated"}:
            status = "cancelled"
        elif status_raw == "Filled":
            status = "filled"
        else:
            status = "pending"
        return OrderResult(
            order_id=str(row.get("orderId") or ""),
            status=status,
            filled_qty=filled,
            avg_price=avg_price,
            raw=row,
        )

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        payload: dict[str, Any] | None = None,
        api_key: str = "",
        api_secret: str = "",
        signed: bool = True,
    ) -> Any:
        """Bybit V5 签名请求。

        ★ 签名串 = timestamp + api_key + recv_window + query_string（+ POST 的 raw body）。
          body 必须用 content= 原样发送，不能改用 json=（二次序列化后字节不同 → 签名失败）。
        """
        query = urlencode({k: v for k, v in (params or {}).items() if v is not None})
        body = (
            json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
            if payload is not None
            else ""
        )
        headers: dict[str, str] = {"Content-Type": "application/json"}
        if signed:
            if not api_key or not api_secret:
                raise RuntimeError("Bybit 私有接口缺少 API Key/Secret")
            ts = str(int(time.time() * 1000))
            sign_payload = f"{ts}{api_key}{RECV_WINDOW}{query}{body}"
            signature = hmac.new(
                api_secret.encode(), sign_payload.encode(), hashlib.sha256
            ).hexdigest()
            headers.update(
                {
                    "X-BAPI-API-KEY": api_key,
                    "X-BAPI-TIMESTAMP": ts,
                    "X-BAPI-RECV-WINDOW": RECV_WINDOW,
                    "X-BAPI-SIGN": signature,
                }
            )

        url = f"{BYBIT_BASE}{path}" + (f"?{query}" if query else "")
        kwargs: dict[str, Any] = {"timeout": httpx.Timeout(12.0)}
        proxy = _proxy_url()
        if proxy:
            kwargs["proxy"] = proxy
        async with httpx.AsyncClient(**kwargs) as client:
            try:
                resp = await client.request(method, url, headers=headers, content=body or None)
            except httpx.HTTPError as exc:
                # 网络层失败同样转 RuntimeError，上层统一按失败归因
                raise RuntimeError(f"Bybit 网络请求失败 {method} {path}: {exc}") from exc

        if not resp.text:
            raise RuntimeError(f"Bybit 返回空响应 HTTP {resp.status_code} {path}")
        try:
            data = resp.json()
        except ValueError:
            # 非 JSON 多为 WAF/网关错误页，保留原始片段便于排查
            raise RuntimeError(
                f"Bybit HTTP {resp.status_code} {path}: {resp.text[:1000]}"
            ) from None
        code = int(data.get("retCode") or 0)
        if code != 0:
            # ★ 统一带原始 retCode/retMsg：OrderRouter 需要原文区分余额/权限/精度/风控
            raise BybitAPIError(code, str(data.get("retMsg") or ""), path)
        if resp.status_code >= 400:
            raise RuntimeError(f"Bybit HTTP {resp.status_code} {path}: {resp.text[:1000]}")
        return data.get("result")
