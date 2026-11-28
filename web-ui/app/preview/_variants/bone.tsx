import Link from "next/link";
import "../preview.css";

const leaders = [
  {
    mark: "AT",
    name: "阿布·趋势",
    symbol: "BTC/USDT",
    exchange: "GATE",
    roi: "+38.4%",
    hot: true,
    pos: "多 0.35 BTC",
    entry: "67,840.0",
    pnl: "+1,284.20",
    pct: "+1.89%",
    state: "跟单中",
  },
  {
    mark: "NF",
    name: "北向资金",
    symbol: "ETH/USDT",
    exchange: "BINANCE",
    roi: "+21.7%",
    pos: "空 4.20 ETH",
    entry: "3,842.10",
    pnl: "+486.30",
    pct: "+0.72%",
    state: "跟单中",
  },
  {
    mark: "D1",
    name: "Delta One",
    symbol: "SOL/USDT",
    exchange: "OKX",
    roi: "+17.2%",
    pos: "多 86.0 SOL",
    entry: "172.40",
    pnl: "-92.80",
    pct: "-0.31%",
    state: "观察中",
    down: true,
  },
  {
    mark: "SL",
    name: "慢线",
    symbol: "HYPE/USDT",
    exchange: "BYBIT",
    roi: "+12.9%",
    pos: "—",
    entry: "—",
    pnl: "—",
    pct: "—",
    state: "已暂停",
    hold: true,
  },
];

const flow = [
  { t: "14:32:08.114", label: "信号", tag: "模式 B", text: "Gate · BTC_USDT · 开多 0.35", done: true },
  { t: "14:32:08.162", label: "风控", tag: "通过", text: "订阅有效 · 延迟 48ms · 仓位 12.4%", done: true },
  { t: "14:32:08.190", label: "下单", tag: "IOC", text: "限价 68,742.0 · 12 张 · reduce_only=false", done: true },
  { t: "14:32:08.341", label: "成交", tag: "已成交", text: "12 张 @ 68,731.5 · 滑点 −0.015%", live: true, done: true },
];

