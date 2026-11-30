# PaperBroker（M6 T6.2：沙箱模拟盘，不触达真实交易所）
from __future__ import annotations

import logging
from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from api.models.bot import CopyBot, PositionSnapshot
from api.services.executor.service import ExecResult
from api.services import prices as price_service

logger = logging.getLogger("signal-saas.paper")

PAPER_START_BALANCE = 10_000.0  # 虚拟起始余额 USDT（未配置时的兜底）


def compute_free_balance(
    start_balance: float, realized_pnl: float, locked_margins: list[float]
) -> float:
    """模拟盘可用余额 = 初始资金 + 已实现盈亏 - 持仓占用保证金。

    ★ 2026-08-27：此前按名义价值直减（未除杠杆、未计已实现盈亏），
      高杠杆下余额被严重低估，且平仓盈利从未回到账上。
    """
    locked = sum(float(m or 0.0) for m in locked_margins)
    return round(float(start_balance or 0.0) + float(realized_pnl or 0.0) - locked, 2)


class PaperBroker:
    """模拟盘撮合：按真实行情价成交，持仓/余额经 PositionSnapshot 持久化。

    与真实链路共用 _sync_position 记账，风控/灰度/订阅拦截完全一致，
    仅跳过 ExchangeAdapter 网络调用（T6.2 沙箱目标）。
    ★ 2026-08-24：成交价改用 Gate 公开行情实时价（此前固定 50_000 导致
      所有模拟盘盈亏失真）；mark_price 由 WS 实时通道 + REST 兜底任务刷新。
    """

    def __init__(self, db: AsyncSession) -> None:
        self.db = db

    async def get_free_balance(self, bot_id: int) -> float:
        """虚拟可用余额 = 初始资金 + 已实现盈亏 - Σ(持仓名义 / 杠杆)。"""
        bot = await self.db.get(CopyBot, bot_id)
        start = float(getattr(bot, "paper_start_balance", None) or PAPER_START_BALANCE)
        leverage = int(getattr(bot, "leverage", 1) or 1)
        rows = (
            await self.db.execute(
                select(
                    PositionSnapshot.notional_usdt,
                    PositionSnapshot.realized_pnl,
                    PositionSnapshot.is_open,
                ).where(PositionSnapshot.bot_id == bot_id)
            )
        ).all()
        realized = sum(float(r.realized_pnl or 0.0) for r in rows)
        locked = [
            float(r.notional_usdt or 0.0) / leverage
            for r in rows
            if r.is_open
        ]
        return compute_free_balance(start, realized, locked)

    async def get_position(self, bot_id: int, symbol: str, side: str | None = None) -> dict | None:
        """从 PositionSnapshot 读取虚拟持仓（对齐 adapter.get_position 输出）。"""
        stmt = select(PositionSnapshot).where(
            PositionSnapshot.bot_id == bot_id,
            PositionSnapshot.symbol == symbol,
            PositionSnapshot.is_open == True,  # noqa: E712
        )
        if side:
            stmt = stmt.where(PositionSnapshot.side == side)
        row = (await self.db.execute(stmt)).scalars().first()
        if row is None:
            return None
        return {
            "qty": row.qty,
            "side": row.side,
            "entry_price": row.entry_price,
            "mark_price": row.mark_price,
            "unrealized_pnl": row.unrealized_pnl,
        }

    async def _market_price(self, exchange: str, symbol: str) -> float | None:
        """取当前公开行情价（模拟盘成交基准）。取不到返回 None，由调用方回退信号价。"""
        if exchange == "gate":
            try:
                p = await price_service.fetch_futures_price(symbol)
                if p and p > 0:
                    return float(p)
            except Exception as exc:  # noqa: BLE001
                logger.warning("模拟盘 Gate 行情获取失败 %s: %s", symbol, exc)
        # ★ 交易所感知：币安符号（如代币化股票）在 Gate 无合约，不能用 Gate 行情定价
        try:
            from api.services.market.prices import get_prices

            got = await get_prices([symbol], exchange=exchange)
            if got:
                p = float(next(iter(got.values())))
                if p > 0:
                    return p
        except Exception as exc:  # noqa: BLE001 行情失败由调用方回退
            logger.warning("模拟盘行情获取失败 %s:%s: %s", exchange, symbol, exc)
        return None

    async def execute(
        self,
        *,
        bot,
        symbol: str,
        side: str,
        qty: float,
        leverage: int,
        margin_mode: str,
        reduce_only: bool,
        signal_price: float | None,
        limit_price: float | None = None,
    ) -> ExecResult:
        """模拟 IOC 限价成交（与实盘同一套滑点保护口径）。

        - 成交基准取「当前公开行情价」，而不是信号价（信号价滞后会把模拟盈亏做假）；
        - 行情价越过保护价（买 > 上限 / 卖 < 下限）→ 视为 IOC 未成交，拒单；
        - 未传 signal_price 表示市价单（与实盘一致），不做保护价校验。
        """
        if qty <= 0:
            return ExecResult(False, "other", "下单数量为 0，已跳过模拟成交")
        exchange = (getattr(bot, "exchange", None) or "gate").lower()
        market_price = await self._market_price(exchange, symbol)
        fill_price = market_price or (signal_price if signal_price and signal_price > 0 else None)
        if not fill_price or fill_price <= 0:
            # ★ 此前兜底 50_000：任何符号都按 5 万成交，盈亏与真实行情完全脱节。
            return ExecResult(False, "price", f"模拟盘无法获取 {symbol} 行情价，已跳过成交")
        if limit_price and limit_price > 0:
            exceeded = (
                (side == "buy" and fill_price > limit_price)
                or (side == "sell" and fill_price < limit_price)
            )
            if exceeded:
                return ExecResult(
                    False,
                    "slippage",
                    (
                        f"IOC 未成交自动撤销（模拟盘）：行情价 {fill_price} "
                        f"{'高于买入上限' if side == 'buy' else '低于卖出下限'} {limit_price}"
                    ),
                )
        logger.info(
            "paper fill bot=%s %s %s qty=%s @ %s limit=%s (reduce_only=%s)",
            bot.id, symbol, side, qty, fill_price, limit_price, reduce_only,
        )
        return ExecResult(
            success=True,
            order_id=f"paper-{bot.id}-{int(datetime.now(timezone.utc).timestamp() * 1000)}",
            filled_qty=qty,
            avg_price=round(fill_price, 12),
            latency_ms=1,
        )

    async def update_marks(self, prices: dict[str, float], *, exchange: str | None = None) -> int:
        """用最新价刷新模拟盘持仓的 mark_price + 未实现盈亏。

        prices 键为快照内存储的 symbol（兼容 BTCUSDT / BTC_USDT 两种写法）。
        exchange 传入时只更新该交易所的机器人持仓，避免用 Gate 行情覆盖币安持仓。
        返回更新条数；WS 实时通道与 REST 兜底任务共用。
        """
        stmt = (
            select(PositionSnapshot)
            .join(CopyBot, CopyBot.id == PositionSnapshot.bot_id)
            .where(
                CopyBot.paper == True,  # noqa: E712
                PositionSnapshot.is_open == True,  # noqa: E712
            )
        )
        if exchange:
            stmt = stmt.where(CopyBot.exchange == exchange)
        rows = (await self.db.execute(stmt)).scalars().all()
        updated = 0
        for r in rows:
            price = (
                prices.get(r.symbol)
                or prices.get(r.symbol.replace("_", ""))
                or prices.get(r.symbol.replace("USDT", "_USDT"))
            )
            if not price or price <= 0:
                continue
            r.mark_price = price
            entry = r.entry_price or price
            side_sign = 1.0 if (r.side or "long") == "long" else -1.0
            # ★ 2026-08-24：face 直接读快照 face_value（_sync_position 落库时写入）。
            #   此前用 notional/qty 推导得到 face×price，盈亏虚大 1/face=1 万倍。
            face = r.face_value or 1.0
            r.unrealized_pnl = (price - entry) * r.qty * face * side_sign
            updated += 1
        if updated:
            await self.db.commit()
        return updated
