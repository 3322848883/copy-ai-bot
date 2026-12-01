# Celery 应用（M2/M4 完善）
from __future__ import annotations

from celery import Celery
from celery.schedules import crontab

from api.core.config import get_settings

settings = get_settings()

celery_app = Celery(
    "signal_saas",
    broker=settings.redis_url,
    backend=settings.redis_url,
    include=[
        "api.workers.tasks_signal",
        "api.workers.tasks_profile",
        "api.workers.tasks_payment",
        "api.workers.tasks_reward",
        "api.workers.tasks_reminder",
        "api.workers.tasks_paper",
        "api.workers.tasks_positions",
        "api.workers.tasks_fees",
        "api.workers.tasks_order",
        # ★ 更优价等待入场：10s 扫描 waiting 单（过期/失效取消 + 达标成交）
        "api.workers.tasks_entry",
        # ★ 生产核查修复：copy.process_signal 任务定义于此，必须随 worker 注册
        "api.workers.consumer_signal",
        # ★ 币安成交驱动采集（手工/应急入口；生产由 binance_poller 常驻进程负责）
        "api.workers.binance_signal",
        # ★ 币安已平仓历史回补（position-history → 画像/复盘）
        "api.workers.binance_history",
        # ★ 币安带单榜画像同步（榜单口径 ROI/胜率/回撤，每日 01:10）
        "api.workers.binance_leaderboard",
        # ★ OKX 公开跟单采集（发现/画像/平仓历史/实时持仓差分）
        "api.workers.okx_signal",
    ],
)

