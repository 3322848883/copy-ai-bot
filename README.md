# copy-ai-bot · 信号源聚合跟单平台（后端先行）

五大主流交易所（Gate / OKX / Bitget / Bybit / Binance）带单员信号聚合平台的后端实现。
本仓库为 **后端先行阶段**：API + Worker + 数据库 + Docker 编排全部就绪，前端 UI 后置；
所有前端要用的数据接口（tRPC）已全量实现，前端可直接复用 `@copy-ai/core` 的类型与 zod schema。

> 业务红线：不碰用户资金（API Key 绑定强校验「有交易、无提现」）、不做利润分成、V1 仅订阅费。

## 文档

- [对标研究报告](docs/对标研究报告.md)：竞品、开源项目、交易所 API、合规研究结论
- [需求完善增量建议](docs/需求完善增量建议.md)：对标结论 → 差距分析 → 可直接并入 PRD 的增量建议
- 需求文档位于 `docs/` 目录（未纳入版本控制，请自行归档）

## 架构

npm workspaces monorepo，Node 20+ / TypeScript strict。

```
apps/api                 Express + tRPC v11 + JWT(access 2h / refresh 7d, httpOnly cookie + 旋转)
  ├─ router/             auth / user / credentials / strategies / bots / payments /
  │                      subscriptions / rewards / withdrawals / admin / cms / notifications
  └─ sse.ts              GET /api/events 实时推送（Server-Sent Events）
packages/core            共享类型、枚举、错误码、zod schema、配置校验、AES-GCM、邀请码/OTP 工具、
                         画像过期字段语义（equityStale）、CMS 配置合并
packages/db              Drizzle ORM schema（24 表）+ drizzle-kit 迁移（MySQL 8, utf8mb4）
packages/chain           HD 钱包（BIP32/BIP44：TRC20/BEP20/ERC20 地址派生）+ 链上交易核实
packages/collectors      ISignalSourceAdapter 统一接口 + gate/okx/bitget/binance 实装 + bybit 骨架
packages/exchanges       五所下单适配器 ExchangeExecutor（place/close/leverage/balance/position/TPSL）
packages/notify          通知渠道（飞书/企微/Telegram/邮件）渲染与投递，零框架依赖、失败不抛错
packages/engine          信号差分、成交重放推导持仓、TTL、USDT 换算、风控链、幂等下单、支付确认、可提现余额
packages/worker          BullMQ 消费者 + 定时任务（采集/信号管线/跟单执行/支付轮询/奖励核实/画像/提现验 Hash）
tests/                   vitest 单测与集成测试（93 例）
scripts/                 smoke-api / smoke-worker / create-admin / monitor-leader 冒烟与运维脚本
```

### 数据流

```
各所公开数据 ──> collector.* 队列（每所独立；Gate 8s / OKX 5s / Bitget 5s / Binance 8s / Bybit 10s）
   ──> 两级池（PENDING 待选 / ADDED 已添加）
   ──> 差分检测（OPEN/ADD/REDUCE/CLOSE × LONG/SHORT，8 动作）
   ──> signal.pipeline（TTL 校验 + 策略匹配）
   ──> engine.execute（换算 → 风控链 → 幂等下单 → 虚拟账本 → TP/SL）
定时任务：支付轮询 60s / 奖励核实 60s / 提现验 Hash 60s / 订阅到期 1h / 采集健康 1h / 画像每日 00:00
```

币安走独立的「成交驱动」支线（见下节），其余四所走快照差分。

### 币安信号源（成交驱动）

币安跟单接口受 AWS WAF 保护，且快照接口存在两个硬伤：无成交时间、对部分标的（代币化股票等）不返回持仓。
因此采用「操作记录 → 持仓推导」而非快照差分。

| 接口 | 方法 | 用途 |
| --- | --- | --- |
| `lead-data/positions` | GET | 当前持仓快照（校准用） |
| `lead-portfolio/detail` | GET | 带单员画像（official 口径） |
| `lead-portfolio/order-history` | POST | 逐笔成交，含毫秒 `orderTime` → `sourceTime` |
| `lead-portfolio/position-history` | POST | 仓位生命周期，含 opened/closed/closingPnl/roi |

采集通道与约束：

- **双通道**：直连优先进（需 `BINANCE_PROXY`），遇 `202 + x-amzn-waf-action:challenge` 自动降级浏览器
- **页面内 fetch**：过一次 WAF 后所有 bapi 请求走 `page.evaluate(fetch)`，单请求 ~200ms（整页导航需 13~20s）
- **限流**：相邻请求间隔必须 ≥2s，否则 `code=11012005`；worker 内部已节流
- **窗口**：`order-history` 仅可取最新 50 笔（pageSize≤50、仅第 1 页）→ 靠高频轮询 + 游标增量，冷启动用快照建底
- **推导规则**：`positionSide` 判开/平（LONG+BUY 开多、LONG+SELL 平多，SHORT 反向）；超量平仓视为平掉窗口外仓位并清零，不反向开仓

