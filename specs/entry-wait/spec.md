# Spec：更优价等待入场（Pending Better-Price Entry）

- 状态：待审批
- 关联仓库：`copy-ai-bot`
- 日期：2026-12-01

## 1. 目标与范围

当带单员成交后，若平台当前价已经明显劣于带单员成交价（追价成本过高），不立刻 IOC 入场，而是生成一条「等待更优价」意图：

- 在有效期内轮询行情；
- 价格回到带单员成交价（锚价）或更优时，立即 IOC 入场；
- 超时、带单员已平仓/减仓、预算不足、价格反向超出保护范围等情况下放弃并记录。

**不做**：
- 不挂真实 GTC/限价单，不涉及交易所撤单；
- 不做单币种覆盖表、ATR 自适应、单机器人参数覆盖；
- 不改变未开启该功能时的现有行为（默认关闭）。

**参数存储唯一来源**：后台「风控中心」`risk:rule:*`，不在 `sys:setting:*` 重复定义同名参数，避免双数据源。

## 2. 核心语义

### 2.1 锚价

- 锚价 A = 带单员该笔成交价。
- 当前实现仅在 Gate 实时轮询路径以瞬时属性 `sig._price` 存在，进程重启/换 worker 丢失。
- 新增持久化列 `source_signals.price`，写入时同步 `sig._price`。

### 2.2 触发时机（劣化触发）

动作仅限 `open` / `add`；`reduce` / `close` 不进入等待。

设当前市场价 P（机器人交易所公开行情）、锚价 A：

- 做多：`degradation_bps = (P - A) / A * 10000`
- 做空：`degradation_bps = (A - P) / A * 10000`

当 `degradation_bps > entry_chase_tolerance_bps` 时进入等待；否则立即按现有 IOC 逻辑入场（含 P 优于 A 的情况）。

### 2.3 参数与 0 语义

| key | 默认 | 含义 | 0 的语义 |
|---|---:|---|---|
| `entry_wait_enabled` | 0 | 功能总开关 | 关闭＝现有行为 |
| `entry_chase_tolerance_bps` | 20 | 追价容忍（基点） | 0＝不允许任何追价，只要劣于锚价就等待 |
| `entry_wait_seconds` | 300 | 等待有效期（秒） | 0＝不等待，立即执行 |
| `entry_anchor_max_age_seconds` | 900 | 锚价最大时效（秒，从带单员成交时间算） | 0＝不限 |
| `entry_max_pullback_pct` | 3 | 反向放弃阈值（%） | 0＝不限（例如 3 表示价格反向 3% 放弃） |

UI/后台标签必须写明上述 0 语义。

### 2.4 成交与放弃条件

- 成交（执行 IOC）：做多 `P <= A`；做空 `P >= A`。
- 反向放弃（`entry_max_pullback_pct > 0`）：做多 `P < A * (1 - pct/100)`；做空 `P > A * (1 + pct/100)`。
- 过期：`now >= expires_at`（创建时 `expires_at = now + entry_wait_seconds`）。
- 锚价失效（`entry_anchor_max_age_seconds > 0`）：`now - signal.opened_at > max_age`。
- 带单员不再持有该 symbol+side 仓位。
- 机器人停止/暂停、策略下架/关闭跟单、用户冻结、订阅失效、预算不足、风控拒绝。

前 6 类记 `canceled` / `expired`；风控/执行失败记 `failed`（沿用 failure_category）。

## 3. 数据模型

### 3.1 `api/models/signal.py` — `SourceSignal`

新增：

```python
price: Mapped[float | None] = mapped_column(Float, nullable=True)  # 带单员成交价（锚价）
```

### 3.2 `api/models/bot.py` — `CopyOrder`

新增：

```python
anchor_price: Mapped[float | None] = mapped_column(Float, nullable=True)
target_price: Mapped[float | None] = mapped_column(Float, nullable=True)
expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
wait_reason: Mapped[str | None] = mapped_column(String(64), nullable=True)
```

状态新增：`waiting` / `expired` / `canceled`（`String(16)` 已足够）。

### 3.3 迁移

