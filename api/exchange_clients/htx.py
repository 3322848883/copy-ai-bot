# htx（原 Huobi）官方客户端（决策 B；★ 2026-11-28 实盘接入）
# HTX USDT 本位永续（linear swap）：
#   - v1 签名：AccessKeyId / SignatureMethod=HmacSHA256 / SignatureVersion=2 /
#     Timestamp(UTC "YYYY-MM-DDTHH:MM:SS")，signature=base64(HMAC-SHA256(secret, 签名串))，
#     作为 query 参数附加；POST 的业务参数走 application/x-www-form-urlencoded。
#   - 下单单位是「张」：size_precision=0、min_size=1，1 张 = contract_size 个基础币。
#   - 全仓（swap_cross_*）与逐仓（swap_*）是两套接口，业务报错时自动回退另一套。
#   - 网络/鉴权/业务错误一律抛 RuntimeError（带 err_code/err_msg），绝不返回假成交。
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
from urllib.parse import quote, urlencode

import httpx

from api.core.config import get_settings
from api.exchange_clients.base import (
    BalanceItem,
    ExchangeAdapter,
    OrderResult,
    PositionItem,
    round_price_to_tick,
)

logger = logging.getLogger("signal-saas.exchange.htx")

HTX_BASE = "https://api.hbdm.com"
# 签名串里写死的 host（HTX v1 签名规范，不含协议头）
HTX_HOST = "api.hbdm.com"

_SPEC_TTL_S = 3600.0
# contract_code → (抓取时刻 monotonic, 规格)
_spec_cache: dict[str, tuple[float, dict[str, Any]]] = {}

# HTX client_order_id：1~64 位，仅字母数字
_CLIENT_ID_RE = re.compile(r"[^A-Za-z0-9]")

# HTX 委托状态 → 统一状态串（1/2 准备提交/已提交；8/11 撤单中）
_ORDER_STATUS_TEXT: dict[int, str] = {
    1: "pending",
    2: "pending",
    3: "filled",
    4: "partially_filled",
    5: "cancelled",
    6: "filled",
    7: "cancelled",
    8: "cancelling",
    11: "cancelling",
}

# 下单报「与当前杠杆相同」属正常，不应阻断
_BENIGN_LEVERAGE_HINTS = ("same", "no need", "not changed", "相同", "无需")


class HtxApiError(RuntimeError):
    """HTX 业务错误（status != ok）。

    ★ 与网络错误区分：只有业务错误才允许回退到逐仓/全仓另一套接口，
      否则请求超时后回退会重复下单。
    """


def _proxy_url() -> str | None:
    """统一出口代理（HTX 在部分地区需代理），空=直连。"""
    settings = get_settings()
    return settings.binance_proxy_url or settings.browser_proxy_url or None


def _htx_symbol(symbol: str) -> str:
    """内部符号 → HTX 合约代码：BTCUSDT → BTC-USDT。"""
    raw = (symbol or "").replace("_", "").replace("-", "").upper()
    if raw.endswith("USDT") and len(raw) > 4:
        return f"{raw[:-4]}-USDT"
    return raw


def _internal_symbol(contract_code: str) -> str:
    """HTX 合约代码 → 内部符号：BTC-USDT → BTCUSDT。"""
    return (contract_code or "").replace("-", "").replace("_", "").upper()


def _decimals(step: str) -> int:
    """步长字符串的小数位（'0.01'→2，'1'→0）。"""
    if "." in step:
        return max(0, len(step.split(".", 1)[1].rstrip("0")))
    return 0


def _floor_str(value: float | Decimal, step: str) -> str:
    """按交易所步长向下取整并输出定点字符串（避免浮点尾差）。"""
    step_dec = Decimal(str(step))
    raw = Decimal(str(value))
    if step_dec <= 0:
        return format(raw.normalize(), "f")
    qty = (raw / step_dec).to_integral_value(rounding=ROUND_DOWN) * step_dec
    return f"{qty:.{_decimals(str(step))}f}"


def _canonical(params: dict[str, Any]) -> str:
    """按 key 排序 + URL 编码（空格编码为 %20，HTX 的 '+' 会验签失败）。"""
    return urlencode(sorted((str(k), str(v)) for k, v in params.items()), quote_via=quote)


def _sign(secret: str, sign_str: str) -> str:
    digest = hmac.new(secret.encode(), sign_str.encode(), hashlib.sha256).digest()
    return base64.b64encode(digest).decode()


