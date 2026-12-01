# Tasks：更优价等待入场

按顺序执行；每完成一项更新状态。

## T1 数据模型与迁移
- [x] `api/models/signal.py`：`SourceSignal.price`
- [x] `api/models/bot.py`：`CopyOrder.anchor_price/target_price/expires_at/wait_reason`
- [x] 新增 `api/db/migrations/versions/a8b9c0d1e2f3_entry_wait.py`（down_revision=`z7a8b9c0d1e2`，含 `ix_copy_orders_status`）
- [x] 本地/容器执行迁移，校验表结构

## T2 后台参数
- [x] `api/routers/admin/risk.py`：新增 5 个 `RISK_RULES` 参数（含 0 语义标签）
- [x] `api/services/settings/service.py`：新增 `risk_rule_bool`
- [x] `web-admin/app/risk/page.tsx`：新增参数卡 + `RULE_META`
- [x] 校验 `/admin/v1/risk/rules` 返回新键

## T3 纯决策模块与单测
- [x] 新增 `api/services/copyengine/entry_wait.py`
- [x] 新增 `api/tests/unit/test_entry_wait.py`
- [x] `python -m pytest api/tests/unit/test_entry_wait.py -q` 全绿

## T4 CopyEngine 等待链路
- [x] `_signal_anchor` / `_pending_wait_margin`
- [x] `_open_add_locked`：预算扣减 + 等待决策分支
- [x] 等待单创建与合并（保留被合并行用于幂等）
- [x] `execute_waiting` / `_submit_waiting_locked` / `_cancel_wait`
- [x] `_risk_timestamp` 支持 `_risk_received_at`
- [x] `_process_bot`：close/reduce 前 `_adjust_waiting_on_release`

## T5 Watcher 与定时任务
- [x] 新增 `api/services/copyengine/entry_watch.py`
- [x] 带单员持仓 Redis 校验（live_pos → cost，10min 过期）
- [x] 新增 `api/workers/tasks_entry.py`
- [x] `api/workers/celery_app.py`：include + `entry-watch` beat（10s/expires 8）

## T6 锚价落库
- [x] `api/workers/tasks_signal.py`：`sig.price` + `sig._price`

## T7 订单展示
- [x] `api/routers/admin/orders.py`：状态标签 + 等待字段
- [x] `api/services/bots/service.py`：`get_orders` 字段 + timeline
- [x] `web-admin/app/orders/page.tsx`：筛选/徽标/价格
- [x] `web-ui/app/bots/page.tsx`：等待/超时/取消状态展示

## T8 验证与部署
- [x] 单测全绿
- [x] `docker compose build api`
- [x] `docker compose up -d --no-build api worker beat consumer binance-poller`
- [x] 表结构、`/admin/v1/risk/rules`、等待单烟测（见 spec §11.4）
- [x] `docker compose build web web-admin` 并重建（前端状态/参数展示生效）
