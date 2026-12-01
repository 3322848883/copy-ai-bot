"""币安成交驱动信号（operation-history → 持仓推导 → 信号派发）。

与 Gate 的快照差分并行运行、互不影响：
  - 每个 portfolioId 维护「成交游标 + 推导持仓簿」，并持久化到 Redis（重启可续采）；
  - 每轮拉最新成交（窗口被截断时向前翻页，最多 10 页/500 笔），游标之后的成交推导为
    open/add/reduce/close；
  - 冷启动先用 positions 快照建底并把游标定位到最新成交，不发历史信号；
  - 每轮用 positions 快照校准推导仓（快照对部分标的存在盲区，故不删除推导仓）；
  - 每轮末尾用已平仓历史对账，成交流水漏掉的平仓补发 close（兜底静默丢平仓）。

约束：order-history 单页上限 50 笔、相邻请求 ≥2s（由 BinanceScraper 节流），
因此需要高频轮询（默认 8s）并依赖游标增量。
"""
from __future__ import annotations

import json
import logging
import re
import time

from api.core.config import get_settings
from api.services.scraper.adapters.binance import (
    FEED_STATE_KEY,
    FEED_STATE_TTL_S,
    FEED_STATS_KEY,
    MAX_ORDER_PAGES,
    ORDER_PAGE_SIZE,
    BinanceCursor,
    BinanceRawOrder,
    BinanceScraper,
    DerivedBookPosition,
    apply_order,
    binance_symbol_to_unified,
    calibrate_with_positions,
    deserialize_feed_state,
    extract_new_orders,
    order_key,
    prime_cursor,
    replay_orders,
    serialize_feed_state,
    should_fetch_next_page,
)
from api.services.signalfeed.service import FeedEvent
from api.workers.tasks_signal import _handle_events
from api.workers.celery_app import celery_app

logger = logging.getLogger("signal-saas.workers.binance")


def parse_proxy_map(raw: str) -> dict[str, str]:
    """解析 BINANCE_PROXY_MAP：`portfolioId=proxy,id2=proxy2`（逗号/分号/空白分隔）。"""
    out: dict[str, str] = {}
    for part in re.split(r"[,;\s]+", raw or ""):
        if not part or "=" not in part:
            continue
        key, value = part.split("=", 1)
        key, value = key.strip(), value.strip()
        if key and value:
            out[key] = value
    return out


def _mask_proxy(proxy: str) -> str:
    """日志脱敏：隐藏代理 URL 中的账号密码。"""
    return re.sub(r"(//)[^/@]+@", r"\1***@", proxy)


def _position_rows(book: dict[str, DerivedBookPosition], prices: dict[str, float]) -> list[dict]:
    """推导持仓簿 + 最新标记价 → 详情页实时持仓结构。

    币安公开 positions 接口对多数作品集返回空（需登录/风控），因此以成交流水
    推导簿为准（与参考站同源）；杠杆/保证金无公开数据，保持 None 不臆造。
    """
    rows: list[dict] = []
    for raw_symbol, p in book.items():
        # 推导簿键已是统一符号（NVDA_USDT），行情接口需原始符号（NVDAUSDT）
        mark = prices.get(raw_symbol) or prices.get(raw_symbol.replace("_", "")) or p.avg_price or 0.0
        notional = float(p.size or 0) * float(mark or 0)
        # ★ 空单盈亏方向相反：(标记价 - 开仓价) × 数量 × -1，否则浮亏会被显示成正收益
        pnl_sign = -1.0 if str(p.side).lower() == "short" else 1.0
        rows.append(
            {
                "symbol": binance_symbol_to_unified(raw_symbol),
                "side": p.side,
                "qty": p.size,
                "entry_price": p.avg_price,
                "mark_price": mark,
                "unrealized_pnl": round((mark - p.avg_price) * p.size * pnl_sign, 4) if p.avg_price else 0.0,
                "notional_usdt": round(notional, 4),
                "leverage": None,
                "margin_usdt": None,
                "opened_at": None,
            }
        )
    return rows


