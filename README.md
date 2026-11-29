# OmniAlpha 信号聚合跟单平台（signal-saas）

全市场优质信号一网打尽 + 一键跟单 SaaS，AI 引擎 7×24 扫描信号、智能识别、自动执行。
平台不生产信号、不做自营、不抽水不返佣，唯一收入为订阅费；用户资金始终留在自己的交易所账户。
信号源可持续扩展：爬虫广场（模式 A）+ 跟单账户 WS 镜像（模式 B）+ 未来个人策略接入；执行层直连交易所官方 API，已接入 **Gate / Binance / OKX / Bybit / Bitget / HTX 六家**（按 `ENABLED_EXCHANGES` 启停）。

## 功能全景

| 端 | 页面/模块 | 说明 |
|---|---|---|
| 前台 | 首页数据看板 | 4 指标卡（余额/奖励/机器人/订阅）、新手引导、我的跟单、实时行情、最近订单，WS 实时刷新 |
| 前台 | 登录 / 注册 | 邮箱注册 + 6 位验证码（5 分钟）、好友邀请码选填（限注册后 24h 内绑定）、交易所邀请码选填（注册后可补填，管理员复核通过后按后台配置发放邀请奖励）、防自邀防循环 |
| 前台 | 策略广场 / 策略详情 | 带单员画像、收益曲线（SVG）、持仓与订单、一键创建跟单 |
| 前台 | 我的跟单 | 机器人列表、统计条、修改配置（比例/杠杆/模式）、删除（双重确认）、暂停/恢复 |
| 前台 | 邀请中心 / 奖励 | 邀请链接、海报生成、奖励明细（状态筛选 + 分页）、24h 倒计时 |
| 前台 | 提现 | 申请表单（TRC-20/BEP-20/ERC-20/APTOS 地址正则校验）、记录列表、状态流转 |
| 前台 | 个人中心 | API Key 绑定/解绑（同交易所支持多账户）、Passphrase、好友邀请码绑定（24h 时限）、交易所邀请码补填（待复核/已通过/已驳回状态展示）、交易所选择 |
| 前台 | 订阅 | 试用（5U 仅 1 次）/ 正式（19.9U/30 天）/ 90 天 / 365 天套餐、多链 USDT 支付、自动核实 |
| 前台 | 帮助中心 / 工单 | 8 步系统教程、6 家交易所专属指南、FAQ、客服入口、工单提交与进度查询 |
| 前台 | 执行透明 | 订单时间线（信号→任务→交易所→成交/失败原因）、资金费流水、资金流水 Tab、策略评分与评价 |
| 后台 | 多模块 | 用户/信号源/跟单订单/主号下级审核/钱包账本/邀请奖励/支付订单/提现审核/风控/审计日志/交易所邀请码/信号会话/工单处理 |
| 实时 | WebSocket 8 频道 | strategy.update / signal.new / bot.position / bot.order / pnl.tick / account.balance / reward.tick / withdrawal.status |

## 技术栈

- **后端**：Python 3.11 + FastAPI + SQLAlchemy（async）+ Alembic + Celery + Redis + JWT + pyotp（后台 TOTP）
- **前端**：Next.js 15（App Router）+ TypeScript，前台与后台同仓库隔离
- **执行层**：决策 B，弃用 ccxt，直接对接 6 家交易所官方 API（AES-256-GCM 凭证保险库，OKX/Bitget 支持 Passphrase）
- **数据**：PostgreSQL（生产）/ SQLite（本地开发一键直跑）
- **监控**：Prometheus + Grafana + `/metrics` + `/healthz`

## 架构决策

