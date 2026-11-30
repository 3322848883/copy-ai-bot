# 资金费分摊：交易所按合约汇总资金费，这里按各机器人持仓名义价值占比分摊。
from __future__ import annotations

import logging
import time
from collections import defaultdict
from datetime import datetime

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from api.core.config import get_settings
from api.exchange_clients.registry import get_adapter, is_mock
from api.models.bot import BotPosition, CopyBot, PositionSnapshot
from api.models.user import ApiKey
from api.services.apikeyvault.service import decrypt_credentials
from api.services.botledger.service import OPEN

logger = logging.getLogger("signal-saas.funding")

# Redis 不可用时的进程内游标兜底（重启后从当前时间重新开始，不回补历史）
_CURSORS: dict[int, int] = {}


def _time_ms(value) -> int:
    """统一成毫秒时间戳：Gate 是秒，其余交易所多为毫秒，HTX 可能是日期字符串。"""
    if value is None:
        return 0
    if isinstance(value, str):
        text = value.strip()
        try:
            num = float(text)
        except ValueError:
            try:
                return int(datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp() * 1000)
            except (ValueError, TypeError):
                return 0
    else:
        try:
            num = float(value)
        except (TypeError, ValueError):
            return 0
    if num <= 0:
        return 0
    return int(num * 1000) if num < 1e11 else int(num)


def _normalize_records(exchange: str, records: list[dict]) -> list[dict]:
    """把各交易所字段统一成 {type, contract, change, time(ms)}。"""
    out: list[dict] = []
    for rec in records or []:
        if not isinstance(rec, dict):
            continue
        if exchange == "gate":
            symbol = str(rec.get("contract") or "")
            amount = float(rec.get("change") or 0.0)
        else:
            symbol = str(rec.get("symbol") or "")
            amount = float(rec.get("amount") or 0.0)
        symbol = symbol.replace("_", "").replace("-", "").upper()
        ts = _time_ms(rec.get("time"))
        if symbol and amount and ts:
            out.append(
                {"type": "fund", "contract": symbol, "change": amount, "time": ts}
            )
    return out


class FundingSyncService:
    """拉取资金费流水并分摊；用毫秒游标避免重复入账。"""

    def __init__(self, db: AsyncSession) -> None:
        self.db = db
        self.settings = get_settings()

    async def sync_api_key(self, api_row: ApiKey) -> dict:
        if api_row.status != "active":
            return {"status": "skipped", "reason": "api key inactive"}
        if is_mock(api_row.exchange):
            return {"status": "skipped", "reason": "mock mode"}
        adapter = get_adapter(api_row.exchange)
        income_getter = getattr(adapter, "fetch_funding_income", None)
        fee_getter = getattr(adapter, "fetch_funding_fees", None)
        if income_getter is None and fee_getter is None:
            return {"status": "skipped", "reason": "adapter does not expose funding"}
        key, secret, passphrase = decrypt_credentials(self.settings.vault_key_hex, api_row)
        cursor_ms = self._cursor_get(api_row.id)
        if income_getter is not None:
            raw = await income_getter(key, secret, max(int(cursor_ms // 1000), 0))
        else:
            raw = await fee_getter(key, secret, passphrase, 100)
        records = [
            rec for rec in _normalize_records(api_row.exchange, raw)
            if int(rec["time"]) > cursor_ms
        ]
        result = await FundingAllocator(self.db).allocate(
            api_row.id, api_row.exchange, records
        )
        if records:
            latest = max(int(r["time"]) for r in records)
            self._cursor_set(api_row.id, latest + 1)
        await self.db.commit()
        return {
            "status": "ok", "exchange": api_row.exchange,
            "records": len(records), **result,
        }

    def _redis(self):
        try:
            from redis import Redis

            return Redis.from_url(
                self.settings.redis_url, decode_responses=True,
                socket_connect_timeout=0.3, socket_timeout=0.3,
            )
        except Exception:  # noqa: BLE001
            return None

    def _cursor_get(self, api_key_id: int) -> int:
        r = self._redis()
        if r is not None:
            try:
                raw = r.get(f"funding:cursor:{api_key_id}")
                if raw:
                    return int(raw)
            except Exception:  # noqa: BLE001
                pass
        return _CURSORS.get(api_key_id) or int(time.time() * 1000)

    def _cursor_set(self, api_key_id: int, value: int) -> None:
        _CURSORS[api_key_id] = value
        r = self._redis()
        if r is not None:
            try:
                r.set(f"funding:cursor:{api_key_id}", int(value))
            except Exception:  # noqa: BLE001
                pass



class FundingAllocator:
    """把交易所资金费流水分摊到共享同一 API Key 的机器人。

    资金费是账户级、按合约返回的，交易所不区分机器人。这里按「该合约下
    各机器人持仓名义价值」占比分摊；同一机器人多空两行时按各自名义拆分。
    """

    def __init__(self, db: AsyncSession) -> None:
        self.db = db

    async def allocate(self, api_key_id: int, exchange: str, records: list[dict]) -> dict:
        by_symbol: dict[str, list[float]] = defaultdict(list)
        for rec in records:
            if rec.get("type") != "fund":
                continue
            symbol = str(rec.get("contract") or "").replace("_", "").replace("-", "").upper()
            change = float(rec.get("change") or 0.0)
            if symbol and change:
                by_symbol[symbol].append(change)
        if not by_symbol:
            return {"allocated": 0, "skipped": 0}

        allocated = skipped = 0
        for symbol, changes in by_symbol.items():
            rows = (
                await self.db.execute(
                    select(BotPosition, CopyBot)
                    .join(CopyBot, CopyBot.id == BotPosition.bot_id)
                    .where(
                        BotPosition.status == OPEN,
                        BotPosition.symbol == symbol,
                        CopyBot.api_key_id == api_key_id,
                    )
                )
            ).all()
            if not rows:
                skipped += len(changes)
                continue
            # 同一合约内面值相同，权重里可以约掉；只用 qty×entry 占比
            weights = [
                max(float(pos.qty or 0.0) * float(pos.entry_price or 0.0), 0.0)
                for pos, _ in rows
            ]
            total = sum(weights)
            if total <= 0:
                skipped += len(changes)
                continue
            for change in changes:
                for (pos, bot), weight in zip(rows, weights):
                    share = change * weight / total
                    if share == 0:
                        continue
                    pos.realized_pnl = float(pos.realized_pnl or 0.0) + share
                    snap = await self._snapshot(bot.id, symbol, pos.side)
                    if snap is not None:
                        snap.realized_pnl = float(snap.realized_pnl or 0.0) + share
                    allocated += 1
        await self.db.flush()
        logger.info(
            "funding allocated: api_key=%s records=%s allocated=%s skipped=%s",
            api_key_id, len(records), allocated, skipped,
        )
        return {"allocated": allocated, "skipped": skipped}

    async def _snapshot(
        self, bot_id: int, symbol: str, side: str
    ) -> PositionSnapshot | None:
        return (
            await self.db.execute(
                select(PositionSnapshot).where(
                    PositionSnapshot.bot_id == bot_id,
                    PositionSnapshot.symbol == symbol,
                    PositionSnapshot.side == side,
                    PositionSnapshot.is_open == True,  # noqa: E712
                )
            )
        ).scalars().first()