class HtxAdapter(ExchangeAdapter):
    """HTX USDT 本位永续（linear swap）官方适配器（真实下单，无 mock 分支）。"""

    exchange = "htx"

    def __init__(self) -> None:
        self.settings = get_settings()
        # ★ HTX 的逐仓/全仓是账户级设置（不是按 symbol 切换），这里只做本地记录，
        #   不做远端切换；已有持仓时 HTX 本身也禁止切换。
        self._margin_mode: str | None = None

    # ── 连接与权限 ──
    async def test_connect(self, api_key: str, api_secret: str, passphrase: str = "") -> bool:
        try:
            await self.fetch_balance(api_key, api_secret, passphrase)
            return True
        except Exception as exc:  # noqa: BLE001
            logger.warning("htx test_connect failed: %s", exc)
            return False

    async def fetch_balance(self, api_key: str, api_secret: str, passphrase: str = "") -> list[BalanceItem]:
        """全仓账户余额；全仓接口报错时回退逐仓账户接口。"""
        data = await self._post_with_fallback(
            "/linear-swap-api/v1/swap_cross_account_info",
            "/linear-swap-api/v1/swap_account_info",
            {}, api_key, api_secret,
        )
        rows = data if isinstance(data, list) else ([data] if isinstance(data, dict) else [])
        for row in rows:
            if not isinstance(row, dict):
                continue
            # 全仓行带 margin_asset；逐仓行没有该字段，按 USDT 账户处理
            if str(row.get("margin_asset") or "USDT") != "USDT":
                continue
            total = float(row.get("margin_balance") or 0)
            free = float(row.get("margin_available") or 0)
            return [BalanceItem(asset="USDT", free=free, locked=max(0.0, total - free))]
        return [BalanceItem(asset="USDT", free=0.0, locked=0.0)]

    async def check_permissions(self, api_key: str, api_secret: str, passphrase: str = "") -> dict[str, bool]:
        """HTX 无公开的细粒度权限查询接口。

        先用余额接口证明「读权限」；再尽力尝试 /v1/user/api-key-info。
        该接口不可用或解析不出权限位时，返回 read/trade=True（不阻断绑定），
        但明确告警：无法验证是否含提现权限，需 UI 提示用户自行确认。
        """
        # 读权限证明：签名或 Key 无效会在这里抛错
        await self.fetch_balance(api_key, api_secret, passphrase)

        data: Any = None
        try:
            data = await self._request(
                "GET", "/v1/user/api-key-info",
                api_key=api_key, api_secret=api_secret,
            )
        except Exception as exc:  # noqa: BLE001 接口不存在/未开放都视为不可用
            logger.warning("htx api-key-info 不可用，无法解析权限位: %s", exc)

        perms = self._parse_permission_payload(data)
        if perms is not None:
            return perms

        logger.warning(
            "HTX 未提供权限位查询，无法验证是否含提现权限，请在 UI 提示用户自行确认"
        )
        return {"read": True, "trade": True, "withdraw": False}

    # ── 交易 ──
    async def set_leverage(
        self, symbol: str, leverage: int, api_key: str, api_secret: str, passphrase: str = ""
    ) -> None:
        """全仓杠杆接口，失败回退逐仓；「杠杆未变化」类报错忽略。"""
        body = {"contract_code": _htx_symbol(symbol), "lever_rate": str(max(int(leverage), 1))}
        try:
            await self._request(
                "POST", "/linear-swap-api/v1/swap_cross_switch_lever_rate",
                params=body, api_key=api_key, api_secret=api_secret,
            )
        except HtxApiError as exc:
            if self._is_benign_leverage_error(str(exc)):
                logger.info("htx 杠杆已是目标值，忽略: %s", exc)
                return
            # 逐仓账户调用全仓接口会报账户/模式错误，回退逐仓接口
            try:
                await self._request(
                    "POST", "/linear-swap-api/v1/swap_switch_lever_rate",
                    params=body, api_key=api_key, api_secret=api_secret,
                )
            except HtxApiError as exc2:
                if self._is_benign_leverage_error(str(exc2)):
                    logger.info("htx 杠杆已是目标值，忽略: %s", exc2)
                    return
                raise
        logger.info("set_leverage(%s, %s)", symbol, leverage)

    async def set_margin_mode(
        self, symbol: str, mode: str, leverage: int, api_key: str, api_secret: str, passphrase: str = ""
    ) -> None:
        """★ HTX 的逐仓/全仓是账户级设置，且已有持仓时不能切换。

        这里只记录模式，不做远端切换，也不阻断后续下单（OrderRouter 会照常继续）。
        """
        self._margin_mode = mode
        logger.info(
            "HTX 保证金模式（%s）为账户级设置，需在 HTX 网页/APP 统一调整；本单不做远端切换: %s",
            mode, symbol,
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
        price: float | None = None,  # 滑点保护限价
        client_order_id: str | None = None,
        passphrase: str = "",
    ) -> OrderResult:
        """限价 IOC（带价）/ 对手价市价（无价）下单；失败不重试。

        ★ HTX 用 direction + offset 两个字段表达方向：开多用 buy/open，平多用 sell/close；
          同一方向的开/平不能混用，offset 必须显式传给交易所。
        """
        contract_code = _htx_symbol(symbol)
        spec = await self._contract_spec(symbol)

        volume = int(qty)
        if volume <= 0:
            raise RuntimeError(f"HTX 下单数量必须至少 1 张: {symbol} qty={qty}")

        body: dict[str, Any] = {
            "contract_code": contract_code,
            "volume": str(volume),
            "direction": "buy" if str(side).lower() == "buy" else "sell",
            # reduce_only → 平仓（close），否则开仓（open）
            "offset": "close" if reduce_only else "open",
            "lever_rate": str(max(int(leverage), 1)),
        }
        if price and price > 0:
            # ★ 买向下 / 卖向上：卖单不能因 floor 把保护价压低
            limit_price = round_price_to_tick(price, spec["price_tick"], side)
            if Decimal(limit_price) <= 0:
                raise RuntimeError(
                    f"HTX 限价按 price_tick={spec['price_tick']} 取整后为 0: {symbol} price={price}"
                )
            body["price"] = limit_price
            body["order_price_type"] = "ioc"
        else:
            # opponent = 对手价（最优价）市价成交
            body["order_price_type"] = "opponent"

        if client_order_id:
            cid = _CLIENT_ID_RE.sub("", client_order_id)[:64]
            if cid:
                body["client_order_id"] = cid

        data = await self._post_with_fallback(
            "/linear-swap-api/v1/swap_cross_order",
            "/linear-swap-api/v1/swap_order",
            body, api_key, api_secret,
        )
        row = data[0] if isinstance(data, list) and data else data
        if not isinstance(row, dict):
            raise RuntimeError(f"HTX 下单返回异常: {data}")
        if row.get("err_code"):
            raise RuntimeError(f"HTX {row.get('err_code')}: {row.get('err_msg')}")
        order_id = str(row.get("order_id") or row.get("order_id_str") or "")
        if not order_id:
            raise RuntimeError(f"HTX 下单未返回 order_id: {row}")

        # ★ HTX 下单响应通常只有 order_id，必须回查才能拿到成交量/均价；
        #   查不到时按 pending 返回，绝不伪造成交。
        try:
            result = await self.fetch_order(order_id, api_key, api_secret, symbol=symbol)
        except RuntimeError as exc:
            logger.warning("htx 下单后回查失败（按 pending 处理）order=%s: %s", order_id, exc)
            result = None
        if result is not None:
            return result
        return OrderResult(
            order_id=order_id,
            status="pending",
            filled_qty=0.0,
            avg_price=float(body.get("price") or 0),
            raw=row,
        )

    async def fetch_order(
        self,
        order_id: str,
        api_key: str,
        api_secret: str,
        symbol: str | None = None,
        passphrase: str = "",
    ) -> OrderResult | None:
        """按 order_id 或 client_order_id 查单（HTX 必须带 contract_code）。"""
        if not symbol:
            logger.warning("htx fetch_order 缺少 symbol，无法查询: %s", order_id)
            return None
        body: dict[str, Any] = {"contract_code": _htx_symbol(symbol)}
        if str(order_id).isdigit():
            body["order_id"] = str(order_id)
        else:
            body["client_order_id"] = str(order_id)
        try:
            data = await self._post_with_fallback(
                "/linear-swap-api/v1/swap_cross_order_info",
                "/linear-swap-api/v1/swap_order_info",
                body, api_key, api_secret,
            )
        except RuntimeError as exc:
            # 本地 pending 但交易所无此单（请求未送达/已被清理）
            if self._is_order_not_found(str(exc)):
                return None
            raise
        row = data[0] if isinstance(data, list) and data else None
        if not isinstance(row, dict) or not (row.get("order_id") or row.get("order_id_str")):
            return None
        return self._parse_order(row)

    async def get_position(
        self, symbol: str, api_key: str, api_secret: str, passphrase: str = ""
    ) -> dict[str, Any] | None:
        data = await self._post_with_fallback(
            "/linear-swap-api/v1/swap_cross_position_info",
            "/linear-swap-api/v1/swap_position_info",
            {"contract_code": _htx_symbol(symbol)}, api_key, api_secret,
        )
        for row in data if isinstance(data, list) else []:
            pos = self._parse_position(row)
            if pos is None:
                continue
            pos["symbol"] = symbol
            return pos
        return None

    async def fetch_positions(
        self, api_key: str, api_secret: str, passphrase: str = ""
    ) -> list[PositionItem]:
        """账户全部非零持仓（同步/手动归属用；空 body 取全量）。"""
        data = await self._post_with_fallback(
            "/linear-swap-api/v1/swap_cross_position_info",
            "/linear-swap-api/v1/swap_position_info",
            {}, api_key, api_secret,
        )
        out: list[PositionItem] = []
        for row in data if isinstance(data, list) else []:
            if not isinstance(row, dict):
                continue
            try:
                volume = float(row.get("volume") or 0)
            except (TypeError, ValueError):
                continue
            if volume <= 0:
                continue
            side = "long" if str(row.get("direction")) == "buy" else "short"
            out.append(
                PositionItem(
                    symbol=_internal_symbol(str(row.get("contract_code") or "")),
                    side=side,
                    # ★ 单位是「张」，与 place_order/filled_qty 口径一致
                    qty=volume,
                    entry_price=float(row.get("cost_open") or row.get("entry_price") or 0),
                    mark_price=float(row.get("last_price") or 0),
                    unrealized_pnl=float(row.get("profit_unreal") or 0),
                    raw=row,
                )
            )
        return out

    async def get_max_leverage(
        self, symbol: str, api_key: str = "", api_secret: str = "", passphrase: str = ""
    ) -> int | None:
        """合约公共信息里的 max_leverage；拿不到返回 None。"""
        try:
            spec = await self._contract_spec(symbol)
            value = spec.get("max_leverage")
            return int(float(value)) if value else None
        except (TypeError, ValueError, RuntimeError):
            return None

    async def fetch_funding_fees(
        self, api_key: str, api_secret: str, passphrase: str = "", limit: int = 50
    ) -> list[dict[str, Any]]:
        """资金费流水（type=3 资金费）。"""
        data = await self._request(
            "POST", "/linear-swap-api/v1/swap_financial_record",
            params={"type": "3", "page_index": "1", "page_size": str(int(limit))},
            api_key=api_key, api_secret=api_secret,
        )
        # data 可能是 {"financial_record": [...]}，也可能是 list
        rows = data.get("financial_record") if isinstance(data, dict) else data
        out: list[dict[str, Any]] = []
        try:
            for row in rows if isinstance(rows, list) else []:
                if not isinstance(row, dict):
                    continue
                amount = float(row.get("amount") or 0)
                out.append(
                    {
                        "symbol": _internal_symbol(
                            str(row.get("contract_code") or row.get("symbol") or "")
                        ),
                        "amount": amount,
                        "asset": "USDT",
                        # HTX 财务记录时间字段是 ts；兼容旧的 create_date/created_at
                        "time": row.get("ts") or row.get("create_date") or row.get("created_at"),
                    }
                )
        except (TypeError, ValueError, AttributeError) as exc:
            logger.warning("htx fetch_funding_fees 解析异常，返回空列表: %s", exc)
            return []
        return out

    async def fetch_order_fee(
        self, symbol: str, order_id: str, api_key: str, api_secret: str,
        passphrase: str = "",
    ) -> float | None:
        """成交明细汇总实际手续费（swap_order_detail.trades.trade_fee）。"""
        if getattr(self, "mock", False):
            return 0.0
        data = await self._request(
            "POST", "/linear-swap-api/v1/swap_order_detail",
            params={"order_id": order_id},
            api_key=api_key, api_secret=api_secret,
        )
        payload = data
        if isinstance(data, dict) and isinstance(data.get("data"), dict):
            payload = data["data"]
        rows = payload.get("trades") if isinstance(payload, dict) else None
        if not isinstance(rows, list) or not rows:
            return None
        return sum(abs(float(r.get("trade_fee") or 0)) for r in rows if isinstance(r, dict))

    async def fetch_contract_spec(self, symbol: str) -> dict[str, Any]:
        """★ G08 回退兜底；正常从 ContractSpec 表读取。"""
        spec = await self._contract_spec(symbol)
        return {
            "face_value_usdt": spec["face_value_usdt"],
            "min_size": spec["min_size"],
            "size_precision": spec["size_precision"],
        }

    # ── 解析/请求助手 ──
    async def _contract_spec(self, symbol: str) -> dict[str, Any]:
        """合约规格（contract_size / price_tick / max_leverage），进程内缓存 1 小时。"""
        contract_code = _htx_symbol(symbol)
        now = time.monotonic()
        cached = _spec_cache.get(contract_code)
        if cached and now - cached[0] < _SPEC_TTL_S:
            return dict(cached[1])

        data = await self._request(
            "GET", "/linear-swap-api/v1/swap_contract_info",
            params={"contract_code": contract_code},
        )
        row = data[0] if isinstance(data, list) and data else None
        if not isinstance(row, dict):
            raise RuntimeError(f"HTX 合约信息为空: {contract_code}")
        spec = {
            # ★ 每张合约的基础币数量（BTC 0.001 等），平台按 face 换算张数
            "face_value_usdt": float(row.get("contract_size") or 0),
            "min_size": 1.0,
            "size_precision": 0,
            "price_tick": str(row.get("price_tick") or "0"),
            "max_leverage": row.get("max_leverage"),
        }
        _spec_cache[contract_code] = (now, spec)
        return dict(spec)

    @staticmethod
    def _parse_order(row: dict[str, Any]) -> OrderResult:
        """成交判定：trade_volume 优先，其次按 HTX 数字状态码。"""
        try:
            status_raw = int(row.get("status") or 0)
        except (TypeError, ValueError):
            status_raw = 0
        try:
            volume = float(row.get("volume") or 0)
        except (TypeError, ValueError):
            volume = 0.0
        try:
            trade_volume = float(row.get("trade_volume") or 0)
        except (TypeError, ValueError):
            trade_volume = 0.0
        try:
            avg_price = float(row.get("trade_avg_price") or 0)
        except (TypeError, ValueError):
            avg_price = 0.0

        if trade_volume > 0:
            status = "filled"
        elif status_raw == 6:
            status = "filled"
        elif status_raw in (5, 7):
            status = "cancelled"
        else:
            status = _ORDER_STATUS_TEXT.get(status_raw) or str(row.get("status") or "pending")
        return OrderResult(
            order_id=str(row.get("order_id") or row.get("order_id_str") or ""),
            status=status,
            filled_qty=trade_volume,
            avg_price=avg_price,
            raw=row,
        )

    @staticmethod
    def _parse_position(row: Any) -> dict[str, Any] | None:
        """单条持仓 → 统一结构；volume 为 0（已平仓）返回 None。"""
        if not isinstance(row, dict):
            return None
        try:
            volume = float(row.get("volume") or 0)
        except (TypeError, ValueError):
            return None
        if volume <= 0:
            return None
        side = "long" if str(row.get("direction")) == "buy" else "short"
        return {
            # ★ 带符号：正=多 负=空（CopyEngine._closing_side 依赖此方向）
            "size": volume if side == "long" else -volume,
            "qty": volume,
            "side": side,
            "entry_price": float(row.get("cost_open") or row.get("entry_price") or 0),
            "mark_price": float(row.get("last_price") or 0),
            "unrealised_pnl": float(row.get("profit_unreal") or 0),
        }

    @staticmethod
    def _parse_permission_payload(data: Any) -> dict[str, bool] | None:
        """从 api-key-info 返回中提取权限关键字；解析不出返回 None。"""
        blob_parts: list[str] = []
        for row in data if isinstance(data, list) else [data]:
            if not isinstance(row, dict):
                continue
            for key in ("permissions", "permission", "auth", "auth_type", "types"):
                value = row.get(key)
                if value is None:
                    continue
                if isinstance(value, (list, tuple)):
                    blob_parts.extend(str(v) for v in value)
                else:
                    blob_parts.append(str(value))
        text = " ".join(blob_parts).lower()
        if not text.strip():
            return None

        read = any(k in text for k in ("read", "query", "view", "account", "读取", "查询"))
        trade = any(k in text for k in ("trade", "order", "transaction", "交易"))
        withdraw = any(k in text for k in ("withdraw", "withdrawal", "提币", "提现"))
        if not (read or trade or withdraw):
            return None
        return {"read": True, "trade": trade, "withdraw": withdraw}

    @staticmethod
    def _is_benign_leverage_error(message: str) -> bool:
        text = message.lower()
        return any(hint in text for hint in _BENIGN_LEVERAGE_HINTS)

    @staticmethod
    def _is_order_not_found(message: str) -> bool:
        text = message.lower()
        return any(
            hint in text
            for hint in ("order not exist", "order does not exist", "订单不存在", "order_not_exist")
        )

    async def _post_with_fallback(
        self,
        cross_path: str,
        isolated_path: str,
        body: dict[str, Any],
        api_key: str,
        api_secret: str,
    ) -> Any:
        """先走全仓接口，业务报错（账户模式不符）时回退逐仓接口。

        ★ 只在 HTX 业务错误时回退；网络超时不回退，避免「请求可能已到达」时重复下单。
        """
        try:
            return await self._request(
                "POST", cross_path, params=body,
                api_key=api_key, api_secret=api_secret,
            )
        except HtxApiError as exc:
            logger.info("htx 全仓接口 %s 失败，回退逐仓 %s: %s", cross_path, isolated_path, exc)
        return await self._request(
            "POST", isolated_path, params=body,
            api_key=api_key, api_secret=api_secret,
        )

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        api_key: str = "",
        api_secret: str = "",
    ) -> Any:
        """HTX v1 签名请求。

        签名串（v1）：
          GET  = "GET\napi.hbdm.com\n" + path + "\n" + 排序并 URL 编码后的 query
          POST = "POST\napi.hbdm.com\n" + path + "\n" + 排序并 URL 编码后的 form body
        ★ GET 的 query 包含鉴权参数（不含 Signature）；POST 的业务参数在 body，
          鉴权参数放 query，body 用 application/x-www-form-urlencoded 发送。
        """
        method = method.upper()
        business = {str(k): str(v) for k, v in (params or {}).items() if v is not None}

        auth: dict[str, str] = {}
        if api_key:
            auth = {
                "AccessKeyId": api_key,
                "SignatureMethod": "HmacSHA256",
                "SignatureVersion": "2",
                # ★ 必须 UTC，格式 YYYY-MM-DDTHH:MM:SS（不带时区后缀）
                "Timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S"),
            }

        headers: dict[str, str] = {}
        content: str | None = None
        if method == "GET":
            sign_params = {**business, **auth}
            sign_str = f"GET\n{HTX_HOST}\n{path}\n{_canonical(sign_params)}"
            if api_key:
                sign_params["Signature"] = _sign(api_secret, sign_str)
            query = _canonical(sign_params)
            url = f"{HTX_BASE}{path}" + (f"?{query}" if query else "")
        else:
            sign_str = f"POST\n{HTX_HOST}\n{path}\n{_canonical(business)}"
            if api_key:
                auth["Signature"] = _sign(api_secret, sign_str)
            query = _canonical(auth)
            url = f"{HTX_BASE}{path}" + (f"?{query}" if query else "")
            headers["Content-Type"] = "application/x-www-form-urlencoded"
            content = _canonical(business)

        client_kwargs: dict[str, Any] = {"timeout": httpx.Timeout(12.0)}
        proxy = _proxy_url()
        if proxy:
            client_kwargs["proxy"] = proxy
        try:
            async with httpx.AsyncClient(**client_kwargs) as client:
                resp = await client.request(
                    method, url, content=content, headers=headers or None
                )
        except httpx.HTTPError as exc:
            raise RuntimeError(f"HTX 网络错误 {path}: {exc}") from exc

        if resp.status_code >= 400:
            detail = resp.text[:1000] if resp.text else "empty response"
            raise RuntimeError(f"HTX API {resp.status_code} {path}: {detail}")
        if not resp.text:
            return None
        try:
            payload = resp.json()
        except ValueError:
            raise RuntimeError(f"HTX 返回非 JSON {path}: {resp.text[:300]}") from None

        # 业务错误：status != "ok"（部分新接口用 code=200 形式）
        status = payload.get("status")
        if status is None and "code" in payload:
            code = str(payload.get("code"))
            if code != "200":
                raise HtxApiError(
                    f"HTX {code}: {payload.get('message') or payload.get('err_msg') or ''}"
                )
        elif status != "ok":
            raise HtxApiError(f"HTX {payload.get('err_code')}: {payload.get('err_msg')}")
        return payload.get("data")
