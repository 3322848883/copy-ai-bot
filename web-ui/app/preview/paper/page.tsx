import Link from "next/link";
import CompareBar from "../CompareBar";
import "../preview.css";
import "./paper.css";

const holdings = [
  { mark: "AT", name: "阿布·趋势", symbol: "BTC/USDT", ex: "GATE", pos: "多 0.35 BTC", entry: "67,840.0", pnl: "+1,284.20", pct: "+1.89%", state: "跟单中" },
  { mark: "NF", name: "北向资金", symbol: "ETH/USDT", ex: "BINANCE", pos: "空 4.20 ETH", entry: "3,842.10", pnl: "+486.30", pct: "+0.72%", state: "跟单中" },
  { mark: "D1", name: "Delta One", symbol: "SOL/USDT", ex: "OKX", pos: "多 86.0 SOL", entry: "172.40", pnl: "-92.80", pct: "-0.31%", state: "观察中", down: true },
  { mark: "SL", name: "慢线", symbol: "HYPE/USDT", ex: "BYBIT", pos: "—", entry: "—", pnl: "—", pct: "—", state: "已暂停" },
];

const logs = [
  { t: "14:32:08.114", label: "SIGNAL", tag: "模式 B", text: "Gate · BTC_USDT · 开多 0.35" },
  { t: "14:32:08.162", label: "RISK", tag: "通过", text: "订阅有效 · 延迟 48ms · 仓位 12.4%" },
  { t: "14:32:08.190", label: "ORDER", tag: "IOC", text: "限价 68,742.0 · 12 张 · reduce_only=false" },
  { t: "14:32:08.341", label: "FILL", tag: "已成交", text: "12 张 @ 68,731.5 · 滑点 −0.015%", live: true },
];

