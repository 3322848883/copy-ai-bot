import Link from "next/link";
import CompareBar from "../CompareBar";
import "../preview.css";
import "./d.css";

const positions = [
  { i: "01", name: "阿布·趋势", sym: "BTC/USDT", side: "LONG", sideClass: "long", entry: "67,840.0", mark: "68,731.5", pnl: "+1,284.20", pct: "+1.31%", state: "跟单中", live: true },
  { i: "02", name: "北向资金", sym: "ETH/USDT", side: "SHORT", sideClass: "short", entry: "3,842.10", mark: "3,814.60", pnl: "+486.30", pct: "+0.72%", state: "跟单中", live: true },
  { i: "03", name: "Delta One", sym: "SOL/USDT", side: "LONG", sideClass: "long", entry: "172.40", mark: "171.86", pnl: "-92.80", pct: "-0.31%", state: "观察中", down: true },
  { i: "04", name: "慢线", sym: "HYPE/USDT", side: "—", sideClass: "", entry: "—", mark: "—", pnl: "—", pct: "—", state: "已暂停" },
];

const tape = [
  { t: "13:48:22", sym: "BTC/USDT", act: "开多 0.35", cls: "long", res: "FILLED · −0.015%", rs: "filled" },
  { t: "13:46:10", sym: "ETH/USDT", act: "平空 2.10", cls: "short", res: "FILLED · +0.008%", rs: "filled" },
  { t: "13:41:55", sym: "SOL/USDT", act: "加仓 12.0", cls: "long", res: "FILLED · +0.004%", rs: "filled" },
  { t: "13:38:02", sym: "HYPE/USDT", act: "开空 40.0", cls: "short", res: "REJECTED · SLIPPAGE", rs: "rejected" },
];