async def _refresh_closed_positions(
    db, scraper, portfolio_id: str, *, force: bool = False
) -> int:
    """盘中检测到平仓成交后，立即增量刷新「历史仓位」（节流 60s/交易员）。

    原先历史仓位只在每日 00:30 的全量回补里更新，带单员盘中平仓要等到次日
    才出现在详情页。这里在成交驱动轮询命中 close/reduce 时顺手拉最近 1 页
    position-history（50 条），与官方记录同源，幂等 upsert。

    force=True 用于平仓后的延迟补偿：币安 position-history 存在 1~3 分钟索引
    延迟，平仓瞬间拉取往往还看不到该笔记录，必须绕过节流重试。
    """
    import redis.asyncio as aioredis
    from sqlalchemy import select
    from sqlalchemy.dialects.postgresql import insert as pg_insert

    from api.core.config import get_settings
    from api.models.signal import ClosedPosition, Trader
    from api.workers.binance_history import _closed_values

    # 节流：同一交易员 60 秒内只刷一次（避免连续平仓触发密集请求）
    try:
        client = aioredis.from_url(get_settings().redis_url, decode_responses=True)
        try:
            acquired = await client.set(
                f"binance:closed_refresh:{portfolio_id}", "1", ex=60, nx=True
            )
            if not acquired:
                if not force:
                    return 0
                # 强制刷新：重置节流窗口后继续
                await client.set(f"binance:closed_refresh:{portfolio_id}", "1", ex=60)
        finally:
            await client.aclose()
    except Exception:  # noqa: BLE001 Redis 不可用时仍然尝试刷新
        pass

    trader_pk = await db.scalar(
        select(Trader.id).where(
            Trader.exchange == "binance", Trader.trader_id == portfolio_id
        )
    )
    if trader_pk is None:
        return 0
    try:
        positions = await scraper.fetch_closed_positions(portfolio_id, max_pages=1)
    except Exception as exc:  # noqa: BLE001 刷新失败不影响信号派发
        logger.debug("binance closed refresh fail %s: %s", portfolio_id, exc)
        return 0
    if not positions:
        return 0
    stmt = pg_insert(ClosedPosition).values(_closed_values(trader_pk, positions))
    stmt = stmt.on_conflict_do_update(
        constraint="uq_closed_pos_order",
        set_={
            "symbol": stmt.excluded.symbol,
            "side": stmt.excluded.side,
            "profit": stmt.excluded.profit,
            "profit_rate": stmt.excluded.profit_rate,
            "entry_price": stmt.excluded.entry_price,
            "close_price": stmt.excluded.close_price,
            "qty": stmt.excluded.qty,
            "leverage": stmt.excluded.leverage,
            "open_time": stmt.excluded.open_time,
            "close_time": stmt.excluded.close_time,
        },
    )
    await db.execute(stmt)
    logger.info(
        "binance closed refresh: trader=%s rows=%s force=%s",
        portfolio_id,
        len(positions),
        force,
    )
    return len(positions)


async def _schedule_closed_refresh(portfolio_id: str, first_delay: int = 30) -> None:
    """平仓后登记延迟刷新（币安平仓历史有 1~3 分钟索引延迟）。

    轮询循环每轮检查到期标记，最多补偿 4 次（约 30s / 90s / 150s / 210s）。
    """
    import json
    import time as _time

    import redis.asyncio as aioredis

    from api.core.config import get_settings

    try:
        client = aioredis.from_url(get_settings().redis_url, decode_responses=True)
        try:
            await client.set(
                f"binance:closed_due:{portfolio_id}",
                json.dumps({"due": _time.time() + first_delay, "n": 0}),
                ex=900,
            )
        finally:
            await client.aclose()
    except Exception as exc:  # noqa: BLE001 Redis 不可用则放弃补偿（每日回补兜底）
        logger.debug("binance closed due 登记失败 %s: %s", portfolio_id, exc)


