import Link from "next/link";
import CompareBar from "../CompareBar";
import "../preview.css";
import "./e.css";

const rows = [
  { mark: "AT", name: "阿布·趋势", meta: "GATE · BTC/USDT", side: "LONG", cls: "long", pos: "多 0.35 BTC", pnl: "+1,284.20", pct: "+1.89%", state: "跟单中", live: true },
  { mark: "NF", name: "北向资金", meta: "BINANCE · ETH/USDT", side: "SHORT", cls: "short", pos: "空 4.20 ETH", pnl: "+486.30", pct: "+0.72%", state: "跟单中", live: true },
  { mark: "D1", name: "Delta One", meta: "OKX · SOL/USDT", side: "LONG", cls: "long", pos: "多 86.0 SOL", pnl: "-92.80", pct: "-0.31%", state: "观察中", down: true },
  { mark: "SL", name: "慢线", meta: "BYBIT · HYPE/USDT", side: "—", cls: "", pos: "—", pnl: "—", pct: "—", state: "已暂停" },
];

const ticker = [
  ["BTC", "+2.14%", "up"], ["ETH", "+1.02%", "up"], ["SOL", "−0.44%", "down"], ["HYPE", "+3.81%", "up"],
  ["DOGE", "−0.19%", "down"], ["XRP", "+0.62%", "up"], ["BNB", "+0.38%", "up"], ["ARB", "−0.71%", "down"],
];