- **决策 B**：执行层直接对接 6 家官方 API（`api/exchange_clients/`），适配器统一接口（test_connect / fetch_balance / check_permissions / place_order / fetch_order / fetch_positions）。
- **单体**：后端为单个 FastAPI 应用（`api/`），19 业务服务模块 + 前台/后台双端。
- **隔离**：后台与前台完全隔离（独立登录 / JWT aud=admin / 写操作强制 audit-log / TOTP 双因素 + 5 次错误锁定 15 分钟）。
- **双轨信号源**：模式 A 爬虫（Gate 带单广场，3-8s）/ 模式 B 跟单账户 WS 镜像（1.5-3s），信号清洗标准化，延迟红线 A>10s、B>5s 丢弃（**close/reduce 风险释放动作豁免红线**，避免无界敞口）。
- **跟单引擎**：USDT 本位换算 4 步法、独立虚拟账本隔离、8 类失败归因、币种/精度/余额风控；跟单阀门 `follow_enabled` 由后台管理员显式控制，隐藏仓位策略默认不可跟单。
- **下单口径（六家统一）**：限价 **IOC** + 0.5% 滑点保护（买入上浮、卖出下浮），价格按各币种 tick 买向下/卖向上对齐；信号缺价才退化市价。**不做反向开仓**，减仓/平仓只按本账户真实持仓、带 `reduce_only` 执行。
- **跟单配置**：金额支持固定 / 账户比例 / 按仓位比例；杠杆支持固定 / 跟随交易员 / 该币种最大；加入时可选择「仅跟新单」或「同步当前已开仓位」（同步只读持仓，不下单）。
- **订阅变现**：试用/正式双套餐、多链支付自动核实（即时 3 项 + 4 次轮询）、到期禁开仓加仓、试用限购数据库强校验；**邀请奖励套餐**（平台池命中 / 交易所邀请码复核通过后，按后台「系统设置 · 邀请奖励」配置的套餐发放，已有订阅自动叠加顺延）；平台合作子账号仍免订阅。
- **邀请奖励**：10% 奖励 + 24h 延迟核实（防退款回滚）、1h 批量 5U 防刷检测、负数冻结提现；好友码限注册后 24h 内绑定（不允许事后补填）。
- **需求修复**：G03-G27 编号跟踪（见 `docs/2026-08-12-signal-saas-platform-design.md`）。

## 目录结构

```
信号聚合AI/
├── api/                 # FastAPI 单体后端
│   ├── core/            # config / security(JWT+Vault) / logging / metrics / middleware
│   ├── db/              # base / session / migrations(Alembic)
│   ├── models/          # 18 张 ORM 表（audit/billing/bot/exchange/signal/user）
│   ├── schemas/         # Pydantic 请求/响应
│   ├── routers/         # v1（前台 13 路由）+ admin（后台 13 路由，隔离）
│   ├── services/        # 19 个业务服务模块（scraper/adapters：gate 快照差分 + binance 成交驱动）
│   ├── exchange_clients/# 6 家官方客户端适配器（决策 B）
│   ├── workers/         # Celery 任务（信号/画像/奖励/支付/提醒）
│   ├── ws/              # WebSocket Hub（8 频道 + pnl.tick 周期推送）
│   └── tests/           # 单元 + 集成测试
├── web-ui/               # Next.js 15 前台 SPA（独立应用，无后台路由）
│   ├── app/              # 前台页面路由（首页/策略/跟单/钱包/邀请/订阅）
│   ├── components/       # Nav / WsProvider / RiskDisclosureModal 等
│   └── lib/              # api 客户端 + ws 客户端（心跳/重连/频道分发）
├── web-admin/            # Next.js 15 后台 SPA（独立应用，经子域访问）
│   ├── app/              # 后台页面路由（根路径：/users /review /orders …）
│   ├── components/       # AdminShell / ConfirmDialog / ExchangeTabs
│   └── lib/              # admin api 客户端（adminAccess token）
├── deploy/              # docker-compose + nginx + prometheus + grafana
├── docs/                # 设计 / 框架 / 开发计划 / 验收报告 / UI 成品（33 份）
├── scripts/             # 建库 / 种子 / 备份 / 密钥轮换脚本
└── data/                # 运行时数据（signal_session 会话，不入库）
```

## 快速开始（本地 SQLite 直跑）

```bash
# 1. 创建并激活 venv
python -m venv .venv
# Windows: .venv\Scripts\activate

# 2. 安装依赖
pip install -r requirements.txt

# 3. 用 SQLite 本地库启动后端（无需 Docker）
set DATABASE_URL=sqlite+aiosqlite:///./dev.db
set REDIS_URL=redis://localhost:6379/0
set JWT_SECRET=dev-secret-please-change-in-prod
uvicorn api.main:app --reload
# 健康检查: http://localhost:8000/healthz
# API 文档: http://localhost:8000/docs

# 4. 初始化演示数据（策略/画像/机器人/订单/订阅/邀请/奖励）
python scripts/rebuild_devdb.py
python scripts/seed_demo.py

# 5. 启动前端（双 SPA：前台 + 后台各自独立应用）
cd web-ui
npm install
npm run dev
# 前台: http://localhost:3000

# 另开终端启动后台
cd ../web-admin
npm install
npm run dev
# 后台: http://localhost:3001（独立应用，登录页 /login）
```

