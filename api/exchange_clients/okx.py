# okx 官方客户端（决策 B；★ 2026-11-28 实盘接入）
# OKX V5 U 本位永续：HMAC-SHA256 + Base64 签名（需 API Passphrase），
# 数量按 lotSz、价格按 tickSz 向下取整；支持单向(net_mode)/双向(long_short_mode)持仓。
# 网络与业务错误一律抛 RuntimeError，绝不返回假成交。
from __future__ import annotations

import base64
import hashlib
import hmac
import logging
import re
import time
from datetime import datetime, timezone
from decimal import ROUND_DOWN, Decimal
from typing import Any

import httpx

from api.core.config import get_settings
from api.exchange_clients.base import (
    BalanceItem,
    ExchangeAdapter,
    OrderResult,
    PositionItem,
    round_price_to_tick,
)

logger = logging.getLogger("signal-saas.exchange.okx")

OKX_BASE = "https://www.okx.com"
_SPEC_TTL_S = 3600.0
_spec_cache: dict[str, dict[str, Any]] = {}
_spec_fetched_at = 0.0

# clOrdId 只允许字母数字，1~32 位
_CLIENT_ID_RE = re.compile(r"[^A-Za-z0-9]")


def _decimals(step: str) -> int:
    if "." in step:
        return max(0, len(step.split(".", 1)[1].rstrip("0")))
    return 0


def _floor_str(value: float | Decimal, step: str) -> str:
    """按交易所步长向下取整（避免浮点尾差）。"""
    step_dec = Decimal(str(step))
    raw = Decimal(str(value))
    if step_dec <= 0:
        return format(raw.normalize(), "f")
    qty = (raw / step_dec).to_integral_value(rounding=ROUND_DOWN) * step_dec
    return f"{qty:.{_decimals(str(step))}f}"


def _proxy_url() -> str | None:
    settings = get_settings()
    return settings.binance_proxy_url or settings.browser_proxy_url or None


async def _load_swap_specs() -> dict[str, dict[str, Any]]:
    """拉取全部 USDT 永续合约规格（每小时刷新）。"""
    global _spec_cache, _spec_fetched_at
    kwargs: dict[str, Any] = {"timeout": httpx.Timeout(12.0)}
    proxy = _proxy_url()
    if proxy:
        kwargs["proxy"] = proxy
    async with httpx.AsyncClient(**kwargs) as client:
        resp = await client.get(
            f"{OKX_BASE}/api/v5/public/instruments", params={"instType": "SWAP"}
        )
        resp.raise_for_status()
        payload = resp.json()
    specs: dict[str, dict[str, Any]] = {}
    for row in payload.get("data", []) or []:
        inst_id = str(row.get("instId") or "")
        if not inst_id.endswith("-USDT-SWAP"):
            continue
        symbol = inst_id.replace("-USDT-SWAP", "").replace("-", "").upper()
        lot = str(row.get("lotSz") or "1")
        specs[symbol] = {
            # ctVal = 每张合约的基础币数量（如 BTC 0.01），与平台 face 语义一致
            "face_value_usdt": float(row.get("ctVal") or 1),
            "min_size": float(row.get("minSz") or 0) or float(lot) or 1.0,
            "size_precision": _decimals(lot),
            "lot_size": lot,
            "price_tick": str(row.get("tickSz") or "0.1"),
            "max_leverage": row.get("lever"),
        }
    _spec_cache = specs
    _spec_fetched_at = time.monotonic()
    return specs


async def fetch_contract_spec_okx(symbol: str) -> dict[str, Any]:
    """公共接口取 OKX 合约规格（模拟盘/实盘共用真实精度）。"""
    raw = (symbol or "").replace("_", "").upper()
    now = time.monotonic()
    if not _spec_cache or now - _spec_fetched_at > _SPEC_TTL_S:
        await _load_swap_specs()
    info = _spec_cache.get(raw)
    if info is None:
        raise ValueError(f"OKX 合约不存在: {symbol}")
    return {
        "face_value_usdt": info["face_value_usdt"],
        "min_size": info["min_size"],
        "size_precision": info["size_precision"],
    }