export default function CobaltPreview() {
  return (
    <main className="pe-root">
      <div className="pe-shell">
        <header className="pe-top">
          <Link className="pe-brand" href="/preview/e">OMNI<i>/</i>ALPHA</Link>
          <nav className="pe-nav" aria-label="主导航">
            <Link href="/preview/e" data-active="true">总览</Link>
            <Link href="/preview/e">策略广场</Link>
            <Link href="/preview/e">我的跟单</Link>
            <Link href="/preview/e">执行记录</Link>
            <Link href="/preview/e">帮助</Link>
          </nav>
          <div className="pe-top-right">
            <span className="pe-top-note">订阅 27 天 · 连接正常 12MS</span>
            <Link className="pe-top-cta" href="/preview/e">进入控制台</Link>
          </div>
          <details className="pe-menu">
            <summary>菜单</summary>
            <div className="pe-menu-panel">
              <Link href="/preview/e">总览</Link>
              <Link href="/preview/e">策略广场</Link>
              <Link href="/preview/e">我的跟单</Link>
              <Link href="/preview/e">执行记录</Link>
              <Link href="/preview/e">帮助</Link>
            </div>
          </details>
        </header>
      </div>

      <div className="pe-marquee" aria-hidden="true">
        <div className="pe-marquee-track">
          {[...ticker, ...ticker].map(([sym, chg, dir], i) => (
            <span key={`${sym}-${i}`}><b>{sym}</b> <span className={dir}>{chg}</span> <span>{"///"}</span></span>
          ))}
        </div>
      </div>

      <div className="pe-shell">
        <section className="pe-hero">
          <div>
            <p className="pe-kicker">EXECUTION-FIRST COPY TRADING / 2026</p>
            <h1 className="pe-display">
              执行，<br />
              才是 <span className="mark">Alpha</span>
            </h1>
            <p className="pe-lede">
              信号人人都有，成交质量才是差距。六家交易所统一按 IOC 限价与 0.5% 保护价执行，
              每一笔滑点、延迟与拒单都能回查。<b>资金始终在你自己账户</b>。
            </p>
            <div className="pe-actions">
              <Link className="pe-btn primary" href="/preview/e">浏览策略广场</Link>
              <Link className="pe-link" href="/preview/e">查看我的跟单 →</Link>
            </div>
          </div>

          <aside className="pe-panel">
            <div className="pe-panel-head">
              <span>NET EQUITY / USDT</span>
              <b>LIVE</b>
            </div>
            <p className="pe-panel-label">TOTAL CAPITAL</p>
            <p className="pe-panel-value">128,420.55<small>USDT</small></p>
            <p className="pe-panel-delta">+1,284.20 · +1.01% TODAY</p>
            <div className="pe-panel-grid">
              <div><small>BOTS</small><b>06 / 08</b></div>
              <div><small>FILL RATE</small><b>99.2%</b></div>
            </div>
          </aside>
        </section>

        <section className="pe-main">
          <div className="pe-card">
            <div className="pe-card-head">
              <span><b>01</b> / EQUITY CURVE · 30D</span>
              <span>+21.8%</span>
            </div>
            <div className="pe-chart-body">
              <svg viewBox="0 0 760 240" role="img" aria-label="30 天组合净值上涨 21.8%">
                {[30, 82, 134, 186].map((y) => (
                  <line key={y} x1="0" y1={y} x2="760" y2={y} stroke="rgba(13,13,11,0.14)" strokeWidth="1" strokeDasharray="2 4" />
                ))}
                <path
                  d="M0,196 C40,190 64,182 96,184 C132,186 150,166 188,160 C226,154 246,168 280,158 C318,146 338,122 376,126 C414,130 432,110 470,100 C508,90 528,106 566,92 C604,78 626,62 664,58 C702,54 730,44 760,34 L760,240 L0,240 Z"
                  fill="rgba(27,52,255,0.1)"
                />
                <path
                  d="M0,196 C40,190 64,182 96,184 C132,186 150,166 188,160 C226,154 246,168 280,158 C318,146 338,122 376,126 C414,130 432,110 470,100 C508,90 528,106 566,92 C604,78 626,62 664,58 C702,54 730,44 760,34"
                  fill="none" stroke="#1b34ff" strokeWidth="2" strokeLinecap="round" vectorEffect="non-scaling-stroke"
                />
                <path
                  d="M0,208 C54,206 84,198 126,200 C168,202 198,190 240,192 C282,194 312,182 354,178 C396,174 436,168 478,166 C520,164 560,156 602,150 C644,144 684,140 724,132 C744,128 752,127 760,124"
                  fill="none" stroke="rgba(13,13,11,0.4)" strokeWidth="1" strokeDasharray="3 4" vectorEffect="non-scaling-stroke"
                />
                <rect x="748" y="28" width="9" height="9" fill="#1b34ff" />
              </svg>
              <div className="pe-axis"><span>10-29</span><span>11-05</span><span>11-12</span><span>11-19</span><span>11-26</span></div>
              <div className="pe-legend"><span><i />我的组合</span><span><i className="dash" />BTC 基准</span></div>
            </div>
          </div>

          <div>
            <div className="pe-quality">
              <div className="pe-q hot"><small>LATENCY P50</small><b>86<em>MS</em></b></div>
              <div className="pe-q"><small>AVG SLIPPAGE</small><b>0.012<em>%</em></b></div>
              <div className="pe-q"><small>TRADES / MONTH</small><b>1,284<em>笔</em></b></div>
              <div className="pe-q"><small>REJECTED</small><b>0.8<em>%</em></b></div>
            </div>
            <p className="pe-quality-note">
              限价 IOC · 买 +0.5% / 卖 −0.5% · 逐币种 tick 对齐<br />
              每一笔都能回查到信号、保护价与真实成交。
            </p>
            <div className="pe-fills">
              <div className="pe-fills-head"><span>RECENT FILLS</span><b>LAST 3</b></div>
              <div className="pe-fill-row"><span>BTC/USDT</span><b>68,731.5</b><em>−0.015%</em></div>
              <div className="pe-fill-row"><span>ETH/USDT</span><b>3,814.6</b><em>+0.008%</em></div>
              <div className="pe-fill-row"><span>SOL/USDT</span><b>171.86</b><em>+0.004%</em></div>
            </div>
            <div className="pe-fills">
              <div className="pe-fills-head"><span>ORDER POLICY</span><b>IOC</b></div>
              <div className="pe-fill-row"><span>TYPE</span><b>LIMIT · IOC</b><em>6 VENUES</em></div>
              <div className="pe-fill-row"><span>BUY CAP</span><b>+0.50%</b><em>PROTECT</em></div>
              <div className="pe-fill-row"><span>SELL FLOOR</span><b>−0.50%</b><em>PROTECT</em></div>
            </div>
          </div>
        </section>

        <section className="pe-exec">
          <div className="pe-exec-inner">
            <div className="pe-exec-title">LAST EXECUTION / BTC_USDT</div>
            <div className="pe-exec-step"><small>13:48:22 · SIGNAL</small><b>开多 0.35</b></div>
            <div className="pe-exec-step"><small>13:48:22 · RISK</small><b>通过 · 48ms</b></div>
            <div className="pe-exec-step"><small>13:48:22 · ORDER</small><b>IOC 68,742.0</b></div>
            <div className="pe-exec-step"><small>13:48:22 · FILL</small><b className="up">68,731.5 · −0.015%</b></div>
          </div>
        </section>

        <section className="pe-positions">
          <div className="pe-pos-head">
            <h2>OPEN POSITIONS</h2>
            <small>4 ACTIVE / 6 STRATEGIES · REAL-TIME</small>
          </div>
          <table className="pe-table">
            <thead>
              <tr>
                <th>带单员 / 币种</th>
                <th>方向</th>
                <th>我的仓位</th>
                <th className="num">未实现盈亏</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.name}>
                  <td>
                    <div className="pe-leader">
                      <span className="pe-leader-mark">{r.mark}</span>
                      <span><strong>{r.name}</strong><small>{r.meta}</small></span>
                    </div>
                  </td>
                  <td><span className={`pe-side ${r.cls}`}>{r.side}</span></td>
                  <td>{r.pos}</td>
                  <td className="num">
                    <span className={r.down ? "pe-down" : r.pnl === "—" ? "" : "pe-up"}>{r.pnl}</span>
                    {r.pct !== "—" && <span className={r.down ? "pe-down" : "pe-up"} style={{ marginLeft: 6, fontSize: 9 }}>{r.pct}</span>}
                  </td>
                  <td><span className={`pe-tag ${r.live ? "live" : ""}`}>{r.state}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <footer className="pe-foot">
          <span><b>OMNI/ALPHA</b> · SIX EXCHANGES · ZERO REBATE</span>
          <span>DESIGN SAMPLE E · COBALT GRID</span>
          <span>© 2026</span>
        </footer>
      </div>

      <CompareBar current="E" />
    </main>
  );
}