新增 `api/db/migrations/versions/a8b9c0d1e2f3_entry_wait.py`：

- `down_revision = "z7a8b9c0d1e2"`
- `source_signals.price`
- `copy_orders.anchor_price` / `target_price` / `expires_at` / `wait_reason`
- `ix_copy_orders_status`（watcher 扫描索引）

## 4. 新增纯决策模块

`api/services/copyengine/entry_wait.py`：

```python
@dataclass(frozen=True)
class EntryWaitConfig:
    enabled: bool
    chase_tolerance_bps: float
    wait_seconds: float
    anchor_max_age_seconds: float
    max_pullback_pct: float

def load_entry_wait_config() -> EntryWaitConfig: ...
def decide_entry(*, side: str, anchor: float | None, market: float | None,
                 anchor_age_s: float, cfg: EntryWaitConfig) -> str:  # "immediate" | "wait"
def is_fill_price(side: str, market: float, target: float) -> bool: ...
def is_abandon_price(side: str, market: float, anchor: float, max_pullback_pct: float) -> bool: ...
```

`load_entry_wait_config()` 读取 `api.services.settings.service.get_risk_rule / risk_rule_float`。

判定规则（顺序）：

1. `not cfg.enabled` → `immediate`
2. `cfg.wait_seconds <= 0` → `immediate`
3. `anchor is None or anchor <= 0 or market is None or market <= 0` → `immediate`
4. `cfg.anchor_max_age_seconds > 0 and anchor_age_s > cfg.anchor_max_age_seconds` → `immediate`
5. `degradation_bps > cfg.chase_tolerance_bps` → `wait`，否则 `immediate`

## 5. CopyEngine 改造

文件：`api/services/copyengine/service.py`

### 5.1 锚价读取

```python
@staticmethod
def _signal_anchor(sig) -> float | None:
    for value in (getattr(sig, "price", None), getattr(sig, "_price", None)):
        try:
            if value and float(value) > 0:
                return float(value)
        except (TypeError, ValueError):
            pass
    return None
```

### 5.2 等待预算占用

```python
async def _pending_wait_margin(self, bot_id: int, *, exclude_id: int | None = None) -> float:
    # SUM(copy_orders.required_margin_usdt) WHERE bot_id=? AND status='waiting' [AND id<>?]
```

在 `_open_add_locked` 计算 `remaining_budget` 时减去该值：

```python
pending_wait = await self._pending_wait_margin(bot.id)
remaining_budget = max(budget - used - pending_wait, 0.0)
```

等待单不计入账户 90% 敞口；成交时用真实账户权益/占用重新风控。

### 5.3 `_open_add_locked` 等待分支

在完成 `sizer.compute` 之后、`risk.evaluate` 之前：

1. `anchor = self._signal_anchor(sig)`。
2. 若 anchor 存在且功能参数开启：取一次 `_market_price(sig.exchange, sig.symbol)`（失败则退回立即执行）。
3. 调 `decide_entry(...)`。`anchor_age_s = now - sig.opened_at`。
4. 若返回 `wait`：
   - 生成 `CopyOrder(status="waiting", qty=intent.qty, required_margin_usdt=intent.margin_usdt, leverage=resolved, client_order_id=self._client_order_id(bot.id, sig.id), anchor_price=anchor, target_price=anchor, expires_at=now+wait_seconds, wait_reason="等待更优价入场")`；
   - 合并逻辑：查找同 `bot_id + symbol + side` 的既有 `waiting` 单（join `SourceSignal` 取 symbol/side，排除本单）：
     - 旧单 `qty += 新单 qty`；`required_margin_usdt += 新单保证金`；
     - 旧单锚价按 qty 加权平均，`target_price = anchor_price`；
     - 旧单 `expires_at = 新单.expires_at`（延长）；
     - 旧单 `wait_reason = "等待更优价入场（多笔加仓合并）"`；
     - 新单 `status="canceled"`、`fail_reason=f"已合并至 #{old.id}"`、`wait_reason` 同上说明（保留行用于同信号幂等去重）。
   - 提交并返回活跃旧单（若有）或新单；**不做**风控（成交时统一重评）。