> 本地测试账号：`alice@test.com / test123456`（前台用户），`admin@test.com / admin123456`（后台管理员）。生产本地测试环境：`648511672@qq.com / 648511672`（见 `scripts/set-prod-local-env.ps1`）。

## 环境变量（`.env`）

| 变量 | 说明 | 本地默认 |
|---|---|---|
| `APP_ENV` / `DEBUG` | 运行环境 / 调试开关 | `dev` / `true` |
| `JWT_SECRET` | JWT 签名密钥（生产必填 ≥32 位） | `dev-secret-please-change-in-prod` |
| `VAULT_KEY_HEX` | API Key 加密主密钥（AES-256-GCM） | 64 位 hex |
| `DATABASE_URL` | 数据库连接串 | PG `postgresql+asyncpg://signal:signal@localhost:5432/signal_saas` |
| `REDIS_URL` | Redis（限流/Celery） | `redis://localhost:6379/0` |
| `SMTP_HOST/PORT/MAIL_FROM` | 邮件（验证码，Mailhog 本地调试） | `localhost:1025` |
| `SCRAPER_REAL` / `SCRAPER_HEADLESS` | 模式 A 真实采集开关 / 有头模式 | `1` / `false` |
| `BROWSER_PROXY_URL` | 浏览器采集代理（gate.com 被墙时必配）。非 Docker 直跑填 `http://127.0.0.1:7897`；Docker 容器内经中继填 `http://host.docker.internal:17897`；海外服务器留空 | 空 |
| `BINANCE_PROXY_URL` | 币安采集代理（空=直连；被 WAF 拦截时 auto 模式自动降级浏览器） | 空 |
| `BINANCE_COLLECT_MODE` | 币安采集通道：`auto`（直连优先+浏览器兜底）/ `direct` / `browser` | `auto` |
| `BINANCE_BROWSER_PATH` | 币安浏览器通道 Chrome 路径（空=系统 Chrome，缺失回退内置 chromium） | 空 |
| `BINANCE_PROBE_LEADER_ID` | 币安采集健康探测 portfolioId | `5075281354358777856` |
| `NOTIFY_SIGNAL_ENABLED` | 信号命中机器人后是否扇出外部渠道（站内消息始终写入） | `true` |
| `NOTIFY_HTTP_TIMEOUT_S` | 外部渠道单次请求超时 | `10` |
| `SIGNAL_FOLLOWER_LEADER_IDS` | 模式 B 跟单 leader_id 列表 | `["32801","24264"]` |
| `SIGNAL_SESSION_ENABLED` | 持久化浏览器会话（后台登录 Gate） | `true` |

### 生产部署环境变量（`docker-compose.prod.yml` 强制必填）

| 变量 | 说明 |
|---|---|
| `SITE_DOMAIN` | 前台主域名（如 `signal-saas.com`），nginx 反代 + TLS |
| `ADMIN_SUBDOMAIN` | 后台子域（如 `admin.signal-saas.com`），独立 SPA 入口；证书须覆盖该子域 |
| `CORS_ORIGINS` | 生产 CORS 白名单，须含前台域名 + 后台子域（如 `https://signal-saas.com,https://admin.signal-saas.com`）；禁止 `*`/`localhost` |
| `POSTGRES_PASSWORD` | 生产 DB 密码 |
| `GRAFANA_ADMIN_PASSWORD` | Grafana 管理员密码 |

> 部署步骤（服务器 Docker / 服务器原生 / 本地开发）见 `docs/DEPLOYMENT.md`；完整上线清单见 `docs/PRODUCTION_CHECKLIST.md`；操作演练见 `docs/OPERATIONS_RUNBOOK.md`。

### 执行层下单口径（六家统一）

信号触发后由 `OrderRouter` 计算保护价并下**限价 IOC**：

