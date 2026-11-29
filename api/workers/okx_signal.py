"""OKX 跟单信号采集（发现 → 画像 → 平仓历史 → 实时持仓差分）。

数据链路（全部走公开接口，无需登录；适配器见 scraper/adapters/okx.py）：
  1. okx.discover  每日 01:30  公开带单榜 → 新面孔写入 Trader（待选池，不上架）
  2. okx.profile   每 6 小时   榜单/统计画像 + 已平仓历史（详情页交易记录）
  3. okx.positions 每 60 秒    仅已上架 OKX 策略：当前持仓 diff → source_signals → CopyEngine

★ 空快照语义（与 Gate/Binance 不同）：OKX 持仓接口对「隐藏持仓」和「真空仓」
  都返回空 posData，二者不可区分。因此：
    - 当前持仓非空：正常 diff（新增=open，消失=close，数量变化=add/reduce）
    - 当前持仓为空：不直接判全平仓；改用 position-history 新增的 allClose 记录
      确认真实平仓（隐藏持仓不会产生平仓记录），否则保持基线不动。
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import time
from datetime import date, datetime, timezone

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert

from api.core.config import get_settings
from api.services.scraper.adapters.okx import OkxRawTrader, OkxScraper
from api.workers.celery_app import celery_app

logger = logging.getLogger("signal-saas.workers.okx")

EXCHANGE = "okx"
STATE_PREFIX = "okx:feed:state:A:{trader_id}"
STATE_TTL_S = 7 * 24 * 3600
LIVE_POS_KEY = "okx:leader:live_pos:{trader_id}"
LIVE_POS_TTL_S = 2400


# ───────────────────────── 纯函数 ─────────────────────────


def _closed_seq(external_id: str) -> int:
    """OKX posId(19~20 位数字) → BigInteger 去重键（复用 gate_order_id 列的既有契约）。"""
    digits = "".join(ch for ch in str(external_id) if ch.isdigit())
    if digits:
        value = int(digits)
        return value if value < 2**63 else int(digits[-18:])
    return int(hashlib.sha256(str(external_id).encode()).hexdigest()[:15], 16)


def _parse_int(value) -> int:
    """'137/600' / '1,234' / 998 → int。"""
    text = str(value if value is not None else "").replace(",", "").strip()
    if "/" in text:
        text = text.split("/", 1)[0]
    try:
        return int(float(text))
    except (TypeError, ValueError):
        return 0


def _profile_values(trader: OkxRawTrader) -> dict:
    return {
        "roi_7d": trader.roi_7d,
        "roi_30d": trader.roi_30d,
        "roi_90d": trader.roi_90d,
        "roi_all": trader.roi_all,
        "win_rate_30d": trader.win_rate_30d,
        "win_rate_all": trader.win_rate_all,
        "max_drawdown": trader.max_drawdown,
        "trading_days": trader.trading_days,
        "profit_usdt": trader.profit_usdt,
    }


async def _save_profile(db, trader_pk: int, values: dict) -> None:
    """当日画像 upsert（口径与 Gate 一致：ROI/胜率/回撤均为百分数）。"""
    from api.models.signal import TraderProfile

    payload = {"trader_id": trader_pk, "snapshot_date": date.today(), **values}
    stmt = pg_insert(TraderProfile).values(**payload)
    stmt = stmt.on_conflict_do_update(
        constraint="uq_trader_profile_date",
        set_={k: v for k, v in payload.items() if k not in ("trader_id", "snapshot_date")},
    )
    await db.execute(stmt)


async def _latest_profile(db, trader_pk: int) -> dict:
    """最近一条画像的 ROI 字段（榜单未见时沿用，避免把 ROI 清零）。"""
    from api.models.signal import TraderProfile

    row = (
        await db.execute(
            select(TraderProfile)
            .where(TraderProfile.trader_id == trader_pk)
            .order_by(TraderProfile.snapshot_date.desc())
            .limit(1)
        )
    ).scalars().first()
    if row is None:
        return {"roi_7d": 0.0, "roi_30d": 0.0, "roi_90d": 0.0, "roi_all": 0.0,
                "max_drawdown": 0.0, "profit_usdt": None}
    return {
        "roi_7d": row.roi_7d,
        "roi_30d": row.roi_30d,
        "roi_90d": row.roi_90d,
        "roi_all": row.roi_all,
        "max_drawdown": row.max_drawdown,
        "profit_usdt": row.profit_usdt,
    }


def _values_from_trade_data(trade_data: dict, roi: dict) -> dict:
    """trade-data（带单统计）→ 画像字段；ROI/回撤沿用最近快照。"""
    win = 0.0
    try:
        win = round(float(str(trade_data.get("winRatio") or 0)) * 100, 4)
    except (TypeError, ValueError):
        win = 0.0
    return {
        "roi_7d": roi.get("roi_7d", 0.0),
        "roi_30d": roi.get("roi_30d", 0.0),
        "roi_90d": roi.get("roi_90d", 0.0),
        "roi_all": roi.get("roi_all", 0.0),
        "win_rate_30d": win,
        "win_rate_all": win,
        "trading_days": _parse_int(trade_data.get("initialDay")),
        "max_drawdown": roi.get("max_drawdown", 0.0),
        "profit_usdt": roi.get("profit_usdt"),
    }


async def _upsert_closed(db, trader_pk: int, rows: list[dict]) -> int:
    """已平仓记录入库（posId 去重，纯展示）；只 add 不 commit。"""
    from api.models.signal import ClosedPosition

    ids = [_closed_seq(r["external_id"]) for r in rows if r.get("external_id")]
    if not ids:
        return 0
    existing = set(
        (await db.execute(
            select(ClosedPosition.gate_order_id).where(
                ClosedPosition.trader_id == trader_pk,
                ClosedPosition.gate_order_id.in_(ids),
            )
        )).scalars().all()
    )
    n = 0
    for row in rows:
        gid = _closed_seq(row["external_id"]) if row.get("external_id") else None
        if not gid or gid in existing:
            continue
        db.add(ClosedPosition(
            trader_id=trader_pk,
            gate_order_id=gid,
            symbol=row["symbol"],
            side=row["side"],
            profit=row.get("profit"),
            profit_rate=row.get("profit_rate"),
            entry_price=row.get("entry_price"),
            close_price=row.get("close_price"),
            qty=row.get("qty"),
            leverage=row.get("leverage"),
            margin=row.get("margin"),
            open_time=row.get("open_time"),
            close_time=row.get("close_time"),
        ))
        existing.add(gid)
        n += 1
    return n


# ───────────────────────── 1) 发现/入池（每日） ─────────────────────────


async def run_okx_discover(limit: int | None = None, pages: int | None = None) -> dict:
    """公开带单榜 → 刷新已知交易员画像，并把新面孔写入待选池（不自动上架）。"""
    from api.db.session import get_session_factory
    from api.models.signal import Trader

    settings = get_settings()
    limit = settings.okx_auto_pool_limit if limit is None else max(0, int(limit))
    pages = pages or settings.okx_rank_pages
    stats = {"scanned": 0, "updated": 0, "created": 0}
    scraper = OkxScraper()
    try:
        traders = await scraper.fetch_top_traders(pages=pages)
        stats["scanned"] = len(traders)
        if not traders:
            return stats
        factory = get_session_factory()
        async with factory() as db:
            known = {
                t.trader_id: t
                for t in (
                    await db.execute(select(Trader).where(Trader.exchange == EXCHANGE))
                ).scalars().all()
            }
            for raw in traders:
                trader = known.get(raw.trader_id)
                if trader is not None:
                    if raw.name and trader.name != raw.name:
                        trader.name = raw.name
                    if raw.followers and trader.followers != raw.followers:
                        trader.followers = raw.followers
                    await _save_profile(db, trader.id, _profile_values(raw))
                    stats["updated"] += 1
                    continue
                if not settings.okx_auto_pool_enabled or stats["created"] >= limit:
                    continue
                trader = Trader(
                    exchange=EXCHANGE,
                    trader_id=raw.trader_id,
                    name=raw.name,
                    followers=raw.followers,
                )
                db.add(trader)
                await db.flush()
                await _save_profile(db, trader.id, _profile_values(raw))
                known[raw.trader_id] = trader
                stats["created"] += 1
            await db.commit()
        return stats
    finally:
        await scraper.close()


# ───────────────────────── 2) 画像 + 平仓历史（每 6 小时） ─────────────────────────


async def run_okx_profile(limit: int | None = None, only: str | None = None) -> dict:
    """刷新 OKX 交易员画像（榜单/统计口径）并回补平仓历史。"""
    from api.db.session import get_session_factory
    from api.models.signal import Trader

    settings = get_settings()
    limit = settings.okx_profile_limit if limit is None else max(1, int(limit))
    stats = {"traders": 0, "profiled": 0, "closed_rows": 0, "failed": 0}
    scraper = OkxScraper()
    try:
        rank_map: dict[str, OkxRawTrader] = {}
        if not only:
            rank_map = {
                t.trader_id: t for t in await scraper.fetch_top_traders(pages=settings.okx_rank_pages)
            }
        factory = get_session_factory()
        async with factory() as db:
            stmt = select(Trader).where(Trader.exchange == EXCHANGE)
            if only:
                stmt = stmt.where(Trader.trader_id == only)
            else:
                stmt = stmt.order_by(Trader.id.desc()).limit(limit)
            traders = (await db.execute(stmt)).scalars().all()
            for trader in traders:
                stats["traders"] += 1
                try:
                    raw = rank_map.get(trader.trader_id)
                    info = await scraper.fetch_trader_info(trader.trader_id)
                    trade_data = None if raw is not None else await scraper.fetch_trade_data(trader.trader_id)
                    name = (raw.name if raw else None) or trader.name
                    followers = (
                        raw.followers if raw else
                        _parse_int((info or {}).get("followerNum")) or
                        _parse_int((trade_data or {}).get("followerNum"))
                    )
                    if name and trader.name != name:
                        trader.name = name
                    if followers and trader.followers != followers:
                        trader.followers = followers
                    if raw is not None:
                        values = _profile_values(raw)
                    elif trade_data:
                        values = _values_from_trade_data(trade_data, await _latest_profile(db, trader.id))
                    else:
                        values = None
                    if values:
                        await _save_profile(db, trader.id, values)
                        stats["profiled"] += 1
                    history = await scraper.fetch_position_history(
                        trader.trader_id, limit=settings.okx_closed_limit
                    )
                    if history:
                        stats["closed_rows"] += await _upsert_closed(db, trader.id, history)
                    await db.commit()
                except Exception as exc:  # noqa: BLE001 单个失败不阻断
                    await db.rollback()
                    stats["failed"] += 1
                    logger.warning("okx profile %s 失败: %s", trader.trader_id, exc)
        return stats
    finally:
        await scraper.close()


# ───────────────────────── 3) 实时持仓差分（每 60 秒） ─────────────────────────


async def _state_get(r, trader_id: str) -> dict | None:
    raw = await r.get(STATE_PREFIX.format(trader_id=trader_id))
    if not raw:
        return None
    try:
        data = json.loads(raw)
        pos = data.get("pos")
        if not isinstance(pos, dict):
            return None
        sides = data.get("sides")
        return {
            "ts": float(data.get("ts") or 0),
            "pos": {k: float(v) for k, v in pos.items()},
            "sides": sides if isinstance(sides, dict) else {},
        }
    except (TypeError, ValueError):
        return None


async def _state_set(r, trader_id: str, pos: dict[str, float], sides: dict[str, str]) -> None:
    await r.set(
        STATE_PREFIX.format(trader_id=trader_id),
        json.dumps({"ts": time.time(), "pos": pos, "sides": sides}),
        ex=STATE_TTL_S,
    )


async def _cache_live_positions(r, trader_id: str, rows: list[dict]) -> None:
    """详情页实时持仓缓存（与 Gate/币安同结构；读取见 strategies.service）。"""
    positions = [
        {
            "symbol": row["symbol"],
            "side": row["side"],
            "qty": row["qty"],
            "entry_price": row["entry_price"],
            "mark_price": row["mark_price"],
            "unrealized_pnl": row["unrealized_pnl"],
            "notional_usdt": row["notional_usdt"],
            "margin_usdt": row["margin_usdt"],
            "leverage": row["leverage"],
            "opened_at": (
                datetime.fromtimestamp(row["c_time"] / 1000, tz=timezone.utc).isoformat()
                if row.get("c_time") else None
            ),
            "update_time": int(time.time() * 1000),
        }
        for row in rows
    ]
    await r.set(
        LIVE_POS_KEY.format(trader_id=trader_id),
        json.dumps({"ts": time.time(), "positions": positions}),
        ex=LIVE_POS_TTL_S,
    )


async def _poll_trader(scraper: OkxScraper, r, trader_id: str) -> tuple[list, bool]:
    """单个交易员一轮差分 → (事件列表, 是否发生平仓)。"""
    from api.services.signalfeed.service import FeedEvent

    current = await scraper.fetch_current_positions(trader_id, with_specs=False)
    if current is None:
        return [], False
    now = datetime.now(timezone.utc)
    state = await _state_get(r, trader_id)
    # ★ 组合键 symbol:side：OKX 支持双向持仓（同一合约可同时多空），仅用 symbol 会互相覆盖
    cur_pos: dict[str, float] = {}
    cur_sides: dict[str, str] = {}
    cur_symbol: dict[str, str] = {}
    cur_time: dict[str, datetime] = {}
    for row in current:
        key = f"{row['symbol']}:{row['side']}"
        cur_pos[key] = float(row["contracts"])
        cur_sides[key] = row["side"]
        cur_symbol[key] = row["symbol"]
        cur_time[key] = (
            datetime.fromtimestamp(row["c_time"] / 1000, tz=timezone.utc)
            if row.get("c_time") else now
        )
    if state is None:
        await _state_set(r, trader_id, cur_pos, cur_sides)
        await _cache_live_positions(r, trader_id, current)
        logger.info("okx feed: %s 首次建立基线（%d 个存量持仓跳过）", trader_id, len(cur_pos))
        return [], False

    prev = state["pos"]
    prev_sides = state["sides"]
    total_notional = sum(abs(float(row.get("notional_usdt") or 0)) for row in current)
    share = {
        f"{row['symbol']}:{row['side']}": (
            abs(float(row.get("notional_usdt") or 0)) / total_notional if total_notional > 0 else 0.0
        )
        for row in current
    }

    def _symbol_of(key: str) -> str:
        return key.split(":", 1)[0]

    events: list[FeedEvent] = []
    has_close = False
    if cur_pos:
        for key in sorted(set(cur_pos) - set(prev)):
            events.append(FeedEvent(
                trader_id=trader_id, symbol=cur_symbol[key], action="open",
                percent=share.get(key, 0.0), side=cur_sides[key],
                at=cur_time[key],
            ))
        for key in sorted(set(prev) - set(cur_pos)):
            events.append(FeedEvent(
                trader_id=trader_id, symbol=_symbol_of(key), action="close",
                percent=None, side=prev_sides.get(key) or key.split(":", 1)[-1] or "long",
                at=now,
            ))
            has_close = True
        for key in sorted(set(prev) & set(cur_pos)):
            old, new = prev[key], cur_pos[key]
            delta = new - old
            epsilon = max(abs(old), abs(new), 1.0) * 1e-9
            if abs(delta) <= epsilon:
                continue
            ratio = min(max(abs(delta) / old, 0.0), 1.0) if old > 0 else 1.0
            events.append(FeedEvent(
                trader_id=trader_id, symbol=cur_symbol[key],
                action="add" if delta > 0 else "reduce",
                percent=ratio, side=cur_sides[key],
                # ★ 加减仓用检测时刻：OKX 只给持仓最初开仓时间（cTime 不随加减仓变化），
                #   沿用 cTime 会让信号「年龄」= 开仓至今，被陈旧红线整段丢弃、永不执行
                at=now,
            ))
        new_pos = cur_pos
    else:
        # ★ 空快照：隐藏持仓/真空仓不可区分 → 只认 position-history 的 allClose
        new_pos = prev
        if prev:
            history = await scraper.fetch_position_history(trader_id, limit=20)
            if history is not None:
                last_ms = state["ts"] * 1000
                closed: set[str] = set()
                for row in history:
                    key = f"{row.get('symbol')}:{row.get('side')}"
                    close_at = row.get("close_time")
                    if key not in prev or key in closed:
                        continue
                    if str(row.get("close_type") or "") != "allClose" or close_at is None:
                        continue
                    if close_at.timestamp() * 1000 <= last_ms:
                        continue
                    events.append(FeedEvent(
                        trader_id=trader_id, symbol=row.get("symbol"), action="close",
                        percent=None, side=prev_sides.get(key) or row.get("side") or "long",
                        at=close_at,
                    ))
                    closed.add(key)
                if closed:
                    has_close = True
                    new_pos = {k: qty for k, qty in prev.items() if k not in closed}

    await _state_set(r, trader_id, new_pos, cur_sides if cur_pos else prev_sides)
    await _cache_live_positions(r, trader_id, current)
    return events, has_close


async def run_okx_positions(max_traders: int | None = None) -> dict:
    """已上架 OKX 策略的实时持仓差分 → 落库 + 派发 CopyEngine。"""
    import redis.asyncio as aioredis

    from api.db.session import get_session_factory
    from api.models.signal import Strategy, Trader

    settings = get_settings()
    cap = settings.okx_positions_max_traders if max_traders is None else max(1, int(max_traders))
    stats = {"traders": 0, "events": 0, "closed_rows": 0, "failed": 0}
    if not settings.okx_enabled:
        return stats
    scraper = OkxScraper()
    r = aioredis.from_url(settings.redis_url, decode_responses=True)
    try:
        factory = get_session_factory()
        async with factory() as db:
            traders = (
                await db.execute(
                    select(Trader)
                    .join(Strategy, Strategy.trader_id == Trader.id)
                    .where(Trader.exchange == EXCHANGE, Strategy.status == "listed")
                    .order_by(Trader.id)
                    .limit(cap)
                )
            ).scalars().all()
            if not traders:
                return stats
            events_map: dict[str, list] = {}
            refresh_closed: list[Trader] = []
            for trader in traders:
                try:
                    events, has_close = await _poll_trader(scraper, r, trader.trader_id)
                except Exception as exc:  # noqa: BLE001 单个失败不阻断整轮
                    stats["failed"] += 1
                    logger.warning("okx positions %s 失败: %s", trader.trader_id, exc)
                    continue
                stats["traders"] += 1
                if events:
                    events_map[trader.trader_id] = events
                if has_close:
                    refresh_closed.append(trader)
            if events_map:
                from api.workers.tasks_signal import _handle_events

                stats["events"] = await _handle_events(
                    db, events_map, follower_ids=set(), exchange=EXCHANGE
                )
                await db.commit()
            # 平仓后立即回补历史（详情页交易记录跟随）
            for trader in refresh_closed:
                try:
                    history = await scraper.fetch_position_history(
                        trader.trader_id, limit=settings.okx_closed_limit
                    )
                    if history:
                        stats["closed_rows"] += await _upsert_closed(db, trader.id, history)
                        await db.commit()
                except Exception as exc:  # noqa: BLE001
                    await db.rollback()
                    logger.warning("okx closed refresh %s 失败: %s", trader.trader_id, exc)
        return stats
    finally:
        await r.aclose()
        await scraper.close()


# ───────────────────────── Celery 入口 ─────────────────────────


@celery_app.task(name="okx.discover")
def discover_okx_traders(limit: int | None = None, pages: int | None = None) -> dict:
    """每日 01:30：OKX 公开带单榜自动入池（只进待选池，不自动上架）。"""
    try:
        return asyncio.run(run_okx_discover(limit=limit, pages=pages))
    except Exception as exc:  # noqa: BLE001
        logger.exception("okx discover failed: %s", exc)
        raise


@celery_app.task(name="okx.profile")
def sync_okx_profiles(limit: int | None = None, only: str | None = None) -> dict:
    """每 6 小时：画像 + 平仓历史回补（后台导入时传 only 精确刷新单个）。"""
    try:
        return asyncio.run(run_okx_profile(limit=limit, only=only))
    except Exception as exc:  # noqa: BLE001
        logger.exception("okx profile failed: %s", exc)
        raise


@celery_app.task(name="okx.positions")
def poll_okx_positions(max_traders: int | None = None) -> dict:
    """每 60 秒：已上架 OKX 策略持仓差分（开/加/减/平）。"""
    try:
        return asyncio.run(run_okx_positions(max_traders=max_traders))
    except Exception as exc:  # noqa: BLE001
        logger.exception("okx positions failed: %s", exc)
        raise