async def _take_due_closed_refresh(portfolio_id: str) -> bool:
    """到期则消费一次补偿标记：返回 True 表示本轮应强制刷新。"""
    import json
    import time as _time

    import redis.asyncio as aioredis

    from api.core.config import get_settings

    key = f"binance:closed_due:{portfolio_id}"
    try:
        client = aioredis.from_url(get_settings().redis_url, decode_responses=True)
        try:
            raw = await client.get(key)
            if not raw:
                return False
            state = json.loads(raw)
            if _time.time() < float(state.get("due") or 0):
                return False
            attempts = int(state.get("n") or 0) + 1
            if attempts >= 4:
                await client.delete(key)
            else:
                await client.set(
                    key,
                    json.dumps({"due": _time.time() + 60, "n": attempts}),
                    ex=900,
                )
            return True
        finally:
            await client.aclose()
    except Exception as exc:  # noqa: BLE001
        logger.debug("binance closed due 读取失败 %s: %s", portfolio_id, exc)
        return False


class BinanceFeed:
    """币安成交驱动的内存态（游标 + 推导持仓簿），进程内跨轮复用。"""

    def __init__(self, scraper: BinanceScraper, proxy_map: str = "") -> None:
        self.scraper = scraper
        # portfolioId → 独立出口代理（未配置的源复用默认 scraper）
        self.proxy_map = parse_proxy_map(proxy_map)
        self.scrapers: dict[str, BinanceScraper] = {}
        self.books: dict[str, dict[str, DerivedBookPosition]] = {}
        self.cursors: dict[str, BinanceCursor] = {}
        # 轮转校准游标 + 每个源上次校准时间（开单监控只依赖 order-history）
        self.cal_round: int = 0
        self.last_cal: dict[str, float] = {}

    def _scraper_for(self, trader_id: str) -> BinanceScraper:
        """按 portfolioId 取 scraper：配置了独立代理则每代理一个实例（各自 2s 节流）。"""
        proxy = self.proxy_map.get(str(trader_id))
        if not proxy:
            return self.scraper
        scraper = self.scrapers.get(proxy)
        if scraper is None:
            scraper = BinanceScraper(proxy=proxy)
            self.scrapers[proxy] = scraper
            logger.info(
                "binance 独立出口启用: trader=%s proxy=%s",
                trader_id,
                _mask_proxy(proxy),
            )
        return scraper

    async def close(self) -> None:
        """关闭全部独立代理 scraper + 默认 scraper。"""
        for scraper in list(self.scrapers.values()):
            try:
                await scraper.close()
            except Exception:  # noqa: BLE001
                pass
        self.scrapers.clear()
        await self.scraper.close()

    @staticmethod
    async def _cache_live_positions(scraper: BinanceScraper, trader_id: str, book: dict) -> None:
        """持仓簿 + 标记价写入 Redis（TTL 40 分钟），供策略详情页实时持仓/账户卡使用。

        与 Gate 的 gate:leader:live_pos 同结构；poller 停止后缓存过期自动退化。
        """
        import json
        import time as _time

        try:
            import redis.asyncio as aioredis

            from api.core.config import get_settings

            prices = await scraper.fetch_mark_prices([s.replace("_", "") for s in book.keys()])
            rows = _position_rows(book, prices)
            r = aioredis.from_url(get_settings().redis_url, decode_responses=True)
            try:
                await r.set(
                    f"binance:leader:live_pos:{trader_id}",
                    json.dumps({"ts": _time.time(), "positions": rows}),
                    ex=2400,
                )
                # ★ 成本快照（只存开仓价/数量，7 天）：收益由读取侧用公共行情实时计算，
                #   采集器停摆也不会让实时收益立刻失效
                cost_rows = [
                    {
                        "symbol": row["symbol"],
                        "side": row["side"],
                        "size": row["qty"],
                        "avg_price": row["entry_price"],
                        "margin_usdt": None,
                    }
                    for row in rows
                    if row.get("qty") and row.get("entry_price")
                ]
                await r.set(
                    f"binance:leader:cost:{trader_id}",
                    json.dumps({"ts": _time.time(), "exchange": "binance", "positions": cost_rows}),
                    ex=7 * 24 * 3600,
                )
            finally:
                await r.aclose()
        except Exception as exc:  # noqa: BLE001 缓存失败不影响采集
            logger.debug("binance live pos cache fail trader=%s: %s", trader_id, exc)

    async def _load_state(
        self, trader_id: str
    ) -> tuple[BinanceCursor, dict[str, DerivedBookPosition]] | None:
        """读取持久化的游标 + 推导持仓簿；无记录/脏数据返回 None（走冷启动回放）。"""
        import redis.asyncio as aioredis

        r = aioredis.from_url(get_settings().redis_url, decode_responses=True)
        try:
            raw = await r.get(FEED_STATE_KEY.format(trader_id=trader_id))
        finally:
            await r.aclose()
        if not raw:
            return None
        return deserialize_feed_state(json.loads(raw))

    async def _save_state(
        self, trader_id: str, cursor: BinanceCursor, book: dict[str, DerivedBookPosition]
    ) -> None:
        """游标 + 推导持仓簿写回 Redis（TTL 7 天）；失败只 debug，不影响采集。"""
        try:
            import redis.asyncio as aioredis

            payload = json.dumps(serialize_feed_state(cursor, book), ensure_ascii=False)
            r = aioredis.from_url(get_settings().redis_url, decode_responses=True)
            try:
                await r.set(
                    FEED_STATE_KEY.format(trader_id=trader_id), payload, ex=FEED_STATE_TTL_S
                )
            finally:
                await r.aclose()
        except Exception as exc:  # noqa: BLE001 持久化失败不影响采集
            logger.debug("binance feed state 写入失败 trader=%s: %s", trader_id, exc)

    async def _update_stats(
        self,
        trader_id: str,
        *,
        fields: dict | None = None,
        incr: dict[str, int] | None = None,
    ) -> None:
        """监控计数（Redis hash，TTL 7 天）：pages/fresh/book_size 覆盖写，gap/reconciled 累加。"""
        try:
            import redis.asyncio as aioredis

            key = FEED_STATS_KEY.format(trader_id=trader_id)
            values = {"updated_at": int(time.time())}
            values.update(fields or {})
            r = aioredis.from_url(get_settings().redis_url, decode_responses=True)
            try:
                await r.hset(key, mapping=values)
                for field, amount in (incr or {}).items():
                    await r.hincrby(key, field, amount)
                # 兜底初始化累计字段，保证监控侧字段齐全（0 表示从未触发）
                await r.hsetnx(key, "gap", 0)
                await r.hsetnx(key, "reconciled", 0)
                await r.expire(key, FEED_STATE_TTL_S)
            finally:
                await r.aclose()
        except Exception as exc:  # noqa: BLE001 计数失败不影响采集
            logger.debug("binance feed stats 写入失败 trader=%s: %s", trader_id, exc)

    async def _cold_start(self, trader_id: str) -> None:
        """优先恢复 Redis 持久化状态；无状态才用窗口成交回放 + 快照校准建底。

        ★ 命中持久化状态时不 replay/prime 覆盖游标：窗口外（更早）的成交已经处理过，
          重新 prime 会把重启期间的新成交当成历史而永久丢失。
        """
        scraper = self._scraper_for(trader_id)
        try:
            restored = await self._load_state(trader_id)
        except Exception as exc:  # noqa: BLE001 状态读取失败按无状态冷启动
            logger.debug("binance feed state 读取失败 trader=%s: %s", trader_id, exc)
            restored = None

        if restored is not None:
            cursor, book = restored
            positions = await scraper.fetch_positions(trader_id)
            # 仍做一次快照校准（有仓标的以快照为准，快照为空则保留推导仓）
            calibrate_with_positions(book, positions)
            self.cursors[trader_id] = cursor
            self.books[trader_id] = book
            await self._cache_live_positions(scraper, trader_id, book)
            summary = ", ".join(f"{sym}={p.size:g}" for sym, p in list(book.items())[:8]) or "-"
            logger.info(
                "binance feed 冷启动(状态恢复): trader=%s snapshot=%s book=%s cursor=%s",
                trader_id, len(positions), summary, cursor.last_order_time,
            )
            return

        # ★ 无持久化状态时翻页回放（最多 500 笔）：只回放 50 笔会让窗口外仍持有的仓位
        #   在簿中缺失（positions 对代币化股票恒为空，无法校准补齐），后续平仓被忽略。
        orders, pages, _ = await self._fetch_order_window(
            scraper, trader_id, BinanceCursor()
        )
        book = replay_orders(orders)
        positions = await scraper.fetch_positions(trader_id)
        calibrate_with_positions(book, positions)
        cursor = prime_cursor(orders)
        self.cursors[trader_id] = cursor
        self.books[trader_id] = book
        await self._cache_live_positions(scraper, trader_id, book)
        await self._save_state(trader_id, cursor, book)
        summary = ", ".join(f"{sym}={p.size:g}" for sym, p in list(book.items())[:8]) or "-"
        logger.info(
            "binance feed 冷启动: trader=%s pages=%s snapshot=%s book=%s cursor=%s",
            trader_id, pages, len(positions), summary, cursor.last_order_time,
        )

    @staticmethod
    def _to_events(trader_id: str, orders: list[BinanceRawOrder], book: dict) -> list[FeedEvent]:
        events: list[FeedEvent] = []
        for order in orders:
            effect = apply_order(book, order)
            if effect is None:
                continue
            events.append(
                FeedEvent(
                    trader_id=trader_id,
                    symbol=effect.symbol,
                    action=effect.action,
                    # 币安成交无组合占比：open/add 用机器人自身比例（None）；
                    # reduce/close 携带真实减仓比例，跟单侧按实际幅度减仓
                    percent=effect.percent,
                    side=effect.side,
                    at=effect.at,
                    price=effect.price or None,
                )
            )
        return events

    async def _fetch_order_window(
        self, scraper: BinanceScraper, trader_id: str, cursor: BinanceCursor
    ) -> tuple[list[BinanceRawOrder], int, bool]:
        """翻页拉取成交窗口：返回 (去重后按时间升序的成交, 页数, 是否被最大页数截断)。

        每页 50 笔、最多 10 页（500 笔）；本页已覆盖游标之前 / 不足 50 笔 / 到最大页数
        即停止。翻页只在窗口可能被截断（跨轮成交 >50 笔）时发生，正常轮次仍是 1 页。
        """
        orders: list[BinanceRawOrder] = []
        seen: set[str] = set()
        pages = 0
        page_orders: list[BinanceRawOrder] = []
        for page in range(1, MAX_ORDER_PAGES + 1):
            page_orders = await scraper.fetch_orders(
                trader_id, page_size=ORDER_PAGE_SIZE, page_number=page
            )
            pages = page
            for order in page_orders:
                key = order_key(order)
                if key in seen:
                    continue
                seen.add(key)
                orders.append(order)
            if not should_fetch_next_page(page, page_orders, cursor):
                break
        # 达到最大页数、本页仍满且最早成交 >= 游标时间 → 可能还有更早成交没取到
        truncated = (
            pages >= MAX_ORDER_PAGES
            and len(page_orders) >= ORDER_PAGE_SIZE
            and min(o.order_time for o in page_orders) >= cursor.last_order_time
        )
        orders.sort(key=lambda o: (o.order_time, o.order_id))
        return orders, pages, truncated

    async def _reconcile_closes(
        self, db, scraper: BinanceScraper, trader_id: str, book: dict[str, DerivedBookPosition]
    ) -> int:
        """平仓对账兜底：簿中仍有仓、官方平仓历史显示该仓已平 → 补发 close。

        场景：成交窗口内没有平仓成交（翻页截断/接口漏单），仓位会在簿中一直挂着，
        跟单侧永不减仓。这里用 position-history（官方平仓记录）反查兜底，
        dedupe_key 含 action+毫秒时间+percent，重复补发天然幂等。
        """
        if not book:
            return 0
        from datetime import datetime, timedelta, timezone

        from sqlalchemy import select

        from api.models.signal import ClosedPosition, Trader

        try:
            # 先刷新一次（沿用其 60s/交易员节流，非 force）
            await _refresh_closed_positions(db, scraper, trader_id)
            await db.commit()
        except Exception as exc:  # noqa: BLE001 刷新失败不影响后续对账
            await db.rollback()
            logger.warning("binance 对账刷新失败 trader=%s: %s", trader_id, exc)

        try:
            trader_pk = await db.scalar(
                select(Trader.id).where(
                    Trader.exchange == "binance", Trader.trader_id == trader_id
                )
            )
            if trader_pk is None:
                return 0
            cutoff = datetime.now(timezone.utc) - timedelta(hours=24)
            rows = (
                await db.execute(
                    select(
                        ClosedPosition.symbol,
                        ClosedPosition.side,
                        ClosedPosition.close_price,
                        ClosedPosition.close_time,
                    ).where(
                        ClosedPosition.trader_id == trader_pk,
                        ClosedPosition.close_time.is_not(None),
                        ClosedPosition.close_time >= cutoff,
                    )
                )
            ).all()
        except Exception as exc:  # noqa: BLE001 查询失败只回滚，不影响主采集
            await db.rollback()
            logger.warning("binance 对账查询失败 trader=%s: %s", trader_id, exc)
            return 0

        candidates = []
        for symbol, side, close_price, close_time in rows:
            pos = book.get(str(symbol))
            if pos is None:
                continue
            # 方向必须与簿中仓位一致，避免多空反复时误平
            if str(side or "").lower() != str(pos.side or "").lower():
                continue
            closed_at = (
                close_time
                if close_time.tzinfo
                else close_time.replace(tzinfo=timezone.utc)
            )
            if int(closed_at.timestamp() * 1000) < int(pos.last_trade_at or 0):
                continue
            candidates.append((str(symbol), str(pos.side), closed_at, float(close_price or 0)))

        reconciled = 0
        for symbol, side, closed_at, price in candidates:
            if symbol not in book:  # 前面的补发可能已清掉同名仓
                continue
            event = FeedEvent(
                trader_id=trader_id,
                symbol=symbol,
                action="close",
                percent=1.0,
                side=side,
                at=closed_at,
                price=price,
            )
            try:
                await _handle_events(
                    db, {trader_id: [event]}, follower_ids=set(), exchange="binance"
                )
                await db.commit()
            except Exception as exc:  # noqa: BLE001 单笔补发失败不影响其他标的
                await db.rollback()
                logger.warning(
                    "binance 对账补发失败 trader=%s symbol=%s: %s", trader_id, symbol, exc
                )
                continue
            book.pop(symbol, None)
            reconciled += 1
            logger.warning(
                "binance 对账补发 close: trader=%s symbol=%s closed_at=%s",
                trader_id, symbol, closed_at.isoformat(),
            )
        if reconciled:
            await self._update_stats(trader_id, incr={"reconciled": reconciled})
        return reconciled

    async def poll_leader(self, db, trader_id: str) -> int:
        """单源一轮：翻页拉成交 → 推导 → 派发 → 平仓对账 → 状态持久化。返回产出事件数。"""
        if trader_id not in self.books:
            await self._cold_start(trader_id)
            return 0

        book = self.books[trader_id]
        cursor = self.cursors[trader_id]
        scraper = self._scraper_for(trader_id)
        orders, pages, truncated = await self._fetch_order_window(scraper, trader_id, cursor)

        # ★ 派发失败要回滚游标与持仓簿，下一轮重试，避免成交流水被静默跳过
        prev_cursor = BinanceCursor(
            last_order_time=cursor.last_order_time, seen=set(cursor.seen)
        )
        prev_book = {
            sym: DerivedBookPosition(p.side, p.size, p.avg_price, p.last_trade_at)
            for sym, p in book.items()
        }

        fresh = extract_new_orders(orders, cursor)
        events = self._to_events(trader_id, fresh, book)
        count = 0
        if events:
            try:
                count = await _handle_events(db, {trader_id: events}, follower_ids=set(), exchange="binance")
                await db.commit()
            except Exception:
                await db.rollback()
                self.cursors[trader_id] = prev_cursor
                book.clear()
                book.update(prev_book)
                raise
            logger.info("binance signal: trader=%s events=%s dispatched=%s", trader_id, len(events), count)
            # ★ 平仓/减仓后立即刷新历史仓位，让详情页「历史仓位」跟随操作记录
            has_close = any(e.action == "close" for e in events)
            if any(e.action in ("close", "reduce") for e in events):
                try:
                    # 平仓强制刷新（绕过节流），并登记延迟补偿：
                    # 币安 position-history 有 1~3 分钟索引延迟，平仓瞬间可能还查不到
                    await _refresh_closed_positions(
                        db, scraper, trader_id, force=has_close
                    )
                    await db.commit()
                except Exception as exc:  # noqa: BLE001 刷新失败不影响主流程
                    await db.rollback()
                    logger.warning("binance closed refresh 失败 trader=%s: %s", trader_id, exc)
                if has_close:
                    await _schedule_closed_refresh(trader_id)

        # ★ 平仓后延迟补偿：到期的标记触发一次强制刷新（最多 4 次）
        try:
            if await _take_due_closed_refresh(trader_id):
                await _refresh_closed_positions(
                    db, scraper, trader_id, force=True
                )
                await db.commit()
        except Exception as exc:  # noqa: BLE001 补偿失败不影响主流程
            await db.rollback()
            logger.warning("binance closed 补偿刷新失败 trader=%s: %s", trader_id, exc)

        # ★ 平仓对账兜底：成交流水漏掉的平仓用官方平仓历史补发 close
        try:
            await self._reconcile_closes(db, scraper, trader_id, book)
        except Exception as exc:  # noqa: BLE001 对账异常不影响主采集
            await db.rollback()
            logger.warning("binance 对账异常 trader=%s: %s", trader_id, exc)

        await self._cache_live_positions(scraper, trader_id, book)
        await self._save_state(trader_id, cursor, book)
        await self._update_stats(
            trader_id,
            fields={"pages": pages, "fresh": len(fresh), "book_size": len(book)},
            incr={"gap": 1} if truncated else None,
        )
        if truncated:
            logger.warning(
                "binance 成交窗口可能被截断: trader=%s pages=%s cursor=%s（更早成交可能未取到）",
                trader_id, pages, cursor.last_order_time,
            )
        return count

    async def calibrate_leader(self, trader_id: str) -> None:
        """单源持仓快照校准（每轮只校准一个源，摊平到各轮，避免整轮延迟尖峰）。"""
        if trader_id not in self.books:
            return
        book = self.books[trader_id]
        scraper = self._scraper_for(trader_id)
        positions = await scraper.fetch_positions(trader_id)
        calibrate_with_positions(book, positions)

    async def poll_all(
        self,
        db,
        trader_ids: list[str],
        *,
        keep_ids: set[str] | None = None,
    ) -> int:
        """轮询给定源；keep_ids 为仍受监控的全集（用于保留温/冷源的游标状态）。

        分层轮询时本轮只传「热源 + 到期的温/冷源」，若用本轮列表做清理会把
        未到期的源当成已下架而清空游标，下次冷启动会丢掉这期间的成交信号。
        """
        total = 0
        for trader_id in trader_ids:
            try:
                total += await self.poll_leader(db, trader_id)
            except Exception as exc:  # noqa: BLE001 单源失败不影响其他
                await db.rollback()
                logger.warning("binance feed 单源失败 trader=%s: %s", trader_id, exc)
        # ★ 轮转校准：每轮最多校准一个源，且同一源 60s 内不重复校准。
        #   开单发现只依赖 order-history，校准不应占用每次轮询的节流窗口：
        #   1~3 个源时大部分轮次完全跳过校准，延迟接近单次请求的下限。
        if trader_ids:
            now = time.monotonic()
            for _ in range(len(trader_ids)):
                tid = trader_ids[self.cal_round % len(trader_ids)]
                self.cal_round += 1
                if now - self.last_cal.get(tid, 0) < 60:
                    continue
                self.last_cal[tid] = now
                try:
                    await self.calibrate_leader(tid)
                except Exception as exc:  # noqa: BLE001 校准失败不影响信号
                    logger.warning("binance 校准失败 trader=%s: %s", tid, exc)
                break
        # 清理已取消监控的源，释放内存
        keep = set(keep_ids) if keep_ids is not None else set(trader_ids)
        for stale in set(self.books) - keep:
            self.books.pop(stale, None)
            self.cursors.pop(stale, None)
            self.last_cal.pop(stale, None)
        # 释放已无源使用的独立代理 scraper（含其浏览器会话）
        active_proxies = {
            self.proxy_map[tid] for tid in keep if tid in self.proxy_map
        }
        for proxy in list(self.scrapers):
            if proxy not in active_proxies:
                scraper = self.scrapers.pop(proxy)
                try:
                    await scraper.close()
                except Exception:  # noqa: BLE001
                    pass
        return total