- **保护价**：买入 = 信号价 × (1 + 0.5%)，卖出 = 信号价 × (1 − 0.5%)；IOC 立即撮合，未成交部分由交易所自动撤销，失败不重试、不追价。
- **成交价**：不是信号价，而是当时盘口在保护价内的最优价；行情越过保护价则本单直接不成交（归因 `slippage`）。
- **精度**：价格 tick / 数量步长均按「交易所 + 币种」实时拉取并缓存 1 小时，不写死全局常量；价格取整买入向下、卖出向上，保证只会更保守。
- **无价信号**：信号本身不带成交价时才退化市价单；正常成交历史驱动的信号都带价格。
- **反向开仓**：不支持。减仓/平仓读取本账户真实持仓后以 `reduce_only` 执行，超量只清零。
- **模拟盘**：与实盘同口径——按当前行情价成交，越过保护价同样拒单，不再“有信号价必成交”。

| 交易所 | tick 来源 | 字段 |
|---|---|---|
| Binance | `fapi/v1/exchangeInfo` | `PRICE_FILTER.tickSize` |
| Gate | `/futures/usdt/contracts/{合约}` | `order_price_round` |
| OKX | `api/v5/public/instruments` | `tickSz` |
| Bybit | `v5/market/instruments-info` | `priceFilter.tickSize` |
| Bitget | `api/v2/mix/market/contracts` | `pricePlace` |
| HTX | `swap_contract_info` | `price_tick` |

> 详细变更与验证记录见 `docs/2026-11-28-execution-layer-ioc-and-exchange-parity.md`。

### 币安信号源（成交驱动）

币安跟单接口受 AWS WAF 保护，且快照接口无成交时间、对代币化股票等标的存在盲区，
因此采用「操作记录 → 持仓推导」而非快照差分（实现：`api/services/scraper/adapters/binance.py`）。

| 接口 | 方法 | 用途 |
| --- | --- | --- |
| `lead-data/positions` | GET | 当前持仓（冷启动建底 + 每轮校准） |
| `lead-portfolio/detail` | GET | 带单员画像（aum/sharpe 等官方口径） |
| `lead-portfolio/order-history` | POST | 逐笔成交，含毫秒 `orderTime`，驱动信号 |

约束与行为：

- **双通道**：直连优先（`BINANCE_PROXY_URL`），遇 `202 + x-amzn-waf-action:challenge` 自动降级浏览器；浏览器过一次 WAF 后所有请求走页面内 `fetch`（单请求 ~200ms）
- **限流**：相邻请求间隔 ≥2s（`BINANCE_MIN_REQUEST_GAP_MS`），否则 `code=11012005`
- **窗口**：`order-history` 只能取最新 50 笔 → 8s 高频轮询（`BINANCE_POLL_INTERVAL`）+ 游标增量；冷启动只建底不发历史信号
- **推导**：`positionSide` 判开/平；超量平仓只清零、不反向开仓；冷启动先用窗口成交回放重建持仓（防 `positions` 盲区导致平仓丢失），再用快照校准；快照整体为空时不清理推导仓
- **信号**：`percent=None` → 按机器人自身比例下单；信号 `exchange='binance'`，与 Gate 互不串源
- **榜单**：币安无公开榜单，`portfolioId` 由后台「信号源」人工导入后，机器人跟单即触发监控

```bash
# 连通性检查（不依赖数据库/Redis）
python scripts/check_binance.py --id=5075281354358777856 --orders

# 常驻采集（生产由 compose 的 binance-poller 服务运行）
python -m api.workers.binance_poller

# 手工单轮（应急）
celery -A api.workers.celery_app call signal.poll_binance
```

**平仓历史回补（position-history）**

币安 `detail` 不提供胜率/最大回撤/交易天数，改由已平仓记录聚合：

- `position-history` 分页拉取（50 条/页，默认 5 页），幂等写入 `trader_closed_positions`
  （复用 Gate 表：`gate_order_id` 存 positionId 数值序列）
- 聚合胜率、30d 胜率、最大回撤、交易天数、ROI 写入 `trader_profiles`
  （ROI/回撤以当前保证金余额 aum 为基准；aum 缺失时 ROI 记 0，不臆造）
- 每日 00:30 由 Celery Beat 执行 `profile.backfill_binance`；也可手动：