5. 若返回 `immediate`：走现有风控 + 下单路径不变。

> 为什么要保留被合并行：`_process_bot` 依赖 `CopyOrder(bot_id, signal_id)` 做同信号幂等；若完全不落行，Celery 重投会把同一信号重复合并。

### 5.4 成交时执行（watcher 调用）

新增 `async def execute_waiting(self, order_id: int) -> CopyOrder | None`：

1. 取 `CopyOrder`，必须仍为 `waiting`；取 bot / sig。
2. 校验 bot 存在且 `status == "active"`；策略 `listed` 且 `follow_enabled`；用户激活/未冻结/未锁定。失败 → `_cancel_wait`。
3. 加载/解密 API Key（模拟盘复用 `_process_bot` 的 paper 分支逻辑）。
4. `contract`、`_check_account_consistency`。
5. 获取 `_account_lock(bot)`；未取得锁则本轮跳过（下轮重试）。
6. 锁内 `db.refresh(order)`，再次确认 `status == "waiting"`。
7. `_submit_waiting_locked(...)`：
   - 重新取余额/权益；
   - `budget` 非空时校验 `virtual_locked_usdt + pending_other + order.required_margin_usdt <= budget`，不足 → `_cancel_wait("保证金预算不足，已放弃等待入场")`；
   - `leverage = _resolve_leverage(...)`；
   - 风控：`OrderIntent(signal_received_at=now, margin_usdt=order.required_margin_usdt, bot_virtual_locked=virtual_locked_usdt, action=sig.action, ...)`，并设置瞬时 `sig._risk_received_at = now`；
     - 拒绝 → `failed`，`failure_category="risk"`，`fail_reason=f"{rule}: {reason}"`；
   - `sig._price = order.anchor_price`；`order.status="pending"`、写回 qty/margin/leverage 并提交；
   - `_execute_order(...)`，`reduce_only=False`；
   - `_finalize(..., order=order, leverage=leverage)`。

新增 `_cancel_wait(order, reason)`：`status="canceled"`、`fail_reason=reason[:255]`、`wait_reason` 保留，提交并返回。

`_risk_timestamp` 增加最高优先级：

```python
forced = getattr(sig, "_risk_received_at", None)
if forced is not None:
    return forced if forced.tzinfo else forced.replace(tzinfo=timezone.utc)
```

### 5.5 平仓/减仓联动

`_process_bot` 在 `close` / `reduce` 路由前调用 `_adjust_waiting_on_release(bot, sig)`：

- `close`：同 `bot_id + symbol` 的所有 `waiting` → `canceled`，原因「带单员已平仓，取消等待入场」。
- `reduce`：同 `bot_id + symbol + side` 的 `waiting` 按比例缩减 qty / required_margin；比例取 `sig.percent`（缺省 0.5）；缩减后低于最小下单量或比例为 0 → `canceled`。
- 提交后再进入原有 close/reduce 执行链。

## 6. Watcher（10s 轮询）

### 6.1 服务 `api/services/copyengine/entry_watch.py`

```python
class EntryWaitWatcher:
    def __init__(self, db): ...
    async def sweep(self, limit: int = 200) -> dict[str, int]: ...
    async def check_one(self, order_id: int) -> str: ...
```

`check_one` 判定顺序：

1. 非 `waiting` → `skip`。
2. `expires_at <= now` → `expired`（`fail_reason="等待超时，未触发更优价入场"`）。
3. 锚价时效：`anchor_max_age_seconds > 0 and now - sig.opened_at > max` → `expired`（`fail_reason="锚价超过最大时效，取消等待"`）。
4. 带单员是否仍持有：Redis
   - 主键 `f"{exchange}:leader:live_pos:{trader_id}"`，回退 `f"{exchange}:leader:cost:{trader_id}"`；
   - `ts` 超过 600s、键缺失、或没有匹配 `symbol + side` 且数量 > 0 的行 → `canceled`（`fail_reason="带单员已无该仓位，取消等待入场"`）。
   - 行内数量兼容 `qty` / `size`；symbol 归一化去 `_`/`-` 后大写比较。
