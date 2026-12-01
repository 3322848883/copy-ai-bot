# Checklist：更优价等待入场

## 数据与参数
- [x] `source_signals.price`、`copy_orders.anchor_price/target_price/expires_at/wait_reason` 已建列
- [x] `ix_copy_orders_status` 索引存在，alembic head = `a8b9c0d1e2f3`
- [x] `RISK_RULES` 新增 5 个 `entry_*`，默认值 0/20/300/900/3，标签写明 0 语义
- [x] `risk_rule_bool` 兼容 `1/true/on/yes`
- [x] 后台风控页含「更优价等待入场」参数卡与 `RULE_META`
- [x] `GET /admin/v1/risk/rules` 返回 200 且含 5 个新键

## 决策与执行
- [x] `decide_entry` 判定顺序：关闭→等待时长 0→锚价/行情缺失→锚价超时效→劣化超容忍
- [x] 做多/做空劣化公式与容忍边界正确（单测覆盖）
- [x] `_open_add_locked` 预算扣减 `waiting` 保证金合计
- [x] 等待单保留一条 canceled 行用于同信号幂等，并合并至旧 waiting（qty/保证金累加、锚价加权、截止延长）
- [x] `execute_waiting` 锁内二次确认 waiting、重验预算与风控、以锚价 IOC 成交（非 waiting 不改状态）
- [x] `_risk_timestamp` 优先使用 `_risk_received_at`
- [x] `close`/`reduce` 触发 `_adjust_waiting_on_release`（取消或按比例缩减）

## Watcher 与锚价
- [x] watcher 判定顺序与 spec §6.1 一致；行情失败/Redis 异常仅 skip
- [x] 带单员持仓校验 live_pos → cost，ts 超 600s / 键缺失 / 无匹配方向数量 → canceled
- [x] `entry.watch` 注册进 include 与 beat（10s / expires 8），worker 实际执行成功
- [x] `tasks_signal.poll_live` 同时写入 `sig.price` 与 `sig._price`

## 展示与验证
- [x] 后台订单：状态标签 waiting/expired/canceled + 锚价/目标价/截止/原因字段
- [x] 用户端订单时间线不再把 waiting 误标为提交交易所/失败；前端状态文案与徽标已补
- [x] `test_entry_wait.py` + `test_copyengine_sizing.py` 共 40 passed
- [x] 隔离烟测：创建等待单、二次信号合并、预算汇总 50→150、超时转 expired 全部通过
- [x] `docker compose build api web web-admin` 完成，api/worker/beat/consumer/binance-poller/web/web-admin 均健康