本地单源盯盘（不依赖 MySQL/Redis）：

```bash
npm run monitor:leader -- --id=5075281354358777856
npm run monitor:leader -- --id=id1,id2 --name=甲,乙 --out=D:/logs/leader.jsonl
```

## 消息推送

信号产生后由 worker 扇出到「站内实时」与「用户已绑定渠道」；运营告警走独立配置。

| 通道 | 场景 | 接入方式 |
| --- | --- | --- |
| SSE | 站内实时（在线前端） | `GET /api/events`，无需配置 |
| 飞书 | 用户 / 运营 | 自定义机器人 webhook（可选签名密钥） |
| 企业微信 | 用户 / 运营 | 群机器人 webhook（markdown 消息） |
| 微信（个人） | 用户 | iLink Bot API：扫码登录 + 长轮询，需先跑微信网关 |
| Telegram | 用户 / 运营 | Bot Token + chat_id |
| 邮件 | 用户 / 运营 | 复用 `SMTP_*` 配置 |

> 个人微信走腾讯 **iLink Bot API**（与 Hermes Agent 相同的接入方式），扫码后以 `a5ace6fd482e@im.bot` 身份收私信、发消息。普通微信群消息基本收不到，私信可靠。

```
signal.pipeline 命中策略机器人
  ├─ Redis PUBLISH notify:user:{userId} ──> GET /api/events（SSE）──> 在线前端
  └─ user_notify_channels ──> 飞书 / 企微 / Telegram / 邮件
createAlert（采集不可用 / 支付超时 / 提现校验失败 …）
  └─ cms.notifyOperator 配置的运营渠道
```

关键设计：

- **幂等**：`notify_logs.dedupe_key` 唯一索引，同一信号对同一渠道只发一次
- **旁路**：推送 fire-and-forget，失败只写 `notify_logs.last_error`，不影响下单执行
- **加密**：飞书签名密钥、Telegram token 以 AES-GCM 存 `secret_enc`，接口只回显脱敏值
- **降级**：Redis 不可用时 SSE 返回 503，其余渠道不受影响

```ts
notifications.listChannels()                                   // 我的渠道（endpoint 脱敏）
notifications.upsertChannel({ channel, endpoint, secret?, label? })
notifications.removeChannel({ id })
notifications.test({ id })                                     // 发测试消息，成功记 verifiedAt
notifications.createWechatBindCode()                           // 微信自助绑定：生成 6 位码（10 分钟）
notifications.logs({ limit? })                                 // 最近发送记录与失败原因
```

前端订阅：

```ts
const es = new EventSource('/api/events', { withCredentials: true });
es.addEventListener('notify', (e) => console.log(JSON.parse(e.data)));
```

运营渠道在后台写入 `cms.notifyOperator`：

```json
{
  "feishu": { "webhook": "https://open.feishu.cn/open-apis/bot/v2/hook/xxx", "secret": "" },
  "wecom": { "webhook": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxx" },
  "telegram": { "botToken": "123:abc", "chatId": "-100123456" },
  "email": { "to": ["ops@example.com"] }
}
```

### 微信（个人）接入

```bash
# 1. 扫码登录：生成 wechat-qr.html，用手机微信扫码并确认
npm run wechat:login

# 2. 常驻网关：保持在线、接收私信、记录每个对话方的 context_token
npm run wechat:gateway

# 3. 用户自助绑定：平台生成 6 位码 → 用户发给 bot → 网关自动核销并绑定
#    notifications.createWechatBindCode() → { code, expireSeconds: 600 }
```

自助绑定流程：`createWechatBindCode` 生成 6 位码（10 分钟有效，重复生成会使旧码失效）→ 用户私信发给 bot → 网关校验后写入 `user_notify_channels` 并回「绑定成功」。一个微信只绑一个平台账号，重复绑定会替换旧记录。

协议约束（iLink 侧限制，非实现取舍）：

- 主动推送需回传对端 `context_token`，只有对方近期给 bot 发过消息才有；缺失时仍尝试无 token 发送
- 同一 token 只允许一个轮询器：网关独占，worker 只发不收
- 会话过期（`errcode=-14`）需重新扫码登录
- 单条上限 4000 字，超长按段落切分、间隔 300ms
- 凭据存 `~/.copy-ai/wechat/wechat-ilink.json`，可用 `WECHAT_ILINK_STORE_DIR` 覆盖