5. 取当前行情；失败 → `skip`（下轮重试，不取消）。
6. 反向放弃 → `canceled`（`fail_reason="价格反向超出保护范围，取消等待入场"`）。
7. 成交条件满足 → `await CopyEngine(db).execute_waiting(order.id)`。
8. 否则 `skip`。

### 6.2 任务 `api/workers/tasks_entry.py`

```python
@celery_app.task(name="entry.watch")
def entry_watch() -> dict:
    return asyncio.run(run_entry_sweep())
```

`run_entry_sweep`：单 DB session，`SELECT id FROM copy_orders WHERE status='waiting' ORDER BY expires_at ASC LIMIT 200`；逐条 `try/except`，单条异常 `rollback` 并继续。

### 6.3 注册 `api/workers/celery_app.py`

- `include` 增加 `"api.workers.tasks_entry"`；
- `beat_schedule` 增加：

```python
"entry-watch": {
    "task": "entry.watch",
    "schedule": 10.0,
    "options": {"expires": 8},
},
```

## 7. 信号价格落库

`api/workers/tasks_signal.py`（`poll_live` 构造 `SourceSignal` 后）：

```python
if ev.price and ev.price > 0:
    sig.price = float(ev.price)
    sig._price = float(ev.price)
```

`SignalStore` 路径当前 `NormalizedSignal` 无价格字段 → 锚价为空 → 决策返回 `immediate`，行为不变。后续如需要覆盖币安/OKX 再单独补价格来源，不在本次范围。

## 8. 后台参数与页面

### 8.1 `api/routers/admin/risk.py` — `RISK_RULES`

新增（`group="更优价入场"`）：

```python
"entry_wait_enabled": {"default": 0, "label": "更优价等待入场", "unit": "", "group": "更优价入场", "bool": True},
"entry_chase_tolerance_bps": {"default": 20, "label": "追价容忍（0=不允许任何追价）", "unit": "bps", "group": "更优价入场"},
"entry_wait_seconds": {"default": 300, "label": "等待时长（0=不等待）", "unit": "s", "group": "更优价入场"},
"entry_anchor_max_age_seconds": {"default": 900, "label": "锚价最大时效（0=不限）", "unit": "s", "group": "更优价入场"},
"entry_max_pullback_pct": {"default": 3, "label": "反向放弃阈值（0=不限）", "unit": "%", "group": "更优价入场"},
```

### 8.2 `api/services/settings/service.py`

新增布尔读取辅助（供 copyengine 使用）：

```python
def risk_rule_bool(key: str, default: bool) -> bool:
    raw = get_risk_rule(key, "1" if default else "0")
    return str(raw) in ("1", "true", "True", "on", "yes")
```

### 8.3 `web-admin/app/risk/page.tsx`

- 新增一张「更优价等待入场」参数卡：开关、追价容忍、等待时长、锚价时效、反向放弃阈值；
- `RULE_META` 补充 5 个 key 的 label/unit/bool；
- 卡片描述明确 0 语义。

## 9. 订单展示

### 9.1 `api/routers/admin/orders.py`

- `STATUS_LABEL` 增加：`waiting: "等待更优价"`、`expired: "等待超时"`、`canceled: "已取消"`；
- 返回字段增加 `anchor_price`、`target_price`、`expires_at`、`wait_reason`。

### 9.2 `api/services/bots/service.py` — `get_orders`

- 返回同样 4 个字段；
- `timeline` 对 `waiting` / `expired` / `canceled` 给出正确文案与状态，不把等待误标为「提交交易所/失败」。

### 9.3 `web-admin/app/orders/page.tsx`

- `STATUSES` 增加 `waiting` / `expired` / `canceled`；
- `statusBadge` 增加对应 badge（等待=info，超时/取消=muted）；
- 价格列：等待单显示锚价/目标价，无成交均价时显示 `—`。

### 9.4 `web-ui/app/bots/page.tsx`

- 最近订单：`waiting` 显示「等待更优价」+ 目标价；`expired/canceled` 显示灰色状态文本；
- 仅 `failed` 显示「失败·查看原因」，避免等待/取消被当成失败。

## 10. 边界与一致性

