# OrderRouter（M3 T3.6：官方直连 + 滑点保护 + T3.8 失败归因 8 类）
from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import datetime, timezone

from api.exchange_clients.registry import get_adapter

logger = logging.getLogger("signal-saas.executor")

# ★ 失败归因 8 类（T3.8；CopyOrder.failure_category）
FAILURE_CATEGORIES = (
    "balance", "permission", "leverage", "symbol",
    "min_size", "network", "price_deviation", "slippage", "other",
)


@dataclass
class ExecResult:
    success: bool
    failure_category: str | None = None
    reason: str = ""
    order_id: str | None = None
    filled_qty: float = 0.0
    avg_price: float = 0.0
    # ★ 交易所实际手续费；None 表示取不到，由账本按名义额 0.05% 兜底
    fee_usdt: float | None = None
    latency_ms: int = 0


class OrderRouter:
    """执行路由：ExchangeAdapter 直连下单。

    - ★ 滑点保护：限价 = 信号价 × (1 ± slippage_bps/1e4)；偏离超限拒绝
    - 失败 1 次不重试（设计蓝本 §6.3）
    - 失败归因 8 类贯穿（balance/permission/leverage/symbol/min_size/network/price_deviation/slippage/other）
    """

    def __init__(self, slippage_bps: int = 50) -> None:
        """slippage_bps 默认 50 = 0.5% 滑点保护。"""
        self.slippage_bps = slippage_bps

    async def execute(
        self,
        *,
        exchange: str,
        symbol: str,
        side: str,                 # buy / sell
        qty: float,
        leverage: int,
        margin_mode: str,          # isolated / cross（★ G07）
        reduce_only: bool,
        signal_price: float | None,
        api_key: str,
        api_secret: str,
        client_order_id: str | None = None,
        passphrase: str = "",
    ) -> ExecResult:
        """执行下单。signal_price=None 表示市价（mock 允许）。"""
        start = datetime.now(timezone.utc)
        try:
            adapter = get_adapter(exchange)
        except ValueError:
            return ExecResult(False, "symbol", f"adapter 未注册: {exchange}")

        # ★ 滑点保护：限价 = 信号价 × (1 ± bps/1e4)
        limit_price = None
        if signal_price and signal_price > 0:
            factor = 1 + (self.slippage_bps / 10_000) * (1 if side == "buy" else -1)
            # ★ 不要按 6 位小数硬舍入：低价币 tick=1e-8 时会把保护价压成 0.000012，
            #   偏差可达几个百分点。保留 12 位，实际 tick 由各适配器对齐。
            limit_price = round(signal_price * factor, 12)

        # ★ G07：先设杠杆、再设保证金模式。Gate 用 leverage=0 表示全仓；旧顺序
        # set_margin_mode(cross→0) 后又 set_leverage(>0)，会把全仓立即改回逐仓。
        # ★ 2026-11-28：reduce_only（减仓/平仓）不调整杠杆与保证金模式——币安在
        #   有持仓时禁止切换保证金模式（-4048），旧实现会让平仓单直接失败、仓位卡死。
        if not reduce_only:
            try:
                await adapter.set_leverage(symbol, leverage, api_key, api_secret, passphrase)
                await adapter.set_margin_mode(symbol, margin_mode, leverage, api_key, api_secret, passphrase)
            except Exception as exc:  # noqa: BLE001
                return ExecResult(False, "leverage", f"设置杠杆/保证金模式失败: {exc}")

        # 下单（失败 1 次不重试）
        try:
            result = await adapter.place_order(
                symbol=symbol,
                side=side,
                qty=qty,
                leverage=leverage,
                margin_mode=margin_mode,
                reduce_only=reduce_only,
                api_key=api_key,
                api_secret=api_secret,
                price=limit_price,
                client_order_id=client_order_id,
                passphrase=passphrase,
            )
        except Exception as exc:  # noqa: BLE001
            category = self._classify_error(str(exc))
            return ExecResult(False, category, str(exc))

        latency = int((datetime.now(timezone.utc) - start).total_seconds() * 1000)
        if result.status == "filled":
            # ★ Gate 订单详情不含手续费，需按成交记录汇总；失败/不支持时留 None，
            #   由账本按 0.05% 兜底，绝不让盈亏统计因费用接口异常而中断。
            fee_usdt: float | None = None
            try:
                fee_getter = getattr(adapter, "fetch_order_fee", None)
                if fee_getter is not None and result.order_id:
                    fee_usdt = await fee_getter(
                        symbol, str(result.order_id), api_key, api_secret, passphrase
                    )
            except Exception as exc:  # noqa: BLE001
                logger.warning("fetch_order_fee failed order=%s: %s", result.order_id, exc)
            return ExecResult(
                True,
                order_id=result.order_id,
                filled_qty=result.filled_qty,
                avg_price=result.avg_price,
                fee_usdt=fee_usdt,
                latency_ms=latency,
            )
        # ★ 拒绝原因带交易所原始报错（raw.label/message）——只有状态码的话
        #   后台只能显示"其他"，带原文管理员才能定位（IOC 未成交=cancelled 也在此路径）
        raw = result.raw or {}
        detail = " ".join(
            str(x) for x in (raw.get("label"), raw.get("message")) if x
        )
        reason = f"order rejected: {result.status}"
        if detail:
            reason = f"{reason} ({detail})"
        category = "other"
        if result.status == "cancelled":
            # IOC 零成交 = 行情在保护价之外，归因 slippage 而不是笼统 other，
            # 后台才能统计“因滑点保护错过多少单”。
            category = "slippage"
            reason = f"IOC 未成交自动撤销: {detail or '无对手盘/超出滑点保护'}"
        return ExecResult(
            False, category, reason,
            order_id=result.order_id, latency_ms=latency,
        )

    def _classify_error(self, msg: str) -> str:
        msg_l = msg.lower()
        rules = [
            ("balance", ("balance", "insufficient", "margin")),
            ("permission", ("permission", "forbidden", "denied", "api key", "-2015")),
            ("leverage", ("leverage", "leverage_set", "margin type", "-4046", "-4048", "-4028")),
            ("symbol", ("symbol", "contract", "instrument", "-1121", "invalid symbol")),
            # ★ 币安精度/最小名义额：-1013 Filter failure / -1111 Precision / -4164 notional
            ("min_size", (
                "min size", "too small", "minimum", "lot_size", "filter failure",
                "notional", "precision", "-1013", "-1111", "-4164", "-4003",
            )),
            ("network", ("network", "timeout", "connect", "econnreset", "timestamp", "recvwindow", "-1021")),
            ("price_deviation", ("price", "deviation", "limit", "-4131")),
            ("slippage", ("slippage", "slippage_protection")),
        ]
        for cat, kws in rules:
            if any(k in msg_l for k in kws):
                return cat
        return "other"