async def load_binance_leaders_tiered(db) -> tuple[list[str], list[str], list[str]]:
    """按优先级分层返回需监控的币安 portfolioId：(热源, 温源, 冷源)。

    分层标准（优先级从高到低）：
      - 热 hot：存在 `CopyBot.status == "active"`（有人在跟单）→ 每轮必采，实时出信号
      - 温 warm：策略 listed/paused（广场展示、详情数据）→ 低频补采
      - 冷 cold：已导入 Trader 但尚未建策略（建历史供审核）→ 更低频补采
    已下架策略且无活跃跟单的源不返回（不消耗采集配额）。

    ★ 同一交易员多策略按最高层级归类（hot > warm > cold）。
    ★ 只取 exchange='binance'：币安与 Gate 的带单员 ID 空间不同，混用会请求错源。
    """
    from sqlalchemy import or_, select

    from api.models.bot import CopyBot
    from api.models.signal import Strategy, Trader

    rows = (
        await db.execute(
            select(Trader.trader_id, Strategy.id, CopyBot.status)
            .outerjoin(Strategy, Strategy.trader_id == Trader.id)
            .outerjoin(CopyBot, CopyBot.strategy_id == Strategy.id)
            .where(
                Trader.exchange == "binance",
                or_(
                    Strategy.id.is_(None),
                    Strategy.status.in_(("listed", "paused")),
                    CopyBot.status == "active",
                ),
            )
        )
    ).all()

    hot: set[str] = set()
    warm: set[str] = set()
    cold: set[str] = set()
    for tid, strategy_id, bot_status in rows:
        tid = str(tid) if tid is not None else ""
        if not tid:
            continue
        if bot_status == "active":
            hot.add(tid)
        elif strategy_id is not None:
            warm.add(tid)  # WHERE 已保证是 listed/paused
        else:
            cold.add(tid)  # 只有 Trader、还没有策略
    warm -= hot
    cold -= hot | warm
    return sorted(hot), sorted(warm), sorted(cold)


async def load_binance_leaders(db) -> list[str]:
    """全部受监控的币安 portfolioId（热/温/冷并集），用于手工/应急单轮入口。"""
    hot, warm, cold = await load_binance_leaders_tiered(db)
    return sorted(set(hot) | set(warm) | set(cold))


async def _poll_binance_once() -> str:
    from api.db.session import get_session_factory

    settings = get_settings()
    scraper = BinanceScraper()
    feed = BinanceFeed(scraper, proxy_map=settings.binance_proxy_map)
    factory = get_session_factory()
    try:
        async with factory() as db:
            leaders = await load_binance_leaders(db)
            if not leaders:
                return "binance: no active leaders"
            total = await feed.poll_all(db, leaders)
            return f"binance: leaders={len(leaders)} events={total}"
    finally:
        await feed.close()
        from api.db.session import get_engine

        await get_engine().dispose()


@celery_app.task(name="signal.poll_binance")
def poll_binance_signals() -> str:
    """手工/应急入口：单轮币安成交驱动采集（生产由 binance_poller 常驻进程负责）。"""
    import asyncio

    return asyncio.run(_poll_binance_once())
