"""币安信号常驻进程：独立于 Gate live_poller，避免 WAF/限流互相拖累。

启动：`python -m api.workers.binance_poller`（compose 中对应 binance-poller 服务）。
"""
from __future__ import annotations

import asyncio
import logging
import time

from api.core.config import get_settings
from api.db.session import get_session_factory
from api.services.scraper.adapters.binance import BinanceScraper
from api.workers.binance_signal import BinanceFeed, load_binance_leaders_tiered

logger = logging.getLogger("signal-saas.binance-poller")


async def _heartbeat() -> None:
    """写 Redis 心跳供监控/告警判断常驻进程是否存活。"""
    try:
        import redis.asyncio as aioredis

        import time

        client = aioredis.from_url(get_settings().redis_url, decode_responses=True)
        await client.set("signal:binance_poller:heartbeat", time.time())
        await client.aclose()
    except Exception:  # noqa: BLE001 心跳失败不影响采集
        pass


async def main() -> None:
    # 常驻进程不经过 uvicorn 日志初始化，需显式配置，否则 INFO 级采集日志全部丢失
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    # 若已被宿主库（celery 等）配置过 handler，basicConfig 不生效，显式抬高根级别
    logging.getLogger().setLevel(logging.INFO)
    # 开发环境 ORM echo 会淹没采集日志，仅保留告警
    logging.getLogger("sqlalchemy.engine").setLevel(logging.WARNING)
    logging.getLogger("sqlalchemy.engine.Engine").setLevel(logging.WARNING)
    settings = get_settings()
    interval = max(0.5, settings.binance_poll_interval)
    # ★ 单轮看门狗：WAF 挑战/浏览器通道异常时 httpx 可能长期挂起，
    #   若不设上限会卡死整个常驻循环（心跳停更 → 采集静默中断数小时）。
    poll_timeout = max(90, interval * 10)
    # ★ 分层轮询：热源每轮必采；温/冷源按间隔补采且单轮限额，避免挤占热源 2s 节流窗口
    warm_interval = max(1, settings.binance_warm_poll_interval)
    cold_interval = max(warm_interval, settings.binance_cold_poll_interval)
    warm_max = max(0, settings.binance_warm_max_per_round)
    cold_max = max(0, settings.binance_cold_max_per_round)
    scraper = BinanceScraper()
    feed = BinanceFeed(scraper, proxy_map=settings.binance_proxy_map)
    factory = get_session_factory()
    # portfolioId → 上次采集时间（温/冷源到期判断；热源每轮必采不看此表）
    last_poll: dict[str, float] = {}
    logger.info(
        "binance poller 启动: interval=%ss poll_timeout=%ss warm=%ss/%s cold=%ss/%s mode=%s proxy=%s",
        interval, poll_timeout, warm_interval, warm_max, cold_interval, cold_max,
        scraper.mode, "on" if scraper.proxy else "off",
    )
    try:
        while True:
            # 先写心跳：即使本轮采集卡住，监控也能区分「进程存活」与「进程死亡」
            await _heartbeat()
            try:
                async with factory() as db:
                    hot, warm, cold = await load_binance_leaders_tiered(db)
                    all_ids = set(hot) | set(warm) | set(cold)
                    now = time.monotonic()
                    # 热源（有活跃跟单）每轮必采且排在最前，优先占用 2s 节流窗口
                    due: list[str] = list(hot)
                    due += [
                        tid for tid in warm
                        if now - last_poll.get(tid, 0.0) >= warm_interval
                    ][:warm_max]
                    due += [
                        tid for tid in cold
                        if now - last_poll.get(tid, 0.0) >= cold_interval
                    ][:cold_max]
                    for tid in due:
                        last_poll[tid] = now
                    # 已不再监控的源清理计时，防止内存随导入历史无限增长
                    for stale in set(last_poll) - all_ids:
                        last_poll.pop(stale, None)
                    if due:
                        count = await asyncio.wait_for(
                            feed.poll_all(db, due, keep_ids=all_ids), timeout=poll_timeout
                        )
                        if count:
                            logger.info(
                                "binance poller: hot=%s warm=%s cold=%s due=%s events=%s",
                                len(hot), len(warm), len(cold), len(due), count,
                            )
                    else:
                        # 无热源且无到期温/冷源：仅清理内存态
                        await asyncio.wait_for(
                            feed.poll_all(db, [], keep_ids=all_ids), timeout=30
                        )
            except asyncio.TimeoutError:
                logger.error("binance poller 单轮超时（>%ss），放弃本轮并重建采集通道", poll_timeout)
                try:
                    from api.services.notification.fanout import NotifyFanoutService

                    async with factory() as alert_db:
                        await NotifyFanoutService(alert_db).notify_operator(
                            "币安采集超时", "ERROR",
                            f"币安单轮采集超过 {poll_timeout}s 未返回，已中断本轮（检查代理/WAF）",
                            target="binance",
                        )
                except Exception:  # noqa: BLE001
                    pass
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 单轮失败不中断常驻循环
                logger.exception("binance poller 单轮失败，%ss 后重试", interval)
                # ★ 运营告警：按小时桶去重，避免每 8s 刷屏
                try:
                    from api.services.notification.fanout import NotifyFanoutService

                    async with factory() as alert_db:
                        await NotifyFanoutService(alert_db).notify_operator(
                            "币安采集失败", "ERROR",
                            f"币安单轮采集失败：{type(exc).__name__}，请检查代理/WAF 通道",
                            target="binance",
                        )
                except Exception:  # noqa: BLE001
                    pass
            await asyncio.sleep(interval)
    finally:
        await feed.close()
        from api.db.session import get_engine

        await get_engine().dispose()


if __name__ == "__main__":
    asyncio.run(main())
