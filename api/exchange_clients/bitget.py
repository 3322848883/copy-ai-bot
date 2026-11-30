# bitget 官方客户端（决策 B；★ 2026-11-28 实盘接入）
# Bitget V2 U 本位永续：HMAC-SHA256 + Base64 签名（必须 API Passphrase），
# 数量按 volumePlace、价格按 pricePlace 向下取整；支持单向(one_way_mode)/双向(hedge_mode)。
# 网络、鉴权与业务错误一律抛 RuntimeError（保留原始 code/msg），绝不返回假成交。
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json as _json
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
    round_price_to_places,
)

logger = logging.getLogger("signal-saas.exchange.bitget")

BITGET_BASE = "https://api.bitget.com"
PRODUCT_TYPE = "USDT-FUTURES"
MARGIN_COIN = "USDT"

# 合约规格缓存（进程内，1 小时过期；symbol -> spec）
_SPEC_TTL_S = 3600.0
_spec_cache: dict[str, dict[str, Any]] = {}

# clientOid 只允许字母数字，最长 32 位（含 -/_ 等字符会被 Bitget 拒绝）
_CLIENT_ID_RE = re.compile(r"[^A-Za-z0-9]")

# 查不到订单时 Bitget 常见错误码/文案
_ORDER_NOT_FOUND = ("40034", "not exist", "not found", "does not exist")


def _proxy_url() -> str | None:
    """统一出口代理：币安采集代理优先，回退浏览器代理；空=直连。"""
    settings = get_settings()
    return settings.binance_proxy_url or settings.browser_proxy_url or None


def _floor_to_places(value: float | Decimal, places: int) -> str:
    """按小数位向下取整并输出定点字符串（避免浮点 0.30000000000000004）。"""
    quantum = Decimal(1).scaleb(-max(0, int(places)))
    rounded = Decimal(str(value)).quantize(quantum, rounding=ROUND_DOWN)
    return format(rounded, "f")