class OkxAdapter(ExchangeAdapter):
    """OKX V5 USDT 永续官方适配器（真实下单，无 mock 分支）。"""

    exchange = "okx"
    requires_passphrase = True

    def __init__(self) -> None:
        self.settings = get_settings()
        self._pos_mode: str | None = None
        self._pos_mode_at = 0.0

    # ── 连接与权限 ──
    async def test_connect(self, api_key: str, api_secret: str, passphrase: str = "") -> bool:
        try:
            await self.fetch_balance(api_key, api_secret, passphrase)
            return True
        except Exception as exc:  # noqa: BLE001
            logger.warning("okx test_connect failed: %s", exc)
            return False

    async def fetch_balance(self, api_key: str, api_secret: str, passphrase: str = "") -> list[BalanceItem]:
        data = await self._request(
            "GET", "/api/v5/account/balance", params={"ccy": "USDT"},
            api_key=api_key, api_secret=api_secret, passphrase=passphrase,
        )
        rows = data if isinstance(data, list) else []
        for row in rows:
            for detail in row.get("details") or []:
                if str(detail.get("ccy")) != "USDT":
                    continue
                free = float(detail.get("availBal") or detail.get("availEq") or 0)
                frozen = float(detail.get("frozenBal") or 0)
                return [BalanceItem(asset="USDT", free=free, locked=frozen)]
        return [BalanceItem(asset="USDT", free=0.0, locked=0.0)]

    async def check_permissions(self, api_key: str, api_secret: str, passphrase: str = "") -> dict[str, bool]:
        """GET /account/config 的 perm 字段（read_only / trade / withdraw）。"""
        data = await self._request(
            "GET", "/api/v5/account/config",
            api_key=api_key, api_secret=api_secret, passphrase=passphrase,
        )
        row = data[0] if isinstance(data, list) and data else (data if isinstance(data, dict) else {})
        perms = {p.strip() for p in str(row.get("perm") or "").split(",") if p.strip()}
        # OKX 的 perm 形如 "read_only,trade"；trade 已隐含读权限
        return {
            "read": bool(perms),
            "trade": "trade" in perms and "read_only" not in perms,
            "withdraw": "withdraw" in perms,
        }

    # ── 交易 ──
    async def set_leverage(
        self, symbol: str, leverage: int, api_key: str, api_secret: str, passphrase: str = ""
    ) -> None:
        await self._set_leverage_with_mode(symbol, leverage, "cross", api_key, api_secret, passphrase)
        logger.info("set_leverage(%s, %s)", symbol, leverage)

    async def set_margin_mode(
        self, symbol: str, mode: str, leverage: int, api_key: str, api_secret: str, passphrase: str = ""
    ) -> None:
        """OKX 的保证金模式随 set-leverage 的 mgnMode 一起生效（无独立切换接口）。"""
        await self._set_leverage_with_mode(
            symbol, leverage, "isolated" if mode == "isolated" else "cross",
            api_key, api_secret, passphrase,
        )
        logger.info("set_margin_mode(%s, %s, lev=%s)", symbol, mode, leverage)

    async def _set_leverage_with_mode(
        self, symbol: str, leverage: int, mgn_mode: str, api_key: str, api_secret: str, passphrase: str
    ) -> None:
        inst_id = self._inst_id(symbol)
        payload: dict[str, Any] = {
            "instId": inst_id,
            "lever": str(max(int(leverage), 1)),
            "mgnMode": mgn_mode,
        }
        # 双向持仓 + 逐仓模式必须分别指定 long / short；任一失败不阻断（另一侧可能已设置）
        if mgn_mode == "isolated" and await self._is_long_short_mode(api_key, api_secret, passphrase):
            for pos_side in ("long", "short"):
                try:
                    await self._request(
                        "POST", "/api/v5/account/set-leverage",
                        payload={**payload, "posSide": pos_side},
                        api_key=api_key, api_secret=api_secret, passphrase=passphrase,
                    )
                except RuntimeError as exc:
                    logger.warning("okx set-leverage %s %s 失败（忽略）: %s", inst_id, pos_side, exc)
            return
        await self._request(
            "POST", "/api/v5/account/set-leverage", payload=payload,
            api_key=api_key, api_secret=api_secret, passphrase=passphrase,
        )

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
        spec = await fetch_symbol_info(symbol)
        size = _floor_str(qty, spec["lot_size"])
        if Decimal(size) <= 0:
            raise RuntimeError(f"OKX 下单数量按 lotSz={spec['lot_size']} 取整后为 0: {symbol} qty={qty}")

        payload: dict[str, Any] = {
            "instId": self._inst_id(symbol),
            "tdMode": "isolated" if margin_mode == "isolated" else "cross",
            "side": "buy" if str(side).lower() == "buy" else "sell",
            "sz": size,
        }
        if price and price > 0:
            tick = spec["price_tick"]
            # ★ 买向下 / 卖向上：卖单不能因 floor 把保护价压低
            px = round_price_to_tick(price, tick, side)
            if Decimal(px) <= 0:
                raise RuntimeError(f"OKX 限价按 tickSz={tick} 取整后为 0: {symbol} price={price}")
            payload.update({"ordType": "ioc", "px": px})
        else:
            payload["ordType"] = "market"

        if client_order_id:
            cid = _CLIENT_ID_RE.sub("", client_order_id)[:32]
            if cid:
                payload["clOrdId"] = cid

        if await self._is_long_short_mode(api_key, api_secret, passphrase):
            opening_long = payload["side"] == "buy" and not reduce_only
            closing_long = payload["side"] == "sell" and reduce_only
            payload["posSide"] = "long" if (opening_long or closing_long) else "short"
        elif reduce_only:
            payload["reduceOnly"] = "true"

        data = await self._request(
            "POST", "/api/v5/trade/order", payload=payload,
            api_key=api_key, api_secret=api_secret, passphrase=passphrase,
        )
        row = data[0] if isinstance(data, list) and data else {}
        s_code = str(row.get("sCode") or "0")
        if s_code not in ("0", ""):
            raise RuntimeError(f"OKX 下单被拒 {s_code}: {row.get('sMsg') or ''}")
        order_id = str(row.get("ordId") or "")
        # IOC 通常即时成交，但下单响应不带成交量，需回查；lite 状态给 3 次短重试
        result = None
        for attempt in range(3):
            result = await self.fetch_order(order_id, api_key, api_secret, symbol, passphrase)
            if result is not None and result.status in ("filled", "cancelled"):
                return result
            if attempt < 2:
                import asyncio

                await asyncio.sleep(0.3)
        if result is not None:
            return result
        return OrderResult(
            order_id=order_id, status="pending", filled_qty=0.0, avg_price=0.0,
            raw=row if isinstance(row, dict) else {},
        )

    async def fetch_order(
        self,
        order_id: str,
        api_key: str,
        api_secret: str,
        symbol: str | None = None,
        passphrase: str = "",
    ) -> OrderResult | None:
        """按 ordId 或 clOrdId 查单（OKX 必须带 instId）。"""
        if not symbol:
            logger.warning("okx fetch_order 缺少 symbol，无法查询: %s", order_id)
            return None
        params: dict[str, Any] = {"instId": self._inst_id(symbol)}
        if str(order_id).isdigit():
            params["ordId"] = order_id
        else:
            params["clOrdId"] = order_id
        try:
            data = await self._request(
                "GET", "/api/v5/trade/order", params=params,
                api_key=api_key, api_secret=api_secret, passphrase=passphrase,
            )
        except RuntimeError as exc:
            # 51603 / order does not exist：本地 pending 但交易所无单
            if "51603" in str(exc) or "does not exist" in str(exc).lower():
                return None
            raise
        row = data[0] if isinstance(data, list) and data else None
        if not isinstance(row, dict) or not row.get("ordId"):
            return None
        return self._parse_order(row)

    async def get_position(
        self, symbol: str, api_key: str, api_secret: str, passphrase: str = ""
    ) -> dict[str, Any] | None:
        data = await self._request(
            "GET", "/api/v5/account/positions", params={"instId": self._inst_id(symbol)},
            api_key=api_key, api_secret=api_secret, passphrase=passphrase,
        )
        pos = self._merge_positions(data if isinstance(data, list) else [])
        if pos is None:
            return None
        pos["symbol"] = symbol
        return pos

    async def fetch_positions(
        self, api_key: str, api_secret: str, passphrase: str = ""
    ) -> list[PositionItem]:
        data = await self._request(
            "GET", "/api/v5/account/positions", params={"instType": "SWAP"},
            api_key=api_key, api_secret=api_secret, passphrase=passphrase,
        )
        out: list[PositionItem] = []
        for row in data if isinstance(data, list) else []:
            if not isinstance(row, dict):
                continue
            try:
                qty = abs(float(row.get("pos") or 0))
            except (TypeError, ValueError):
                continue
            if qty <= 0:
                continue
            pos_side = str(row.get("posSide") or "")
            side = "short" if pos_side == "short" else "long"
            inst_id = str(row.get("instId") or "")
            out.append(
                PositionItem(
                    symbol=inst_id.replace("-USDT-SWAP", "").replace("-", "").upper(),
                    side=side,
                    qty=qty,
                    entry_price=float(row.get("avgPx") or 0),
                    mark_price=float(row.get("markPx") or 0),
                    unrealized_pnl=float(row.get("upl") or 0),
                    raw=row,
                )
            )
        return out

    async def get_max_leverage(
        self, symbol: str, api_key: str = "", api_secret: str = "", passphrase: str = ""
    ) -> int | None:
        try:
            info = await fetch_symbol_info(symbol)
            return int(float(info.get("max_leverage"))) or None
        except (TypeError, ValueError, RuntimeError, OSError):
            return None

    async def fetch_funding_fees(
        self, api_key: str, api_secret: str, passphrase: str = "", limit: int = 50
    ) -> list[dict[str, Any]]:
        """资金费流水（account/bills type=8）。"""
        data = await self._request(
            "GET", "/api/v5/account/bills",
            params={"instType": "SWAP", "type": "8", "limit": min(max(int(limit), 1), 100)},
            api_key=api_key, api_secret=api_secret, passphrase=passphrase,
        )
        out: list[dict[str, Any]] = []
        for row in data if isinstance(data, list) else []:
            if not isinstance(row, dict):
                continue
            try:
                # ★ 资金费金额取 balChg（本次余额变动）；bal 是变动后的余额，不能当金额
                amount = float(row.get("balChg") or 0)
            except (TypeError, ValueError):
                continue
            inst_id = str(row.get("instId") or "")
            out.append(
                {
                    "symbol": inst_id.replace("-USDT-SWAP", "").replace("-", "").upper(),
                    "amount": amount,
                    "asset": str(row.get("ccy") or "USDT"),
                    "time": int(row.get("ts") or 0) or None,
                }
            )
        return out

    async def fetch_order_fee(
        self, symbol: str, order_id: str, api_key: str, api_secret: str,
        passphrase: str = "",
    ) -> float | None:
        """成交明细汇总实际手续费（/api/v5/trade/fills.fee）。"""
        if getattr(self, "mock", False):
            return 0.0
        data = await self._request(
            "GET", "/api/v5/trade/fills",
            params={"instType": "SWAP", "ordId": order_id, "limit": "100"},
            api_key=api_key, api_secret=api_secret, passphrase=passphrase,
        )
        rows = data if isinstance(data, list) else []
        matched = [r for r in rows if str(r.get("ordId")) == str(order_id)]
        if not matched:
            return None
        usdt_rows = [
            r for r in matched if str(r.get("feeCcy") or "USDT").upper() == "USDT"
        ]
        if not usdt_rows:
            return None
        return sum(abs(float(r.get("fee") or 0)) for r in usdt_rows)

    async def fetch_contract_spec(self, symbol: str) -> dict[str, Any]:
        return await fetch_contract_spec_okx(symbol)

    # ── 解析/请求助手 ──
    @staticmethod
    def _inst_id(symbol: str) -> str:
        raw = (symbol or "").replace("_", "").replace("-", "").upper()
        if raw.endswith("USDT") and len(raw) > 4:
            return f"{raw[:-4]}-USDT-SWAP"
        return raw

    @staticmethod
    def _parse_order(row: dict[str, Any]) -> OrderResult:
        try:
            filled = float(row.get("accFillSz") or 0)
        except (TypeError, ValueError):
            filled = 0.0
        try:
            avg_price = float(row.get("avgPx") or 0)
        except (TypeError, ValueError):
            avg_price = 0.0
        state = str(row.get("state") or "").lower()
        if filled > 0:
            status = "filled"
        elif state == "canceled":
            status = "cancelled"
        elif state == "filled":
            status = "filled"
        else:
            status = state or "pending"
        return OrderResult(
            order_id=str(row.get("ordId") or ""),
            status=status,
            filled_qty=filled,
            avg_price=avg_price,
            raw=row,
        )

    @staticmethod
    def _merge_positions(rows: list[Any]) -> dict[str, Any] | None:
        net = 0.0
        entry_notional = 0.0
        unrealized = 0.0
        mark_price = 0.0
        for row in rows:
            if not isinstance(row, dict):
                continue
            try:
                qty = float(row.get("pos") or 0)
            except (TypeError, ValueError):
                continue
            if qty == 0:
                continue
            sign = -1.0 if str(row.get("posSide")) == "short" else 1.0
            net += qty * sign
            entry_notional += abs(qty) * float(row.get("avgPx") or 0)
            unrealized += float(row.get("upl") or 0)
            mark_price = float(row.get("markPx") or mark_price)
        if abs(net) < 1e-12:
            return None
        return {
            "size": net,
            "qty": abs(net),
            "side": "long" if net > 0 else "short",
            "entry_price": entry_notional / abs(net) if abs(net) > 0 else 0.0,
            "mark_price": mark_price,
            "unrealised_pnl": unrealized,
        }

    async def _is_long_short_mode(self, api_key: str, api_secret: str, passphrase: str) -> bool:
        """账户持仓模式（net_mode / long_short_mode），缓存 10 分钟。"""
        now = time.monotonic()
        if self._pos_mode is not None and now - self._pos_mode_at < 600:
            return self._pos_mode == "long_short_mode"
        try:
            data = await self._request(
                "GET", "/api/v5/account/config",
                api_key=api_key, api_secret=api_secret, passphrase=passphrase,
            )
            row = data[0] if isinstance(data, list) and data else (data if isinstance(data, dict) else {})
            self._pos_mode = str(row.get("posMode") or "net_mode")
            self._pos_mode_at = now
        except Exception as exc:  # noqa: BLE001 查询失败按单向模式处理（最常见）
            logger.warning("okx posMode 查询失败，按单向模式处理: %s", exc)
            return False
        return self._pos_mode == "long_short_mode"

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
        """OKX V5 签名请求：timestamp + method + requestPath(with query) + body。"""
        query_items = sorted((params or {}).items())
        query = "&".join(f"{k}={v}" for k, v in query_items) if query_items else ""
        request_path = path + (f"?{query}" if query else "")
        body = _json_dumps(payload) if payload is not None else ""

        headers: dict[str, str] = {"Content-Type": "application/json"}
        if api_key:
            ts = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
            sign_str = f"{ts}{method.upper()}{request_path}{body}"
            digest = hmac.new(api_secret.encode(), sign_str.encode(), hashlib.sha256).digest()
            headers.update(
                {
                    "OK-ACCESS-KEY": api_key,
                    "OK-ACCESS-SIGN": base64.b64encode(digest).decode(),
                    "OK-ACCESS-TIMESTAMP": ts,
                    "OK-ACCESS-PASSPHRASE": passphrase,
                }
            )

        url = f"{OKX_BASE}{path}" + (f"?{query}" if query else "")
        kwargs: dict[str, Any] = {"timeout": httpx.Timeout(12.0)}
        proxy = _proxy_url()
        if proxy:
            kwargs["proxy"] = proxy
        async with httpx.AsyncClient(**kwargs) as client:
            resp = await client.request(method, url, headers=headers, content=body or None)

        if resp.status_code >= 400:
            raise RuntimeError(
                f"OKX HTTP {resp.status_code} {path}: {(resp.text or 'empty response')[:1000]}"
            )
        try:
            data = resp.json()
        except ValueError:
            raise RuntimeError(f"OKX 返回非 JSON: {(resp.text or '')[:300]}") from None
        code = str(data.get("code") or "0")
        if code != "0":
            raise RuntimeError(f"OKX API {code} {path}: {data.get('msg') or ''}")
        return data.get("data")


async def fetch_symbol_info(symbol: str) -> dict[str, Any]:
    """公共合约规格（内部使用，带缓存）。"""
    raw = (symbol or "").replace("_", "").upper()
    now = time.monotonic()
    if not _spec_cache or now - _spec_fetched_at > _SPEC_TTL_S:
        await _load_swap_specs()
    info = _spec_cache.get(raw)
    if info is None:
        raise ValueError(f"OKX 合约不存在: {symbol}")
    return dict(info)


def _json_dumps(payload: dict[str, Any]) -> str:
    import json as _json

    return _json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