export default function HybridPreview() {
  return (
    <main className="pd-root">
      <aside className="pd-rail">
        <Link className="pd-mark" href="/preview/d" aria-label="OmniAlpha">OA</Link>
        <nav className="pd-rail-nav" aria-label="主导航">
          <Link href="/preview/d" data-on="true">01</Link>
          <Link href="/preview/d">02</Link>
          <Link href="/preview/d">03</Link>
          <Link href="/preview/d">04</Link>
          <Link href="/preview/d">05</Link>
        </nav>
        <div className="pd-rail-foot"><b>LIVE</b> · WARM EXECUTION</div>
      </aside>

      <div className="pd-main">
        <div className="pd-shell">
          <header className="pd-top">
            <span>OMNI/ALPHA <b>CONTROL ROOM</b></span>
            <span>/ OVERVIEW</span>
            <div className="pd-top-right">
              <span>UTC 13:48:22</span>
              <span className="pd-live">ALL SYSTEMS NOMINAL</span>
              <span>LATENCY 86MS</span>
            </div>
          </header>

          <section className="pd-hero">
            <div>
              <p className="pd-kicker">CAPITAL UNDER EXECUTION / 2026-11-28</p>
              <h1 className="pd-headline">执行中的资本，<br /><em>逐笔可见</em>。</h1>
              <p className="pd-equity">128,420.55<small>USDT</small></p>
              <div className="pd-hero-meta">
                <b>+1,284.20 · +1.01% TODAY</b>
                <span>6 EXCHANGES</span>
                <span>8 BOTS</span>
                <span>99.2% FILL RATE</span>
              </div>
            </div>
            <div className="pd-cells">
              <div className="pd-cell"><small>LATENCY P50</small><b>86<em>MS</em></b></div>
              <div className="pd-cell"><small>AVG SLIPPAGE</small><b>0.012<em>%</em></b></div>
              <div className="pd-cell"><small>PROTECTION REJECT</small><b>0.8<em>%</em></b></div>
              <div className="pd-cell"><small>TRADES / MONTH</small><b>1,284<em>笔</em></b></div>
            </div>
          </section>

          <section className="pd-grid">
            <div className="pd-chart">
              <div className="pd-head">
                <h2><b>01</b> / EQUITY CURVE · 30D</h2>
                <small>MARK-TO-MARKET · INCLUDES OPEN PNL</small>
              </div>
              <svg viewBox="0 0 800 250" role="img" aria-label="30 天净值曲线上涨 21.8%">
                {[30, 85, 140, 195].map((y) => (
                  <line key={y} x1="0" y1={y} x2="800" y2={y} stroke="rgba(242,237,227,0.08)" strokeWidth="1" />
                ))}
                <path
                  d="M0,206 C44,200 66,192 100,194 C138,196 156,176 196,170 C236,164 256,178 292,168 C332,156 352,132 392,136 C432,140 452,120 492,110 C532,100 552,116 592,102 C632,88 654,72 694,68 C734,64 762,54 800,44 L800,250 L0,250 Z"
                  fill="rgba(255,77,28,0.1)"
                />
                <path
                  d="M0,206 C44,200 66,192 100,194 C138,196 156,176 196,170 C236,164 256,178 292,168 C332,156 352,132 392,136 C432,140 452,120 492,110 C532,100 552,116 592,102 C632,88 654,72 694,68 C734,64 762,54 800,44"
                  fill="none" stroke="#ff4d1c" strokeWidth="1.6" strokeLinecap="round" vectorEffect="non-scaling-stroke"
                />
                <path
                  d="M0,218 C54,216 84,208 126,210 C168,212 198,200 240,202 C282,204 312,192 354,188 C396,184 436,178 478,176 C520,174 560,166 602,160 C644,154 684,150 724,142 C752,136 776,134 800,130"
                  fill="none" stroke="rgba(242,237,227,0.26)" strokeWidth="1" strokeDasharray="3 4" vectorEffect="non-scaling-stroke"
                />
                <circle cx="800" cy="44" r="3" fill="#ff4d1c" />
                <text x="672" y="34" fill="#ff4d1c" fontSize="11" fontFamily="monospace">+21.8%</text>
              </svg>
              <div className="pd-axis"><span>10-29</span><span>11-05</span><span>11-12</span><span>11-19</span><span>11-26</span></div>
              <div className="pd-legend"><span><i />PORTFOLIO</span><span><i className="dash" />BTC BENCHMARK</span></div>
            </div>

            <aside className="pd-tape">
              <div className="pd-head">
                <h2><b>02</b> / SIGNAL TAPE</h2>
                <small>LAST 4 EVENTS</small>
              </div>
              {tape.map((x) => (
                <div className="pd-tape-row" key={x.t}>
                  <time>{x.t}</time>
                  <span><span className="sym">{x.sym}</span> <span className={`act ${x.cls}`}>{x.act}</span></span>
                  <span className={`res ${x.rs}`}>{x.res}</span>
                </div>
              ))}
              <div className="pd-side-quality">
                <div className="pd-side-quality-head">EXECUTION QUALITY</div>
                <div className="pd-side-quality-grid">
                  <div><small>LATENCY</small><b>86<em>MS</em></b></div>
                  <div><small>FILL RATE</small><b>99.2<em>%</em></b></div>
                  <div><small>SLIPPAGE</small><b>0.012<em>%</em></b></div>
                  <div><small>REJECTED</small><b>0.8<em>%</em></b></div>
                </div>
                <p>IOC 限价 · 买 +0.5% / 卖 −0.5%<br />逐币种 tick 对齐 · 越界不追价</p>
              </div>
            </aside>
          </section>

          <section className="pd-positions">
            <div className="pd-head">
              <h2><b>03</b> / OPEN POSITIONS</h2>
              <small>4 ACTIVE · 2 PAUSED</small>
            </div>
            <div className="pd-pos-head">
              <span>#</span><span>SYMBOL / LEADER</span><span>SIDE</span><span>ENTRY</span><span>MARK</span><span>UNREALIZED</span><span>STATE</span>
            </div>
            {positions.map((p) => (
              <div className="pd-pos-row" key={p.i}>
                <span className="pd-pos-index">{p.i}</span>
                <div className="pd-pos-name"><b>{p.sym}</b><small>{p.name}</small></div>
                <span className={`pd-side ${p.sideClass}`}>{p.side}</span>
                <span className="pd-num">{p.entry}</span>
                <span className="pd-num">{p.mark}</span>
                <span className={`pd-num ${p.down ? "down" : p.pnl === "—" ? "" : "up"}`}>
                  {p.pnl}{p.pct !== "—" && <span style={{ display: "block", fontSize: 8, opacity: 0.75 }}>{p.pct}</span>}
                </span>
                <span className={`pd-state ${p.live ? "live" : ""}`}>{p.state}</span>
              </div>
            ))}
          </section>

          <footer className="pd-foot">
            <span><b>OMNI/ALPHA</b> · SIX EXCHANGES · ZERO REBATE</span>
            <span>DESIGN SAMPLE D · WARM CONTROL ROOM</span>
            <span>© 2026</span>
          </footer>
        </div>
      </div>
      <CompareBar current="D" />
    </main>
  );
}