class BitgetAdapter(ExchangeAdapter):
    """Bitget V2 USDT 永续官方适配器（真实下单，无 mock 分支）。"""

    exchange = "bitget"
    requires_passphrase = True

    def __init__(self) -> None:
        self.settings = get_settings()

    # ── 连接与权限 ──
    async def test_connect(self, api_key: str, api_secret: str, passphrase: str = "") -> bool:
        try:
            await self.fetch_balance(api_key, api_secret, passphrase)
            return True
        except Exception as exc:  # noqa: BLE001
            logger.warning("bitget test_connect failed: %s", exc)
            return False

    async def fetch_balance(self, api_key: str, api_secret: str, passphrase: str = "") -> list[BalanceItem]:
        data = await self._request(
            "GET", "/api/v2/mix/account/accounts",
            params={"productType": PRODUCT_TYPE},
            api_key=api_key, api_secret=api_secret, passphrase=passphrase,
        )
        rows = data if isinstance(data, list) else ([data] if isinstance(data, dict) else [])
        for row in rows:
            if not isinstance(row, dict) or str(row.get("marginCoin")) != MARGIN_COIN:
                continue
            free = float(row.get("available") or 0)
            equity = float(row.get("accountEquity") or 0)
            # 账户权益 - 可用 = 保证金/挂单冻结；异常负值归零，避免上层算出负余额
            return [BalanceItem(asset=MARGIN_COIN, free=free, locked=max(0.0, equity - free))]
        return [BalanceItem(asset=MARGIN_COIN, free=0.0, locked=0.0)]

    async def check_permissions(self, api_key: str, api_secret: str, passphrase: str = "") -> dict[str, bool]:
        """GET /api/v2/user/verify：data 可能是 dict 或字符串，按关键词解析权限位。

        ★ Bitget 该接口的返回结构并不稳定（不同账号/灰度返回 dict、str 或嵌套列表），
        取不到 auth/permissions/userAuth 时按「只读 + 交易、无提现」放行并告警；
        一旦解析出 withdraw=True 必须如实返回，由上层拒绝绑定。
        """
        data = await self._request(
            "GET", "/api/v2/user/verify",
            api_key=api_key, api_secret=api_secret, passphrase=passphrase,
        )
        text = self._permission_text(data)
        low = text.lower()
        has_read = "read" in low
        has_trade = "trade" in low
        has_withdraw = "withdraw" in low
        if not (has_read or has_trade or has_withdraw):
            logger.warning(
                "Bitget 未返回可解析的权限位（%r），按只读+交易、无提权处理", data
            )
            return {"read": True, "trade": True, "withdraw": False}
        return {"read": has_read, "trade": has_trade, "withdraw": has_withdraw}

    @staticmethod
    def _permission_text(data: Any) -> str:
        """把 auth/permissions/userAuth（字符串或数组）拍平成关键词文本。"""
        if isinstance(data, str):
            return data
        if not isinstance(data, dict):
            return str(data or "")
        parts: list[str] = []
        for key in ("auth", "permissions", "userAuth"):
            value = data.get(key)
            if isinstance(value, str):
                parts.append(value)
            elif isinstance(value, (list, tuple)):
                parts.append(" ".join(str(x) for x in value if x is not None))
        return " ".join(parts)

    # ── 交易 ──
    async def set_leverage(
        self, symbol: str, leverage: int, api_key: str, api_secret: str, passphrase: str = ""
    ) -> None:
        """设置杠杆；双向持仓时 Bitget 可能要求 holdSide，报错提到则两侧各试一次。"""
        payload = {
            "symbol": self._symbol(symbol),
            "productType": PRODUCT_TYPE,
            "marginCoin": MARGIN_COIN,
            "leverage": str(int(leverage)),
        }
        try:
            await self._request(
                "POST", "/api/v2/mix/account/set-leverage", payload=payload,
                api_key=api_key, api_secret=api_secret, passphrase=passphrase,
            )
        except RuntimeError as exc:
            msg = str(exc)
            low = msg.lower()
            if "not modified" in low or "no need" in low:
                return
            if "holdside" in low:
                for hold_side in ("long", "short"):
                    try:
                        await self._request(
                            "POST", "/api/v2/mix/account/set-leverage",
                            payload={**payload, "holdSide": hold_side},
                            api_key=api_key, api_secret=api_secret, passphrase=passphrase,
                        )
                    except RuntimeError as inner:
                        # 单侧失败不阻断（另一侧可能已设置好，或该方向无仓位限制）
                        logger.warning("bitget set-leverage %s %s 失败（忽略）: %s", symbol, hold_side, inner)
                return
            raise
        logger.info("set_leverage(%s, %s)", symbol, leverage)

    async def set_margin_mode(
        self, symbol: str, mode: str, leverage: int, api_key: str, api_secret: str, passphrase: str = ""
    ) -> None:
        """切换逐仓/全仓。

        ★ 有持仓时 Bitget 不允许切换（返回 cannot/not modified/already），
        此时必须告警后继续，否则平仓链路会被保证金模式切换卡死。
        """
        margin_mode = "isolated" if mode == "isolated" else "crossed"
        payload = {
            "symbol": self._symbol(symbol),
            "productType": PRODUCT_TYPE,
            "marginCoin": MARGIN_COIN,
            "marginMode": margin_mode,
        }
        try:
            await self._request(
                "POST", "/api/v2/mix/account/set-margin-mode", payload=payload,
                api_key=api_key, api_secret=api_secret, passphrase=passphrase,
            )
        except RuntimeError as exc:
            low = str(exc).lower()
            if "not modified" in low or "already" in low or "cannot" in low:
                logger.warning("bitget marginMode 切换被拒绝（沿用当前模式）: %s", exc)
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
        price: float | None = None,
        client_order_id: str | None = None,
        passphrase: str = "",
    ) -> OrderResult:
        """限价 IOC（滑点保护）/ 市价单；失败不重试。"""
        raw_symbol = self._symbol(symbol)
        spec = await self._fetch_spec(raw_symbol)

        size = _floor_to_places(qty, int(spec["size_precision"]))
        if Decimal(size) <= 0:
            raise RuntimeError(
                f"Bitget 下单数量按 volumePlace={spec['size_precision']} 取整后为 0: "
                f"{symbol} qty={qty}"
            )

        order_side = "buy" if str(side).lower() == "buy" else "sell"
        payload: dict[str, Any] = {
            "symbol": raw_symbol,
            "productType": PRODUCT_TYPE,
            "marginMode": "isolated" if margin_mode == "isolated" else "crossed",
            "marginCoin": MARGIN_COIN,
            "size": size,
            "side": order_side,
        }
        if price and price > 0:
            # ★ 买向下 / 卖向上：卖单不能因 floor 把保护价压低
            limit_price = round_price_to_places(price, int(spec["price_precision"]), order_side)
            if Decimal(limit_price) <= 0:
                raise RuntimeError(
                    f"Bitget 限价按 pricePlace={spec['price_precision']} 取整后为 0: "
                    f"{symbol} price={price}"
                )
            payload.update({"orderType": "limit", "price": limit_price, "force": "ioc"})
        else:
            payload["orderType"] = "market"

        if client_order_id:
            cid = _CLIENT_ID_RE.sub("", client_order_id)[:32]
            if cid:
                payload["clientOid"] = cid

        # ★ 双向持仓用 holdSide 表达开/平仓方向，禁止 reduceOnly；单向模式用 tradeSide。
        if await self._is_hedge_mode(raw_symbol, api_key, api_secret, passphrase):
            opening_long = order_side == "buy" and not reduce_only
            closing_long = order_side == "sell" and reduce_only
            # 买开/卖平 = long，卖开/买平 = short
            payload["holdSide"] = "long" if (opening_long or closing_long) else "short"
        else:
            payload["tradeSide"] = "close" if reduce_only else "open"
            if reduce_only:
                payload["reduceOnly"] = "true"

        data = await self._request(
            "POST", "/api/v2/mix/order/place-order", payload=payload,
            api_key=api_key, api_secret=api_secret, passphrase=passphrase,
        )
        row = data if isinstance(data, dict) else (
            data[0] if isinstance(data, list) and data and isinstance(data[0], dict) else {}
        )
        order_id = str(row.get("orderId") or "")
        if not order_id:
            raise RuntimeError(f"Bitget 下单返回缺少 orderId: {data!r}")

        # ★ place-order 一般只返回 orderId，不含成交量；必须回查订单详情确认是否成交。
        #   IOC 通常即时成交，但详情接口可能有毫秒级延迟，短重试 3 次。
        if not any(k in row for k in ("baseVolume", "priceAvg", "state", "totalFillQty")):
            result: OrderResult | None = None
            for attempt in range(3):
                result = await self.fetch_order(order_id, api_key, api_secret, symbol, passphrase)
                if result is not None and result.status in ("filled", "cancelled"):
                    return result
                if attempt < 2:
                    await asyncio.sleep(0.25)
            if result is not None:
                return result
            return OrderResult(
                order_id=order_id, status="pending", filled_qty=0.0, avg_price=0.0,
                raw=row,
            )

        return self._parse_order(row)

    async def fetch_order(
        self,
        order_id: str,
        api_key: str,
        api_secret: str,
        symbol: str | None = None,
        passphrase: str = "",
    ) -> OrderResult | None:
        """按 orderId 或 clientOid 查单（Bitget 查询必须带 symbol）。"""
        if not symbol:
            logger.warning("bitget fetch_order 缺少 symbol，无法查询: %s", order_id)
            return None
        params: dict[str, Any] = {
            "symbol": self._symbol(symbol),
            "productType": PRODUCT_TYPE,
        }
        # orderId 为纯数字；自定义 clientOid 为字母数字，走 clientOid 查询
        if str(order_id).isdigit():
            params["orderId"] = order_id
        else:
            params["clientOid"] = order_id
        try:
            data = await self._request(
                "GET", "/api/v2/mix/order/detail", params=params,
                api_key=api_key, api_secret=api_secret, passphrase=passphrase,
            )
        except RuntimeError as exc:
            low = str(exc).lower()
            if any(k in low for k in _ORDER_NOT_FOUND):
                return None
            raise
        row = data if isinstance(data, dict) else (data[0] if isinstance(data, list) and data else None)
        if not isinstance(row, dict) or not row.get("orderId"):
            return None
        return self._parse_order(row)

    async def get_position(
        self, symbol: str, api_key: str, api_secret: str, passphrase: str = ""
    ) -> dict[str, Any] | None:
        """单合约持仓：single-position 的 data 可能是 list 或单对象，需聚合双向两条。"""
        data = await self._request(
            "GET", "/api/v2/mix/position/single-position",
            params={
                "symbol": self._symbol(symbol),
                "productType": PRODUCT_TYPE,
                "marginCoin": MARGIN_COIN,
            },
            api_key=api_key, api_secret=api_secret, passphrase=passphrase,
        )
        rows = data if isinstance(data, list) else ([data] if isinstance(data, dict) else [])
        net = 0.0
        entry_notional = 0.0
        unrealized = 0.0
        mark_price = 0.0
        for row in rows:
            if not isinstance(row, dict):
                continue
            try:
                total = float(row.get("total") or 0)
            except (TypeError, ValueError):
                continue
            if total <= 0:
                continue
            # Bitget 的 total 恒为正数，方向必须由 holdSide 判断（空头累加为负）
            sign = -1.0 if str(row.get("holdSide") or "").lower() == "short" else 1.0
            net += total * sign
            entry_notional += total * float(row.get("averageOpenPrice") or 0)
            unrealized += float(row.get("unrealizedPL") or 0)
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
        """账户全部非零持仓（同步/归属用）。"""
        data = await self._request(
            "GET", "/api/v2/mix/position/all-position",
            params={"productType": PRODUCT_TYPE, "marginCoin": MARGIN_COIN},
            api_key=api_key, api_secret=api_secret, passphrase=passphrase,
        )
        out: list[PositionItem] = []
        for row in data if isinstance(data, list) else []:
            if not isinstance(row, dict):
                continue
            try:
                total = float(row.get("total") or 0)
            except (TypeError, ValueError):
                continue
            if total <= 0:
                continue
            out.append(
                PositionItem(
                    symbol=str(row.get("symbol") or "").replace("_", "").upper(),
                    side="short" if str(row.get("holdSide") or "").lower() == "short" else "long",
                    qty=total,
                    entry_price=float(row.get("averageOpenPrice") or 0),
                    mark_price=float(row.get("markPrice") or 0),
                    unrealized_pnl=float(row.get("unrealizedPL") or 0),
                    raw=row,
                )
            )
        return out

    async def get_max_leverage(
        self, symbol: str, api_key: str = "", api_secret: str = "", passphrase: str = ""
    ) -> int | None:
        """该合约允许的最大杠杆（公共 contracts 接口的 maxLever）。"""
        try:
            spec = await self._fetch_spec(self._symbol(symbol))
            value = int(float(spec.get("max_leverage") or 0))
        except (TypeError, ValueError, RuntimeError) as exc:
            logger.warning("bitget get_max_leverage(%s) 失败: %s", symbol, exc)
            return None
        return value or None

    async def fetch_funding_fees(
        self, api_key: str, api_secret: str, passphrase: str = "", limit: int = 50
    ) -> list[dict[str, Any]]:
        """资金费流水（account/bill，businessType=contract_settle_fee）。"""
        data = await self._request(
            "GET", "/api/v2/mix/account/bill",
            params={
                "productType": PRODUCT_TYPE,
                "coin": MARGIN_COIN,
                "businessType": "contract_settle_fee",
                "limit": str(min(max(int(limit), 1), 100)),
            },
            api_key=api_key, api_secret=api_secret, passphrase=passphrase,
        )
        if isinstance(data, dict):
            rows = data.get("list") or []
        elif isinstance(data, list):
            rows = data
        else:
            logger.warning("bitget bill 返回结构无法解析: %r", data)
            return []
        out: list[dict[str, Any]] = []
        try:
            for row in rows:
                if not isinstance(row, dict):
                    continue
                try:
                    amount = float(row.get("amount") or 0)
                except (TypeError, ValueError):
                    continue
                try:
                    ts = int(row.get("cTime") or 0) or None
                except (TypeError, ValueError):
                    ts = None
                out.append(
                    {
                        "symbol": str(row.get("symbol") or "").replace("_", "").upper(),
                        "amount": amount,
                        "asset": str(row.get("coin") or MARGIN_COIN),
                        "time": ts,
                    }
                )
        except (TypeError, AttributeError) as exc:
            # 接口成功但结构变化时不影响主流程，返回空列表并告警
            logger.warning("bitget bill 解析失败: %s", exc)
            return []
        return out

    async def fetch_order_fee(
        self, symbol: str, order_id: str, api_key: str, api_secret: str,
        passphrase: str = "",
    ) -> float | None:
        """成交明细汇总实际手续费（/api/v2/mix/order/fills.fee）。"""
        if getattr(self, "mock", False):
            return 0.0
        data = await self._request(
            "GET", "/api/v2/mix/order/fills",
            params={"productType": PRODUCT_TYPE, "orderId": order_id, "limit": "100"},
            api_key=api_key, api_secret=api_secret, passphrase=passphrase,
        )
        if isinstance(data, dict):
            rows = data.get("fillList") or data.get("list") or []
        elif isinstance(data, list):
            rows = data
        else:
            rows = []
        matched = [r for r in rows if str(r.get("orderId")) == str(order_id)]
        if not matched:
            return None
        usdt_rows = [
            r for r in matched if str(r.get("feeCoin") or MARGIN_COIN).upper() == MARGIN_COIN
        ]
        if not usdt_rows:
            return None
        return sum(abs(float(r.get("fee") or 0)) for r in usdt_rows)

    async def fetch_contract_spec(self, symbol: str) -> dict[str, Any]:
        """合约规格（主要作为 G08 回退兜底；正常从 ContractSpec 表读取）。"""
        spec = await self._fetch_spec(self._symbol(symbol))
        return {
            "face_value_usdt": spec["face_value_usdt"],
            "min_size": spec["min_size"],
            "size_precision": spec["size_precision"],
        }

    # ── 规格/持仓模式/请求助手 ──
    @staticmethod
    def _symbol(symbol: str) -> str:
        return (symbol or "").replace("_", "").replace("-", "").upper()

    async def _fetch_spec(self, symbol: str) -> dict[str, Any]:
        """拉取并缓存单合约规格（volumePlace=数量小数位，pricePlace=价格小数位）。"""
        now = time.monotonic()
        cached = _spec_cache.get(symbol)
        if cached is not None and now - float(cached.get("_ts") or 0.0) < _SPEC_TTL_S:
            return cached

        data = await self._request(
            "GET", "/api/v2/mix/market/contracts",
            params={"productType": PRODUCT_TYPE, "symbol": symbol},
        )
        rows = data if isinstance(data, list) else ([data] if isinstance(data, dict) else [])
        row = rows[0] if rows else None
        if not isinstance(row, dict) or not row:
            raise RuntimeError(f"Bitget 合约规格不存在: {symbol}")
        try:
            spec = {
                "min_size": float(row.get("minTradeNum") or 0) or 0.0,
                "size_precision": int(float(row.get("volumePlace") or 0)),
                "price_precision": int(float(row.get("pricePlace") or 0)),
                # 一张合约对应的基础币数量；缺省按 1 处理（避免除零）
                "face_value_usdt": float(row.get("sizeMultiplier") or 1.0) or 1.0,
                "max_leverage": float(row.get("maxLever") or 0) or 0.0,
                "_ts": now,
            }
        except (TypeError, ValueError) as exc:
            raise RuntimeError(f"Bitget 合约规格解析失败 {symbol}: {exc}") from exc
        _spec_cache[symbol] = spec
        return spec

    async def _is_hedge_mode(
        self, symbol: str, api_key: str, api_secret: str, passphrase: str
    ) -> bool:
        """账户持仓模式（one_way_mode / hedge_mode）；取不到按单向处理。"""
        try:
            data = await self._request(
                "GET", "/api/v2/mix/account/account",
                params={
                    "symbol": symbol,
                    "productType": PRODUCT_TYPE,
                    "marginCoin": MARGIN_COIN,
                },
                api_key=api_key, api_secret=api_secret, passphrase=passphrase,
            )
        except RuntimeError as exc:
            logger.warning("bitget posMode 查询失败，按单向模式处理: %s", exc)
            return False
        row = data if isinstance(data, dict) else {}
        return str(row.get("posMode") or "").lower() == "hedge_mode"

    @staticmethod
    def _parse_order(row: dict[str, Any]) -> OrderResult:
        """成交判定：以 baseVolume 为准（base 币数量，不是张数）。"""
        try:
            filled = float(row.get("baseVolume") or 0)
        except (TypeError, ValueError):
            filled = 0.0
        try:
            avg_price = float(row.get("priceAvg") or 0)
        except (TypeError, ValueError):
            avg_price = 0.0
        state = str(row.get("state") or "").lower()
        if filled > 0:
            status = "filled"
        elif state in ("canceled", "cancelled"):
            status = "cancelled"
        elif state == "filled":
            status = "filled"
        elif state == "partially_filled":
            status = "partially_filled"
        elif state == "live":
            status = "live"
        else:
            status = state or "pending"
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
        passphrase: str = "",
    ) -> Any:
        """Bitget V2 签名请求：timestamp + method + requestPath(含 query) + body。"""
        query = urlencode({k: v for k, v in (params or {}).items() if v is not None})
        request_path = path + (f"?{query}" if query else "")
        # ★ POST 必须用 content= 发送与签名完全一致的字节，json= 二次序列化会签名不匹配
        body = (
            _json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
            if payload is not None
            else ""
        )

        headers: dict[str, str] = {"Content-Type": "application/json"}
        if api_key:
            ts = str(int(time.time() * 1000))
            sign_str = f"{ts}{method.upper()}{request_path}{body}"
            digest = hmac.new(api_secret.encode(), sign_str.encode(), hashlib.sha256).digest()
            headers.update(
                {
                    "ACCESS-KEY": api_key,
                    "ACCESS-TIMESTAMP": ts,
                    "ACCESS-PASSPHRASE": passphrase,
                    "ACCESS-SIGN": base64.b64encode(digest).decode(),
                }
            )

        url = f"{BITGET_BASE}{path}" + (f"?{query}" if query else "")
        kwargs: dict[str, Any] = {"timeout": httpx.Timeout(12.0)}
        proxy = _proxy_url()
        if proxy:
            kwargs["proxy"] = proxy
        try:
            async with httpx.AsyncClient(**kwargs) as client:
                resp = await client.request(
                    method, url, headers=headers, content=body or None
                )
        except httpx.HTTPError as exc:
            raise RuntimeError(f"Bitget 网络请求失败 {method} {path}: {exc}") from exc

        if resp.status_code >= 400:
            # 优先解析 Bitget 原始 code/msg，上层才能按权限/精度/余额关键词归因
            code = msg = ""
            try:
                err = resp.json()
                code = str(err.get("code") or "")
                msg = str(err.get("msg") or "")
            except ValueError:
                pass
            if code:
                raise RuntimeError(f"Bitget API {code}: {msg} (HTTP {resp.status_code} {path})")
            raise RuntimeError(
                f"Bitget HTTP {resp.status_code} {path}: {(resp.text or 'empty response')[:1000]}"
            )

        if not resp.text:
            return {}
        try:
            data = resp.json()
        except ValueError:
            raise RuntimeError(f"Bitget 返回非 JSON: {(resp.text or '')[:300]}") from None

        code = str(data.get("code") or "")
        if code != "00000":
            raise RuntimeError(f"Bitget API {code}: {data.get('msg') or ''}")
        return data.get("data")
