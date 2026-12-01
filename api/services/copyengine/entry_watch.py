"""更优价等待入场 watcher（spec §6）：10s 轮询 waiting 单，判定过期/失效/成交。

判定顺序严格按 spec §6.1：
1. 非 waiting → skip；2. 超时 → expired；3. 锚价超时效 → expired；
4. 带单员已无该仓位（Redis）→ canceled；5. 行情失败 → skip；
6. 反向超保护范围 → canceled；7. 达到目标价 → execute_waiting；8. 其余 skip。
"""
from __future__ import annotations

import json
import logging
import time
from datetime import datetime, timezone

from sqlalchemy import select

from api.core.config import get_settings
from api.models.bot import CopyOrder
from api.models.signal import SourceSignal
from api.services.copyengine.entry_wait import (
    is_abandon_price,
    is_fill_price,
    load_entry_wait_config,
)
from api.services.copyengine.service import CopyEngine

logger = logging.getLogger("signal-saas.copyengine.entry_watch")

# 带单员持仓快照的允许陈旧窗口（秒）：超过即视为不可信，取消等待。
_LEADER_POS_MAX_AGE_S = 600.0

_COUNTER_KEYS = ("waited", "filled", "expired", "canceled", "skip", "failed")


def _num(value) -> float | None:
    """安全数值解析：None / 空串 / 非数字 → None。"""
    try:
        if value is None or value == "":
            return None
        return float(value)
    except (TypeError, ValueError):
        return None


def _as_utc(value: datetime | None) -> datetime | None:
    """把 naive datetime 视为 UTC（SQLite/无时区列回读场景）。"""
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _norm_symbol(value) -> str:
    return str(value or "").replace("_", "").replace("-", "").strip().upper()


def _norm_side(value) -> str:
    return str(value or "").strip().lower()


class EntryWaitWatcher:
    """等待单扫描器：逐条 check_one，单条异常不影响其它订单。"""

    def __init__(self, db) -> None:
        self.db = db

    async def sweep(self, limit: int = 200) -> dict[str, int]:
        counts = {key: 0 for key in _COUNTER_KEYS}
        rows = (
            await self.db.execute(
                select(CopyOrder.id)
                .where(CopyOrder.status == "waiting")
                .order_by(CopyOrder.expires_at.asc())
                .limit(limit)
            )
        ).scalars().all()
        counts["waited"] = len(rows)
        for order_id in rows:
            try:
                result = await self.check_one(int(order_id))
            except Exception as exc:  # noqa: BLE001 单条失败回滚后继续
                await self.db.rollback()
                counts["failed"] += 1
                logger.warning("entry wait check failed order=%s: %s", order_id, exc)
                continue
            if result in counts:
                counts[result] += 1
            else:
                counts["skip"] += 1
        return counts

    async def check_one(self, order_id: int) -> str:
        order = await self.db.get(CopyOrder, order_id)
        if order is None or order.status != "waiting":
            return "skip"

        now = datetime.now(timezone.utc)

        # 1) 等待超时
        expires_at = _as_utc(order.expires_at)
        if expires_at is not None and expires_at <= now:
            await self._finish(order, "expired", "等待超时，未触发更优价入场")
            return "expired"

        sig = await self.db.get(SourceSignal, order.signal_id)
        if sig is None:
            await self._finish(order, "canceled", "信号不存在，取消等待入场")
            return "canceled"

        cfg = load_entry_wait_config()

        # 2) 锚价超过最大时效
        opened_at = _as_utc(sig.opened_at)
        if (
            cfg.anchor_max_age_seconds > 0
            and opened_at is not None
            and (now - opened_at).total_seconds() > cfg.anchor_max_age_seconds
        ):
            await self._finish(order, "expired", "锚价超过最大时效，取消等待")
            return "expired"

        # 3) 带单员是否仍持有该 symbol + side
        holds = await self._leader_still_holds(sig)
        if holds is None:
            return "skip"  # Redis 不可用：下轮重试，不误取消
        if not holds:
            await self._finish(order, "canceled", "带单员已无该仓位，取消等待入场")
            return "canceled"

        # 4) 当前行情（取不到仅跳过，不取消）
        engine = CopyEngine(self.db)
        try:
            market = float(await engine._market_price(sig.exchange, sig.symbol))
        except Exception as exc:  # noqa: BLE001 行情失败仅跳过（含 ValidationError）
            logger.debug("entry wait price unavailable order=%s: %s", order_id, exc)
            return "skip"
        if market <= 0:
            return "skip"

        anchor = _num(order.anchor_price)
        if anchor is None or anchor <= 0:
            return "skip"

        # 5) 反向超出保护范围
        if is_abandon_price(sig.side, market, anchor, cfg.max_pullback_pct):
            await self._finish(order, "canceled", "价格反向超出保护范围，取消等待入场")
            return "canceled"

        # 6) 达到成交价 → 交由 CopyEngine 重评风控后 IOC 入场
        target = _num(order.target_price) or anchor
        if is_fill_price(sig.side, market, target):
            try:
                result = await engine.execute_waiting(order.id)
            except Exception as exc:  # noqa: BLE001 成交失败不崩溃，下轮重试
                logger.warning("entry wait execute failed order=%s: %s", order_id, exc)
                await self.db.rollback()
                return "skip"
            if result is None:
                return "skip"
            if result.status == "filled":
                return "filled"
            if result.status == "failed":
                return "failed"
            return "canceled"

        return "skip"

    async def _finish(self, order: CopyOrder, status: str, reason: str) -> None:
        """落终态并提交（expired 同样写 fail_reason）。"""
        order.status = status
        order.fail_reason = reason[:255]
        await self.db.commit()

    async def _leader_still_holds(self, sig: SourceSignal) -> bool | None:
        """True=仍持仓；False=已无仓位/快照不可信；None=Redis 异常（本轮跳过）。"""
        live_key = f"{sig.exchange}:leader:live_pos:{sig.source_trader_id}"
        cost_key = f"{sig.exchange}:leader:cost:{sig.source_trader_id}"
        try:
            import redis.asyncio as aioredis

            client = aioredis.from_url(get_settings().redis_url, decode_responses=True)
        except Exception as exc:  # noqa: BLE001 Redis 不可用不取消
            logger.warning("entry wait redis unavailable: %s", exc)
            return None

        try:
            try:
                raw = await client.get(live_key)
                if not raw:
                    raw = await client.get(cost_key)
            finally:
                await client.aclose()
        except Exception as exc:  # noqa: BLE001 连接/读取异常按不可用处理
            logger.warning("entry wait redis read failed key=%s: %s", live_key, exc)
            return None

        if not raw:
            return False
        try:
            data = json.loads(raw)
        except (TypeError, ValueError):
            return False
        if not isinstance(data, dict):
            return False

        ts = _num(data.get("ts"))
        if ts is None or (time.time() - ts) > _LEADER_POS_MAX_AGE_S:
            return False

        positions = data.get("positions")
        if not isinstance(positions, list):
            return False

        want_symbol = _norm_symbol(sig.symbol)
        want_side = _norm_side(sig.side)
        for row in positions:
            if not isinstance(row, dict):
                continue
            if _norm_symbol(row.get("symbol")) != want_symbol:
                continue
            if _norm_side(row.get("side")) != want_side:
                continue
            qty = _num(row.get("qty"))
            if qty is None:
                qty = _num(row.get("size"))
            if qty is not None and abs(qty) > 0:
                return True
        return False