```bash
python scripts/backfill_binance.py --id=5075281354358777856 --pages=5
```

### 消息推送（站内 + 外部五渠道）

信号命中机器人后，`CopyEngine.handle_signal` 在订单事务提交后旁路扇出；失败只写 `notify_logs`，不影响下单：

| 通道 | 场景 | 接入方式 |
| --- | --- | --- |
| 站内 | 在线前台 | 原有 `notifications` 表 + WebSocket `notification.new` |
| 飞书 | 用户 / 运营 | 群机器人 webhook（可选签名密钥） |
| 企业微信 | 用户 / 运营 | 群机器人 webhook（markdown） |
| Telegram | 用户 / 运营 | bot token + chat_id（HTML 转义） |
| 邮件 | 用户 / 运营 | 复用后台 SMTP 配置 |
| 微信（个人） | 用户 | iLink Bot API：扫码登录 + 常驻网关 + 6 位绑定码 |

关键设计：

- **幂等**：`notify_logs.dedupe_key` 唯一索引（sha256），同一信号对同一渠道只发一次
- **加密**：渠道密钥 AES-256-GCM（AAD `notify:{user_id}:{channel}`），接口只回显脱敏与 `has_secret`
- **旁路**：逐渠道 `PENDING → SENT/FAILED/SKIPPED` 回写，异常绝不上抛
- **运营告警**：后台「系统设置 → 通知推送」写 `notify_operator_json`；Gate/币安采集失败已接入（按小时桶去重）
- **模板**：信号标题与各渠道正文可在后台配置，默认 `{}` 保持内置样式

```bash
# 用户侧接口（前台「通知设置」页已接入）
GET    /v1/notify/channels             # 我的渠道（脱敏）
POST   /v1/notify/channels             # 新增/修改
DELETE /v1/notify/channels/{id}
POST   /v1/notify/channels/{id}/test   # 发测试消息
POST   /v1/notify/channels/{id}/enabled  # 启用/停用渠道
POST   /v1/notify/telegram/chats       # 校验 bot token 并列出可推送会话（自动填 chat_id）
POST   /v1/notify/wechat/qr-login      # 生成绑定二维码（每个用户登录自己的微信机器人）
GET    /v1/notify/wechat/qr-login/status  # 轮询扫码状态，确认后保存该用户的微信渠道
GET    /v1/notify/logs                 # 最近发送记录
```

### 信号通知模板

后台「系统设置 → 通知推送 → 信号通知模板（JSON）」可覆盖标题与各渠道正文（`title` / `text` / `markdown` / `telegram` / `email`），未配置的渠道继续用内置样式。

| 变量 | 含义 |
| --- | --- |
| `{action}` | 开仓 / 加仓 / 减仓 / 平仓 |
| `{symbol}` | 统一符号，如 `BTC_USDT` |
| `{side}` | 多 / 空 |
| `{leader}` | 带单员名称 |
| `{qty}` | 成交数量（无数量时为空串） |
| `{percent}` | 仓位占比，如 `20.00%`（无占比时为空串） |
| `{leverage}` | 杠杆倍数 |
| `{time}` | 成交时间（UTC） |
| `{status}` | 执行结果：`执行：成功` / `执行：失败（原因）` |
| `{title}` | 渲染后的标题，可在正文中引用 |

```json
{
  "title": "{action} {symbol} {side}",
  "text": "【{title}】\n带单员：{leader}\n币种：{symbol} / {side}\n仓位：{percent}\n{status}",
  "markdown": "**{title}**\n> 带单员：{leader}\n> 仓位：{percent}\n> {status}",
  "telegram": "<b>{title}</b>\n带单员：{leader}\n{status}",
  "email": "<h3>{title}</h3><p>带单员：{leader}</p><p>{status}</p>"
}
```

> `telegram` / `email` 会对变量值做 HTML 转义，模板字面量按原样输出；`text` / `markdown` 原样输出。


## API 概览