export default function BoneDashboard() {
  return (
    <div className="pv-root">
      <div className="pv-shell">
        <nav className="pv-nav" aria-label="主导航">
          <Link className="pv-brand" href="/preview">
            <b>OMNI</b><i>/</i><b>ALPHA</b>
            <small>EXECUTION FIRST</small>
          </Link>
          <div className="pv-nav-links">
            <Link href="/preview" data-active="true">总览</Link>
            <Link href="/preview/strategies">策略广场</Link>
            <Link href="/preview">我的跟单</Link>
            <Link href="/preview">执行记录</Link>
            <Link href="/preview">帮助</Link>
          </div>
          <div className="pv-nav-right">
            <span className="pv-status">连接正常 · 12ms</span>
            <span className="pv-sub">订阅 27 天</span>
            <span className="pv-account">
              <span className="pv-avatar">Y</span>
              <span className="pv-account-name">Yuan</span>
            </span>
            <details className="pv-menu">
              <summary>菜单</summary>
              <div className="pv-menu-panel">
                <Link href="/preview">总览</Link>
                <Link href="/preview/strategies">策略广场</Link>
                <Link href="/preview">我的跟单</Link>
                <Link href="/preview">执行记录</Link>
                <Link href="/preview">帮助</Link>
              </div>
            </details>
          </div>
        </nav>

        <section className="pv-hero">
          <div>
            <p className="pv-kicker">Design Sample 01 / Control Room</p>
            <h1 className="pv-display">
              <span>跟单不是复制，</span>
              <span>是<em>执行</em>。</span>
            </h1>
            <p className="pv-lede">
              信号只是开始。真正决定收益的是<b>滑点、延迟与成交质量</b>。
              OmniAlpha 把每一笔跟单拆成可核对的执行链，六家交易所统一口径，
              你的资金始终留在自己的账户。
            </p>
            <div className="pv-hero-actions">
              <Link className="pv-btn pv-btn-primary" href="/preview/strategies">浏览策略广场</Link>
              <Link className="pv-btn" href="/bots">查看我的跟单</Link>
              <span className="pv-hero-note">零抽成 · 只收订阅</span>
            </div>
          </div>

          <aside className="pv-ticket" aria-label="实时执行示例">
            <div className="pv-ticket-head">
              <span>Live Execution</span>
              <span>Filled</span>
            </div>
            <div className="pv-ticket-symbol">
              <strong>BTC/USDT</strong>
              <small>GATE · 永续</small>
            </div>
            <div className="pv-ticket-rows">
              <div className="pv-ticket-row"><span>信号价</span><b>68,740.0</b></div>
              <div className="pv-ticket-row"><span>IOC 限价</span><b>68,742.0</b></div>
              <div className="pv-ticket-row"><span>成交均价</span><b className="up">68,731.5</b></div>
              <div className="pv-ticket-row"><span>滑点</span><b className="up">−0.015%</b></div>
              <div className="pv-ticket-row"><span>延迟</span><b>227ms</b></div>
            </div>
            <div className="pv-ticket-foot">
              <span>第二轮撮合 · 12/12 张</span>
              <b>reduce_only=false</b>
            </div>
          </aside>
        </section>

        <section className="pv-stats" aria-label="账户概览">
          <div className="pv-stat">
            <div className="pv-stat-label">组合净值</div>
            <div className="pv-stat-value">128,420.55<small>USDT</small></div>
            <div className="pv-stat-delta">+1,284.20 · +1.01% 今日</div>
          </div>
          <div className="pv-stat">
            <div className="pv-stat-label">运行机器人</div>
            <div className="pv-stat-value">06<small>/ 08</small></div>
            <div className="pv-stat-delta">2 个已暂停</div>
          </div>
          <div className="pv-stat">
            <div className="pv-stat-label">本月执行</div>
            <div className="pv-stat-value">1,284<small>笔</small></div>
            <div className="pv-stat-delta">成交率 99.2%</div>
          </div>
          <div className="pv-stat">
            <div className="pv-stat-label">平均滑点</div>
            <div className="pv-stat-value">0.012<small>%</small></div>
            <div className="pv-stat-delta">优于保护上限 0.5%</div>
          </div>
        </section>

        <section className="pv-main">
          <div className="pv-chart-wrap">
            <div className="pv-section-head">
              <h2 className="pv-section-title">
                组合净值
                <small>30 天 · 含未实现盈亏</small>
              </h2>
              <div className="pv-ranges" role="group" aria-label="时间范围">
                <button className="pv-range" type="button">1D</button>
                <button className="pv-range" type="button">1W</button>
                <button className="pv-range" type="button" data-on="true">1M</button>
                <button className="pv-range" type="button">1Y</button>
              </div>
            </div>
            <div className="pv-chart">
              <svg viewBox="0 0 780 280" role="img" aria-labelledby="pv-chart-title">
                <title id="pv-chart-title">30 天组合净值曲线，上涨 21.8%</title>
                <defs>
                  <linearGradient id="pvArea" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#ff4d1c" stopOpacity="0.22" />
                    <stop offset="100%" stopColor="#ff4d1c" stopOpacity="0" />
                  </linearGradient>
                </defs>
                {[40, 100, 160, 220].map((y) => (
                  <line key={y} x1="0" y1={y} x2="780" y2={y} stroke="rgba(242,237,227,0.07)" strokeWidth="1" />
                ))}
                <path
                  d="M0,228 C40,222 64,214 96,216 C132,218 150,196 188,190 C226,184 246,198 280,188 C318,176 338,150 376,154 C414,158 432,136 470,126 C508,116 528,132 566,118 C604,104 626,86 664,82 C702,78 730,66 780,52 L780,280 L0,280 Z"
                  fill="url(#pvArea)"
                />
                <path
                  d="M0,228 C40,222 64,214 96,216 C132,218 150,196 188,190 C226,184 246,198 280,188 C318,176 338,150 376,154 C414,158 432,136 470,126 C508,116 528,132 566,118 C604,104 626,86 664,82 C702,78 730,66 780,52"
                  className="pv-line-main"
                  fill="none"
                  stroke="#ff4d1c"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
                <path
                  d="M0,240 C50,238 80,230 120,232 C160,234 190,220 230,222 C270,224 300,210 340,206 C380,202 420,196 460,194 C500,192 540,184 580,178 C620,172 660,168 700,160 C730,154 756,150 780,146"
                  fill="none"
                  stroke="rgba(242,237,227,0.28)"
                  strokeWidth="1"
                  strokeDasharray="4 5"
                  vectorEffect="non-scaling-stroke"
                />
                <circle cx="780" cy="52" r="3.5" fill="#ff4d1c" />
                <circle cx="780" cy="52" r="8" fill="none" stroke="rgba(255,77,28,0.28)" />
                <text x="608" y="44" fill="#f2ede3" fontSize="13" fontFamily="monospace">+21.8%</text>
              </svg>
              <div className="pv-chart-axis">
                <span>10-29</span><span>11-05</span><span>11-12</span><span>11-19</span><span>11-26</span>
              </div>
            </div>
            <div className="pv-chart-legend" style={{ marginTop: 18 }}>
              <span><i />我的组合</span>
              <span><i className="bench" />BTC 基准</span>
            </div>
          </div>

          <div className="pv-side">
            <div className="pv-section-head">
              <h2 className="pv-section-title">
                执行链
                <small>Signal → Risk → Order → Fill</small>
              </h2>
            </div>
            <ol className="pv-flow">
              {flow.map((f) => (
                <li key={f.t} data-done={f.done} data-live={f.live}>
                  <time>{f.t}</time>
                  <div className="pv-flow-body">
                    <div className="pv-flow-top">
                      <strong>{f.label}</strong>
                      <span>{f.tag}</span>
                    </div>
                    <p>{f.text}</p>
                  </div>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className="pv-table-section">
          <div className="pv-section-head">
            <h2 className="pv-section-title">
              正在跟单
              <small>4 / 6 个策略 · 实时持仓</small>
            </h2>
            <Link className="pv-row-link" href="/bots">全部机器人 →</Link>
          </div>
          <table className="pv-table">
            <thead>
              <tr>
                <th>带单员 / 币种</th>
                <th>交易所</th>
                <th className="num">30D ROI</th>
                <th>我的仓位</th>
                <th className="num">开仓均价</th>
                <th className="num">未实现盈亏</th>
                <th>状态</th>
                <th aria-label="操作" />
              </tr>
            </thead>
            <tbody>
              {leaders.map((l) => (
                <tr key={l.name}>
                  <td>
                    <div className="pv-leader">
                      <span className="pv-leader-mark">{l.mark}</span>
                      <span>
                        <strong>{l.name}</strong>
                        <small>{l.symbol}</small>
                      </span>
                    </div>
                  </td>
                  <td><span className="pv-tag">{l.exchange}</span></td>
                  <td className="num"><span className={l.hot ? "pv-tag hot" : "pv-tag"}>{l.roi}</span></td>
                  <td className="pv-pos"><b>{l.pos}</b></td>
                  <td className="num">{l.entry}</td>
                  <td className="num">
                    <span className={l.down ? "pv-down" : l.hold ? "" : "pv-up"}>{l.pnl}</span>
                    {l.pct !== "—" && (
                      <span className={`pv-pct ${l.down ? "pv-down" : "pv-up"}`} style={{ marginLeft: 8, fontSize: 10 }}>{l.pct}</span>
                    )}
                  </td>
                  <td>
                    <span className={`pv-state ${l.state === "跟单中" ? "live" : l.hold ? "hold" : ""}`}>{l.state}</span>
                  </td>
                  <td className="num"><Link className="pv-row-link" href="/bots">管理</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className="pv-quality" aria-label="执行质量">
          <div className="pv-quality-lead">
            <h3>执行质量</h3>
            <p>每一笔订单都可回查到信号、保护价与真实成交，不靠“已成交”三个字。</p>
          </div>
          <div className="pv-q"><small>延迟 P50</small><b>86<em>ms</em></b></div>
          <div className="pv-q"><small>成交率</small><b>99.2<em>%</em></b></div>
          <div className="pv-q"><small>保护价拒单</small><b>0.8<em>%</em></b></div>
          <div className="pv-q"><small>平均滑点</small><b>0.012<em>%</em></b></div>
        </section>

        <footer className="pv-foot">
          <span><b>OMNI/ALPHA</b> · 六家交易所 · 零抽成</span>
          <span className="pv-sample">DESIGN SAMPLE 01 · PREVIEW ONLY</span>
          <span>© 2026 OmniAlpha</span>
        </footer>
      </div>
    </div>
  );
}