## 功能覆盖（对照需求章节）

| 需求章节 | 后端模块 | 说明 |
| --- | --- | --- |
| 2.1~2.9 信号源/双轨/清洗/延迟/两级池/门槛/筛选/隔离 | collectors + engine + admin.sources | 五所统一适配器；Gate/OKX/Bitget/Binance 实装，Bybit 骨架；每所独立采集队列；差分 8 动作；币安成交驱动（毫秒 sourceTime）；TTL 丢弃入库；两级池 promote 门槛（胜率≥55%、回撤≤30%、天数≥30 参数化） |
| 2.10~2.11 画像批处理与异常 | worker 定时 + trader_profiles | 每日全量画像；单源 3 天无数据 → 告警 |
| 3.1~3.4 注册/API 绑定/身份 | auth + credentials | 邮箱 OTP（5min/限 5 次）、邀请码、五所 Key 强校验 + AES-256-GCM 加密、跨所匹配 |
| 4.1~4.5 跟单/换算/隔离/风控 | bots + engine | 机器人 CRUD/pause/resume；固定额或余额×% 四步换算；虚拟账本；风控链 7 规则；幂等下单 |
| 5.1~5.7 订阅支付 | subscriptions + payments | TRIAL 5U（限 1 次）/ PRO 19.9U/30 天；HD 钱包按用户派生收款地址；TronGrid/BscScan/Etherscan 核实；超时 30min 异常池 + 管理员强制开通；到期自动停用机器人 |
| 6.1~6.6 邀请奖励 | rewards | 10% 现金、24h 核实、防刷单规则、负余额回滚 |
| 7.1~7.6 奖励账本 | rewards + ledger | 8 态状态机（非法迁移拦截）；只追加流水账，余额 = SUM |
| 8.1~8.4 提现 | withdrawals | 申请/审核/发放/验 Hash 全状态流；V1 仅 TRC-20/BEP-20 |
| 9.1~9.2 后台 | admin.* + cms | 用户/推荐/信号源/订单监控/提现/支付/告警/审计日志/仪表盘；公告/友链/群入口等运营配置由 `cms_configs` 下发，改配置无需发版 |
| 10.1~10.3 前台数据支撑 | strategies/bots/user | 策略广场/详情/跟单资格/资产汇总/机器人卡片 |
| 11.1~11.5 消息推送 | notify + worker + api | SSE/飞书/企微/Telegram/邮件/微信 iLink 六通道；命中策略后按用户扇出；`dedupe_key` 幂等；secret 加密存储；运营告警走 `cms.notifyOperator`；失败不阻塞主链路 |

## 快速开始

### 前置

- Node.js 20+、npm 10+
- Docker（MySQL 8 + Redis 7）

### 1. 安装依赖

```bash
npm install
```

### 2. 环境变量

```bash
cp .env.example .env
# 必改：JWT_SECRET / ENC_MASTER_SECRET / HD_WALLET_SEED（生产放 KMS）
# 生产必配：GATE_PROXY（Gate 网页 Akamai 防护，需住宅代理）
# 币安：BINANCE_BROWSER_PATH 指向本机 Chrome（无代理时走浏览器通道过 WAF）
```

### 3. 启动基础设施并迁移

```bash
docker compose up -d mysql redis
npm run db:migrate        # 若修改 schema：先 npm run db:generate 再 migrate
```

### 4. 启动 API 与 Worker

```bash
npm run dev:api          # http://localhost:3000，开发模式验证码打印到日志 code=xxxxxx
npm run dev:worker       # BullMQ 消费者 + 定时任务
```

### 5. 冒烟验证

```bash
npm run smoke:api        # 注册→验证码→登录→user.me→credentials→strategies→admin 权限
npm run smoke:worker     # worker 启动 + Redis 连接 + 采集告警入库
npm run monitor:leader -- --id=5075281354358777856   # 单源实时盯盘（不依赖 MySQL/Redis）
```

### 6. 后台账号

```bash
# 先注册用户，再授予后台权限
node scripts/create-admin.mjs you@example.com
```

## Docker Compose（全栈）

```bash
docker compose up -d --build     # mysql + redis + api + worker
curl http://localhost:3000/healthz
```

- 服务：`api`（node:20-alpine + tsx）、`worker`（node:20-alpine，预留 playwright 镜像切换点）、`mysql:8`、`redis:7-alpine`
- `worker` 镜像当前基于 `node:20-alpine`（Gate 采集走 HTTP+代理策略）；启用币安浏览器通道或 Gate playwright 拦截策略时，需改回 `mcr.microsoft.com/playwright:v1.49.0-jammy`（需含 Chromium）
- 网络受限环境可先 `docker pull docker.m.daocloud.io/library/node:20-alpine` 并 `docker tag` 回标准名