- 前台 `api/routers/v1/`：auth、identity、account、apikeys、strategies、bots、dashboard、subscriptions、payments、referrals、rewards、withdrawals、notify、support、ws
- 后台 `api/routers/admin/`（prefix `/admin/v1`，aud=admin）：auth（含 TOTP 双因素：`totp-verify` / `totp/setup` / `totp/confirm` / `totp/disable`）、users、exchange_invites、signals、withdrawals、payments、audit、risk、signal_session、orders、review、wallets、invites
- 实时 `GET /ws/stream?token=<JWT>`：鉴权（aud=web）后推送 8 频道，30s 心跳保活，断线自动重连

## 里程碑

| M | 内容 | 状态 |
|---|------|------|
| M0 | 仓库初始化 + api 单体骨架 | ✅ 已完成 |
| M1 | 注册/身份/API Key 保险库/审计 | ✅ 已完成 |
| M2 | 双轨信号采集 + 策略包装 | ✅ 已完成 |
| M3 | 跟单引擎 + 风控 + 模拟盘 | ✅ 已完成 |
| M4 | 订阅 + 支付 + 邀请奖励 + 提现 | ✅ 已完成 |
| M5 | 后台 12 模块 + 前台闭环 | ✅ 已完成 |
| M6 | 首页数据看板 + WebSocket 实时推送 + 监控合规 | ✅ 已完成 |
| M7 | 品牌重塑 OmniAlpha + 通知公告全链路 + 四链支付真实资金验证 + 上线全局核查（P0/P1/P2 修复） | ✅ 已完成 |
| M8 | 跟单阀门后台化（follow_enabled）+ 邀请码选填与管理员复核免订阅 + 信号采集稳定性与延迟优化 | ✅ 已完成 |
| M9 | 六家交易所实盘适配（Passphrase/双向持仓/真实精度）+ 跟单配置（仓位比例/杠杆三模式/同步仓位）+ 执行透明与帮助中心 + 长周期套餐与多账户 | ✅ 已完成 |

详见 `docs/2026-08-12-signal-saas-v1-development-plan.md` 与 `docs/2026-08-12-signal-saas-requirements-coverage-check.md`。

## 测试与验证

```bash
# 后端（依赖 dev 工具链：pip install -e "api[dev]"）
cd api && python -m pytest tests/ -v

# 币安采集连通性（真实网络，不依赖 DB/Redis）
python scripts/check_binance.py --id=5075281354358777856 --orders

# 前端类型检查
cd web-ui && npx tsc --noEmit
```

CI（GitHub Actions `.github/workflows/ci.yml`）：push/PR 到 main 自动跑 ruff（E9/F 硬错误）+ pytest + tsc + build。

端到端验收记录见 `docs/2026-08-12-signal-saas-design-gap-analysis.md`（演示 HTML 与真实实现差异核对）、`docs/2026-08-13-celery-full-link-verification.md`（Celery 全链路）。

## 文档索引（docs/）

- **部署指南**：`DEPLOYMENT.md`（服务器/本地 × Docker/非 Docker 四种形态完整步骤、环境要求、环境变量参考、验证清单、排障）
- 平台设计：`2026-08-12-signal-saas-platform-design.md`（含 G03-G27 需求编号）
- 开发计划：`2026-08-12-signal-saas-v1-development-plan.md`
- 需求覆盖核对：`2026-08-12-signal-saas-requirements-coverage-check.md`
- 差异分析与验收：`2026-08-12-signal-saas-design-gap-analysis.md`
- 支付板块收尾（四链支付 + SMTP 后台化 + 假按钮清理）：`2026-08-18-m4-payment-finalization.md`
- 上线全局核查修复（P0/P1/P2 全明细 + 冒烟记录 + 遗留待办）：`2026-08-19-production-hardening.md`
- M8 功能变更（跟单阀门 + 邀请码复核免订阅 + 采集稳定性与延迟优化）：`2026-08-24-m8-follow-valve-invite-review.md`
- M9 执行层与交易所对齐（IOC 限价、tick 对齐、模拟盘同口径、六家实盘）：`2026-11-28-execution-layer-ioc-and-exchange-parity.md`
- 浏览器采集代理与中继部署（服务器 Docker / 非 Docker 场景）：`2026-08-18-browser-proxy-deployment.md`
- 框架与 UI 成品：`2026-08-12-signal-saas-*-framework.md` / `*.html`（前台/后台全部页面高保真蓝本）
- Gate POC 验证：`2026-08-12-gate-poc-verification-report.md`