export default function PaperPreview() {
  return (
    <main className="pl-root">
      <div className="pl-shell">
        <header className="pl-top">
          <Link className="pl-brand" href="/preview/paper">
            OMNI<i>/</i>ALPHA
            <small>STATEMENT NO. 024</small>
          </Link>
          <nav className="pl-nav" aria-label="主导航">
            <Link href="/preview/paper" data-active="true">总览</Link>
            <Link href="/preview/paper">策略</Link>
            <Link href="/preview/paper">持仓</Link>
            <Link href="/preview/paper">执行</Link>
            <Link href="/preview/paper">帮助</Link>
          </nav>
          <div className="pl-date">2026-11-28 · 21:48 CST</div>
          <details className="pl-menu">
            <summary>菜单</summary>
            <div className="pl-menu-panel">
              <Link href="/preview/paper">总览</Link>
              <Link href="/preview/paper">策略</Link>
              <Link href="/preview/paper">持仓</Link>
              <Link href="/preview/paper">执行</Link>
              <Link href="/preview/paper">帮助</Link>
            </div>
          </details>
        </header>

        <section className="pl-hero">
          <div>
            <p className="pl-eyebrow">NET EQUITY / USDT</p>
            <h1 className="pl-equity">128,420.55<small>USDT</small></h1>
            <p className="pl-delta">+1,284.20 <span>+1.01% 今日</span></p>
            <p className="pl-lede">
              一份可核对的跟单对账单。每一笔持仓都对应一条信号、一次风控和一笔真实成交。
              <b>资金留在你的账户</b>，平台只收订阅，不抽成、不碰资金。
            </p>
          </div>
          <aside className="pl-summary">
            <div className="pl-summary-head">
              <span>TODAY&apos;S EXECUTION</span>
              <b>ALL CLEAR</b>
            </div>
            <div className="pl-summary-rows">
              <div className="pl-summary-row"><span>运行机器人</span><b>06 / 08</b></div>
              <div className="pl-summary-row"><span>本月执行</span><b>1,284 笔</b></div>
              <div className="pl-summary-row"><span>成交率 / 拒单</span><b>99.2% / 0.8%</b></div>
              <div className="pl-summary-row"><span>平均滑点</span><b>0.012%</b></div>
            </div>
            <Link className="pl-cta" href="/preview/paper">
              查看完整执行记录
              <span>→</span>
            </Link>
          </aside>
        </section>

        <section className="pl-strip" aria-label="本月指标">
          <div><small>MONTHLY TRADES</small><b>1,284<em>笔</em></b></div>
          <div><small>FILL RATE</small><b>99.2<em>%</em></b></div>
          <div><small>AVG SLIPPAGE</small><b>0.012<em>%</em></b></div>
          <div><small>REJECTED</small><b>0.8<em>%</em></b></div>
        </section>

        <section className="pl-body">
          <div className="pl-chart">
            <div className="pl-block-head">
              <h2><span>01</span>组合净值</h2>
              <div className="pl-ranges"><span>1D</span><span>1W</span><b>1M</b><span>1Y</span></div>
            </div>
            <svg viewBox="0 0 760 250" role="img" aria-label="30 天组合净值上涨 21.8%">
              {[34, 88, 142, 196].map((y) => (
                <line key={y} x1="0" y1={y} x2="760" y2={y} stroke="rgba(23,20,14,0.1)" strokeWidth="1" />
              ))}
              <path
                d="M0,204 C40,198 64,190 96,192 C132,194 150,174 188,168 C226,162 246,176 280,166 C318,154 338,130 376,134 C414,138 432,118 470,108 C508,98 528,114 566,100 C604,86 626,70 664,66 C702,62 730,52 760,42 L760,250 L0,250 Z"
                fill="rgba(13,90,60,0.09)"
              />
              <path
                d="M0,204 C40,198 64,190 96,192 C132,194 150,174 188,168 C226,162 246,176 280,166 C318,154 338,130 376,134 C414,138 432,118 470,108 C508,98 528,114 566,100 C604,86 626,70 664,66 C702,62 730,52 760,42"
                fill="none" stroke="#17140e" strokeWidth="1.6" strokeLinecap="round" vectorEffect="non-scaling-stroke"
              />
              <path
                d="M0,216 C50,214 80,206 120,208 C160,210 190,198 230,200 C270,202 300,190 340,186 C380,182 420,176 460,174 C500,172 540,164 580,158 C620,152 660,148 700,140 C730,134 748,132 760,128"
                fill="none" stroke="rgba(23,20,14,0.35)" strokeWidth="1" strokeDasharray="3 4" vectorEffect="non-scaling-stroke"
              />
              <circle cx="760" cy="42" r="3" fill="#0d5a3c" />
              <text x="646" y="34" fill="#0d5a3c" fontSize="11" fontFamily="monospace">+21.8%</text>
            </svg>
            <div className="pl-axis"><span>10-29</span><span>11-05</span><span>11-12</span><span>11-19</span><span>11-26</span></div>
            <div className="pl-legend"><span><i />我的组合</span><span><i className="dash" />BTC 基准</span></div>
          </div>

          <aside className="pl-log">
            <div className="pl-block-head">
              <h2><span>02</span>执行日志</h2>
              <small>LATEST FILL</small>
            </div>
            <ol className="pl-log-list">
              {logs.map((l) => (
                <li key={l.t} data-live={l.live}>
                  <time>{l.t}</time>
                  <div className="pl-log-main">
                    <div className="pl-log-top"><strong>{l.label}</strong><span>{l.tag}</span></div>
                    <p>{l.text}</p>
                  </div>
                </li>
              ))}
            </ol>
          </aside>
        </section>

        <section className="pl-holdings">
          <div className="pl-block-head">
            <h2><span>03</span>当前持仓</h2>
            <small>4 / 6 STRATEGIES · REAL-TIME</small>
          </div>
          <table className="pl-table">
            <thead>
              <tr>
                <th>带单员 / 币种</th>
                <th>交易所</th>
                <th>我的仓位</th>
                <th className="num">开仓均价</th>
                <th className="num">未实现盈亏</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {holdings.map((h) => (
                <tr key={h.name}>
                  <td>
                    <div className="pl-leader">
                      <span className="pl-mark">{h.mark}</span>
                      <span><strong>{h.name}</strong><small>{h.symbol}</small></span>
                    </div>
                  </td>
                  <td className="pl-ex">{h.ex}</td>
                  <td>{h.pos}</td>
                  <td className="num">{h.entry}</td>
                  <td className="num">
                    <span className={h.down ? "pl-down" : h.pnl === "—" ? "" : "pl-up"}>{h.pnl}</span>
                    {h.pct !== "—" && <span className={h.down ? "pl-down" : "pl-up"} style={{ marginLeft: 7, fontSize: 9 }}>{h.pct}</span>}
                  </td>
                  <td><span className={`pl-status ${h.state === "跟单中" ? "live" : ""}`}>{h.state}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <footer className="pl-foot">
          <span><b>OMNI/ALPHA</b> · SIX EXCHANGES · ZERO REBATE</span>
          <span>DESIGN SAMPLE B · PAPER LEDGER</span>
          <span>PAGE 01 / 01</span>
        </footer>
      </div>
      <CompareBar current="B" />
    </main>
  );
}