- 同一 `(bot_id, symbol, side)` 最多一条 `waiting`（合并保证）。
- 等待单不产生真实委托，不占用虚拟锁定；预算只做“预留扣减”。
- 成交时重新校验预算、账户敞口、订阅、策略状态、紧急制动、每日亏损、并发节流。
- 价格取不到时本轮跳过等待单，不误取消。
- Redis 锁不可用时沿用现有降级（放行），但 `_claim_live_execution` 仍保证交易所侧幂等。
- 模拟盘：`_execute_order` 走 `PaperBroker`，锚价作为 `signal_price`，同样受等待逻辑约束。

## 11. 验证

### 11.1 单元测试 `api/tests/unit/test_entry_wait.py`

覆盖：

- 做多/做空劣化超过容忍 → `wait`；未超过 → `immediate`；
- 容忍=0：只要劣化即 `wait`；等于/优于锚价 → `immediate`；
- 功能关闭、等待时长=0、锚价缺失 → `immediate`；
- 锚价超时效 → `immediate`（创建侧）；（watcher 侧另有 expired 判定）
- `is_fill_price` 多空对称；
- `is_abandon_price` 多空对称、`0` 不限制。

运行：

```bash
python -m pytest api/tests/unit/test_entry_wait.py -q
```

### 11.2 迁移与运行校验

```bash
docker exec copy-ai-bot-db-1 psql -U signal -d signal_saas -c "\d copy_orders"
docker exec copy-ai-bot-db-1 psql -U signal -d signal_saas -c "\d source_signals"
```

### 11.3 部署

```bash
docker compose build api
docker compose up -d --no-build api worker beat consumer binance-poller
```

如 `web-ui` / `web-admin` 为容器服务，则同时重建；否则走现有前端发布流程。

### 11.4 烟测

1. 后台开启 `entry_wait_enabled`，等待时长设 120s、容忍 5bps、反向阈值 0（不限）。
2. 构造带单员开仓且平台价劣化 > 5bps：应生成 `waiting` 订单，预算扣减生效。
3. 价格回落至锚价：watcher 执行成交，状态转 `filled`。
4. 价格继续反向超过阈值：转 `canceled`。
5. 关闭功能：恢复立即 IOC。

## 12. 影响文件清单

| 文件 | 变更 |
|---|---|
| `api/models/signal.py` | `SourceSignal.price` |
| `api/models/bot.py` | `CopyOrder` 4 个等待字段 |
| `api/db/migrations/versions/a8b9c0d1e2f3_entry_wait.py` | 新迁移 |
| `api/services/copyengine/entry_wait.py` | 新增纯决策模块 |
| `api/services/copyengine/entry_watch.py` | 新增 watcher |
| `api/services/copyengine/service.py` | 等待创建/合并/预算/执行/取消/减仓联动 |
| `api/workers/tasks_entry.py` | 新增 `entry.watch` |
| `api/workers/celery_app.py` | include + beat |
| `api/workers/tasks_signal.py` | 持久化锚价 |
| `api/routers/admin/risk.py` | 5 个参数 |
| `api/services/settings/service.py` | `risk_rule_bool` 辅助 |
| `api/routers/admin/orders.py` | 状态标签 + 等待字段 |
| `api/services/bots/service.py` | 用户订单时间线/字段 |
| `web-admin/app/risk/page.tsx` | 参数卡 |
| `web-admin/app/orders/page.tsx` | 状态筛选/徽标 |
| `web-ui/app/bots/page.tsx` | 最近订单状态展示 |
| `api/tests/unit/test_entry_wait.py` | 新增单测 |

## 13. 审批

实现前需确认：

1. 参数只在「风控中心」`risk:rule:*` 维护（不重复写入系统设置）。
2. 合并策略为「新信号落行后被标记 canceled 并入旧 waiting 单」，用于保留幂等。
3. 等待单在成交时才做风控，创建时不评估（避免延迟红线误杀等待意图）。
4. 锚价时效在创建时超限→立即执行；等待中超限→`expired`。
5. 币安/OKX 通过 `SignalStore` 的信号暂无锚价，功能对其等价于关闭（本次不补价格来源）。