celery_app.conf.update(
    task_serializer="json",
    result_serializer="json",
    accept_content=["json"],
    timezone="UTC",
    task_track_started=True,
    beat_schedule={
        # ★ M2 T2.7：每日画像同步 凌晨 00:00-05:00（UTC 00:00 = 北京 08:00；按需求窗口调整）
        "profile-sync-daily": {
            "task": "profile.sync_daily",
            # ★ 修复：0-5 点每小时一次（原 6h×4 次与"每日画像"语义不符）
            "schedule": crontab(hour="0-5", minute="0"),
            "options": {"expires": 60 * 30},
        },
        # ★ 币安平仓历史回补（00:30 错开整点画像任务）：胜率/回撤/交易天数来源
        "profile-backfill-binance": {
            "task": "profile.backfill_binance",
            "schedule": crontab(hour="0", minute="30"),
            "options": {"expires": 60 * 30},
        },
        # ★ 币安榜单画像（01:10，紧跟平仓回补）：官方榜单口径覆盖 ROI/胜率/回撤
        "profile-sync-binance-leaderboard": {
            "task": "profile.sync_binance_leaderboard",
            "schedule": crontab(hour="1", minute="10"),
            "options": {"expires": 60 * 30},
        },
        # ★ OKX 公开带单榜自动入池（01:30，错开币安榜单 01:10）：只进待选池，不自动上架
        "okx-discover": {
            "task": "okx.discover",
            "schedule": crontab(hour="1", minute="30"),
            "options": {"expires": 60 * 30},
        },
        # ★ OKX 画像 + 平仓历史回补（每 6 小时，错开 Gate 整点/17/47 分任务）
        "okx-profile": {
            "task": "okx.profile",
            "schedule": crontab(hour="*/6", minute="23"),
            "options": {"expires": 60 * 50},
        },
        # ★ OKX 已上架策略实时持仓差分（默认 20s；OKX 无成交推送，轮询即延迟）
        #   expires 必须小于调度间隔，避免上一轮未跑完时任务堆积
        "okx-positions": {
            "task": "okx.positions",
            "schedule": float(settings.okx_positions_interval),
            "options": {"expires": max(5, int(settings.okx_positions_interval) - 2)},
        },
        # ★ M2 T2.1：公开带单广场采集（每 30 分钟）
        #   ★ 相位修复（2026-08-20）：原 timedelta 1800s 相位随 beat 启动时刻漂移，
        #     实测漂到 11/41 分与 refresh(17/47) 只差 6 分钟、与 reconcile(600s 公倍数点)
        #     每 30 分钟必然同秒触发——三者互抢 data/scraper-bulk 的 ProcessSingleton 锁。
        #     改 crontab 固定 :02/:32，与 refresh(:17/:47) 错开 15 分钟、
        #     与 reconcile(:09 起) 错开 7 分钟，批量任务各占独立窗口。
        "signal-scrape-all": {
            "task": "signal.scrape_all",
            "schedule": crontab(minute="2,32"),
            "options": {"expires": 60 * 10},
        },
        # ★ 需求补充：信号源详情(画像)定时刷新——所有已上架策略画像按日 upsert，保证策略广场数据新鲜
        #   ★ 错峰修复：原 1800s 固定间隔与 scrape_all（同为 1800s）从 beat 启动同刻起算，
        #     每 30 分钟同时触发争抢 data/scraper 浏览器目录（SingletonLock 冲突实锤）。
        #     改为每小时 17/47 分（间隔 30 分钟），与整点采集错开 ≥17 分钟。
        "signal-refresh-listed-profiles": {
            "task": "signal.refresh_listed_profiles",
            "schedule": crontab(minute="17,47"),
            "options": {"expires": max(settings.signal_profile_refresh_interval, 60)},
        },
        # 实时轮询与10分钟强制对账由独立 live_poller 常驻进程负责，
        # 避免短周期 Celery 任务重启产生采集空窗及登录浏览器目录争抢。
        "order-reconcile-uncertain": {
            "task": "order.reconcile_uncertain",
            "schedule": 30.0,
            "options": {"expires": 25},
        },
        # ★ M4 T4.4：支付轮询（每 2 分钟扫 pending 轮询态）
        "payment-poll": {
            "task": "payment.poll_sweep",
            "schedule": 2 * 60,
        },
        # ★ H4：TTL 过期清理（每 2 分钟，pending 超 30min → expired）
        "payment-expire": {
            "task": "payment.expire_sweep",
            "schedule": 2 * 60,
        },
        # ★ P1 对账：confirmed 但订阅未激活/奖励未触发的订单补偿（每 5 分钟）
        "payment-confirm-reconcile": {
            "task": "payment.confirm_reconcile",
            "schedule": 5 * 60,
        },
        # ★ M4 T4.5：奖励核实释放（每 10 分钟）
        "reward-scan": {
            "task": "reward.scan_verifying",
            "schedule": 10 * 60,
        },
        # ★ 订阅临期提醒（每小时扫描 72h/24h 窗口）
        "reminder-subscription-expiring": {
            "task": "reminder.subscription_expiring",
            "schedule": 3600.0,
        },
        # ★ 数据保留期清理（每日凌晨 03:00 UTC = 北京 11:00）：
        #   删除超期的 source_signals（默认 90 天）和已关闭的老 position_snapshots（默认 30 天），
        #   防止信号表/快照表无限增长拖慢查询性能。
        "signal-vacuum-retention": {
            "task": "signal.vacuum_retention",
            "schedule": crontab(hour="3", minute="0"),
        },
        # ★ 实盘机器人定时同步（每 10 分钟）：刷新交易所浮盈、校准手工平仓、释放预算。
        "positions-sync-live": {
            "task": "positions.sync_live",
            "schedule": 10 * 60,
            "options": {"expires": 9 * 60},
        },
        # ★ 手续费定时对账（每 30 分钟）：估算 0.05% 的订单回查成交明细并补差。
        "fees-reconcile": {
            "task": "fees.reconcile",
            "schedule": 30 * 60,
            "options": {"expires": 25 * 60},
        },
        # ★ 模拟盘 mark_price REST 兜底刷新（每 60s）：WS 实时通道断线时保证价格新鲜。
        #   与 api 容器内 gate_ticker WS 任务互为保险，双通道任一存活即可刷新盈亏。
        "paper-update-marks": {
            "task": "paper.update_marks",
            "schedule": 60.0,
            "options": {"expires": 50},
        },
        # ★ 更优价等待入场 watcher（每 10s）：过期/失效取消 + 达标价成交。
        #   expires 8s < 间隔 10s，避免上一轮未跑完时任务堆积。
        "entry-watch": {
            "task": "entry.watch",
            "schedule": 10.0,
            "options": {"expires": 8},
        },
    },
)