## 测试

```bash
npm test          # vitest：93 例
npm run typecheck # 全 workspace 类型检查
```

覆盖：AES 加解密往返、BIP32/HD 派生（BIP39 官方向量）、8 态状态机非法迁移、TTL 丢弃、
换算精度向下取整/最小开仓补足、差分 8 动作、零仓清洗、成交重放推导（开/加/减/平、超量平仓、游标去重）、
画像过期字段省略、CMS 配置合并、风控链全部规则、幂等去重、executeSignal 机器人隔离、币安字段映射、
通知渲染与转义、飞书签名、渠道请求体与错误码处理、空配置跳过。

## 环境变量说明

| 变量 | 说明 |
| --- | --- |
| `JWT_SECRET` | 访问令牌签名密钥（≥16 字符） |
| `ENC_MASTER_SECRET` | AES-256-GCM 派生主密钥（API Key 加密，≥16 字符） |
| `HD_WALLET_SEED` | HD 钱包主种子（支付收款地址派生，生产放 KMS） |
| `GATE_PROXY` | Gate 住宅代理地址（如 `http://user:pass@host:port`） |
| `BINANCE_PROXY` | 币安代理（有则可直连，无则自动走浏览器通道通过 WAF） |
| `BINANCE_COLLECT_MODE` | `auto`（默认，直连优先+浏览器兜底）/ `browser` / `direct` |
| `BINANCE_BROWSER_PATH` | Chrome 可执行文件路径（浏览器通道用；playwright-core 不自带浏览器） |
| `BINANCE_PROBE_LEADER_ID` | 采集健康探测用的 portfolioId |
| `COLLECTOR_*` | 各所采集开关（GATE/OKX/BITGET/BINANCE 默认开；BYBIT 默认关） |
| `TRONGRID_API_KEY` / `BSCSCAN_API_KEY` / `ETHERSCAN_API_KEY` | 链上交易核实 API Key |
| `SMTP_*` | 邮件服务（留空则开发模式打印验证码到日志） |
| `PLATFORM_WALLET_*` | 平台企业钱包（提现人工发放参考地址） |

## 已知限制与生产注意事项

- **网络**：交易所公开接口（OKX/Bitget）与 Gate 网页在部分网络受限；Gate 生产必须配 `GATE_PROXY` 住宅代理，否则采集 health 不可用并持续告警（代码已优雅降级）。
- **Bybit 采集**：本阶段仅提供适配器骨架（status=inactive，不阻塞发布），接入参考 `packages/collectors/src/bybit.ts` 顶部注释。
- **Binance 采集**：已实装，但受两条硬约束——`order-history` 只能取最新 50 笔、相邻请求需间隔 ≥2s。因此稳态靠 2~8s 高频轮询 + 游标增量，长时间断线后需重建基线；强平/ADL 类操作可能不进流水，靠 `positions` 快照校准兜底（快照对代币化股票等标的可能无记录，此时保留推导仓）。
- **支付核实**：使用公开浏览器 API（TronGrid/BscScan/Etherscan），不跑全节点；异常进异常池由管理员「强制确认开通」兜底。
- **消息推送**：SSE 只覆盖「页面已打开」的用户，离线提醒必须绑定飞书/企微/Telegram/邮件；三方 webhook 各有频率限制，高频信号可能被限流，失败原因记在 `notify_logs.last_error`。个人微信无官方推送 API。
- **示例密钥**：`.env` 中的 `JWT_SECRET` / `ENC_MASTER_SECRET` / `HD_WALLET_SEED` 均为示例值，**上线前必须替换**。
- **交易执行**：Gate/OKX/Bitget 下单执行器已实装并通过单测/集成测试；实盘验证需在 B3 里程碑用真实 API Key 跑通。

## 路线图（后端先行）

- B0 骨架（workspaces + schema + compose + config）✅
- B1 认证/用户/凭证 ✅
- B2 两级池 + 采集 + 信号管线 + 策略接口 ✅（代码完成，实网验证依赖 GATE_PROXY/网络）
- B2.1 币安信号源（WAF 双通道 + 页面内 fetch + 成交驱动推导）✅（实网验证通过）
- B3 跟单引擎 + 风控 + 订单监控 ✅（Gate 实跑脚本验证）
- B4 订阅/支付/奖励/账本/提现 ✅
- B5 后台全部模块 + 画像批处理 + 告警 ✅
- B6 集成/端到端测试与打磨（当前阶段）
- 前端（`apps/web`）与实盘全链路验收另起阶段
