import Link from "next/link";
import CompareBar from "../CompareBar";
import "./signal.css";

const positions = [
  { i: "01", name: "阿布·趋势", sym: "BTC/USDT", side: "LONG", sideClass: "long", pos: "0.35 BTC", entry: "67,840.0", mark: "68,731.5", pnl: "+1,284.20", pct: "+1.31%", state: "EXECUTING", live: true },
  { i: "02", name: "北向资金", sym: "ETH/USDT", side: "SHORT", sideClass: "short", pos: "4.20 ETH", entry: "3,842.10", mark: "3,814.60", pnl: "+486.30", pct: "+0.72%", state: "EXECUTING", live: true },
  { i: "03", name: "Delta One", sym: "SOL/USDT", side: "LONG", sideClass: "long", pos: "86.0 SOL", entry: "172.40", mark: "171.86", pnl: "-92.80", pct: "-0.31%", state: "WATCHING", down: true },
  { i: "04", name: "慢线", sym: "HYPE/USDT", side: "—", sideClass: "", pos: "—", entry: "—", mark: "—", pnl: "—", pct: "—", state: "PAUSED" },
];

const tape = [
  { t: "13:48:22", sym: "BTC/USDT", act: "开多 0.35", actClass: "long", res: "FILLED · −0.015%", resClass: "filled" },
  { t: "13:46:10", sym: "ETH/USDT", act: "平空 2.10", actClass: "short", res: "FILLED · +0.008%", resClass: "filled" },
  { t: "13:41:55", sym: "SOL/USDT", act: "加仓 12.0", actClass: "long", res: "FILLED · +0.004%", resClass: "filled" },
  { t: "13:38:02", sym: "HYPE/USDT", act: "开空 40.0", actClass: "short", res: "REJECTED · SLIPPAGE", resClass: "rejected" },
];

const ticker = [
  ["BTC", "+2.14%", "up"], ["ETH", "+1.02%", "up"], ["SOL", "−0.44%", "down"], ["HYPE", "+3.81%", "up"],
  ["DOGE", "−0.19%", "down"], ["XRP", "+0.62%", "up"], ["BNB", "+0.38%", "up"], ["ARB", "−0.71%", "down"],
];

export default function SignalPreview() {
  return (
    <main className="sr-root">
      <aside className="sr-rail">
        <Link className="sr-mark" href="/preview/signal" aria-label="OmniAlpha">OA</Link>
        <nav className="sr-rail-nav" aria-label="主导航">
          <Link href="/preview/signal" data-on="true">01</Link>
          <Link href="/preview/signal/strategies">02</Link>
          <Link href="/preview/signal">03</Link>
          <Link href="/preview/signal">04</Link>
          <Link href="/preview/signal">05</Link>
        </nav>
        <div className="sr-rail-live"><b>LIVE</b> · EXECUTION</div>
      </aside>

      <div className="sr-main">
        <div className="sr-shell">
          <header className="sr-top">
            <span>OMNI/ALPHA <b>CONTROL ROOM</b></span>
            <span>/ OVERVIEW</span>
            <div className="sr-top-right">
              <span>UTC 13:48:22</span>
              <span><i className="sr-led" />ALL SYSTEMS NOMINAL</span>
              <span className="ok">LATENCY 86MS</span>
            </div>
          </header>

          <section className="sr-hero">
            <div>
              <p className="sr-hero-label">CAPITAL UNDER EXECUTION / USDT</p>
              <h1 className="sr-hero-value">128,420.55<small>USDT</small></h1>
              <div className="sr-hero-sub">
                <b>+1,284.20 · +1.01% TODAY</b>
                <span>6 EXCHANGES</span>
                <span>8 BOTS</span>
                <span>99.2% FILL RATE</span>
              </div>
            </div>
            <div className="sr-cells">
              <div className="sr-cell"><small>LATENCY P50</small><b>86<em>MS</em></b></div>
              <div className="sr-cell"><small>AVG SLIPPAGE</small><b>0.012<em>%</em></b></div>
              <div className="sr-cell"><small>PROTECTION REJECT</small><b>0.8<em>%</em></b></div>
              <div className="sr-cell"><small>TRADES / MONTH</small><b>1,284<em>笔</em></b></div>
            </div>
          </section>

          <section className="sr-grid">
            <div className="sr-chart">
              <div className="sr-head">
                <h2><b>01</b> / EQUITY CURVE · 30D</h2>
                <small>MARK-TO-MARKET · INCLUDES OPEN PNL</small>
              </div>
              <svg viewBox="0 0 800 250" role="img" aria-label="30 天净值曲线上涨 21.8%">
                {[30, 85, 140, 195].map((y) => (
                  <line key={y} x1="0" y1={y} x2="800" y2={y} stroke="rgba(231,238,236,0.08)" strokeWidth="1" />
                ))}
                <path
                  d="M0,206 C44,200 66,192 100,194 C138,196 156,176 196,170 C236,164 256,178 292,168 C332,156 352,132 392,136 C432,140 452,120 492,110 C532,100 552,116 592,102 C632,88 654,72 694,68 C734,64 762,54 800,44 L800,250 L0,250 Z"
                  fill="rgba(201,255,62,0.07)"
                />
                <path
                  d="M0,206 C44,200 66,192 100,194 C138,196 156,176 196,170 C236,164 256,178 292,168 C332,156 352,132 392,136 C432,140 452,120 492,110 C532,100 552,116 592,102 C632,88 654,72 694,68 C734,64 762,54 800,44"
                  fill="none" stroke="#c9ff3e" strokeWidth="1.5" strokeLinecap="round" vectorEffect="non-scaling-stroke"
                />
                <path
                  d="M0,218 C54,216 84,208 126,210 C168,212 198,200 240,202 C282,204 312,192 354,188 C396,184 436,178 478,176 C520,174 560,166 602,160 C644,154 684,150 724,142 C752,136 776,134 800,130"
                  fill="none" stroke="rgba(231,238,236,0.26)" strokeWidth="1" strokeDasharray="3 4" vectorEffect="non-scaling-stroke"
                />
                <circle cx="800" cy="44" r="3" fill="#c9ff3e" />
                <circle cx="800" cy="44" r="8" fill="none" stroke="rgba(201,255,62,0.25)" />
                <text x="672" y="34" fill="#c9ff3e" fontSize="11" fontFamily="monospace">+21.8%</text>
              </svg>
              <div className="sr-axis"><span>10-29</span><span>11-05</span><span>11-12</span><span>11-19</span><span>11-26</span></div>
              <div className="sr-legend"><span><i />PORTFOLIO</span><span><i className="dash" />BTC BENCHMARK</span></div>
            </div>

            <aside className="sr-tape">
              <div className="sr-head">
                <h2><b>02</b> / SIGNAL TAPE</h2>
                <small>LAST 4 EVENTS</small>
              </div>
              <div className="sr-tape-list">
                {tape.map((x) => (
                  <div className="sr-tape-row" key={x.t}>
                    <time>{x.t}</time>
                    <span>
                      <span className="sym">{x.sym}</span>{" "}
                      <span className={`act ${x.actClass}`}>{x.act}</span>
                    </span>
                    <span className={`res ${x.resClass}`}>{x.res}</span>
                  </div>
                ))}
              </div>
            </aside>
          </section>

          <section className="sr-positions">
            <div className="sr-head">
              <h2><b>03</b> / OPEN POSITIONS</h2>
              <small>4 ACTIVE · 2 PAUSED</small>
            </div>
            <div className="sr-pos-head">
              <span>#</span><span>SYMBOL / LEADER</span><span>SIDE</span><span>ENTRY</span><span>MARK</span><span>UNREALIZED</span><span>STATE</span>
            </div>
            {positions.map((p) => (
              <div className="sr-pos-row" key={p.i}>
                <span className="sr-pos-index">{p.i}</span>
                <div className="sr-pos-name">
                  <b>{p.sym}</b>
                  <small>{p.name}</small>
                </div>
                <span className={`sr-side ${p.sideClass}`}>{p.side}</span>
                <span className="sr-num">{p.entry}</span>
                <span className="sr-num">{p.mark}</span>
                <span className={`sr-num ${p.down ? "down" : p.pnl === "—" ? "" : "up"}`}>
                  {p.pnl}{p.pct !== "—" && <span style={{ display: "block", fontSize: 8, opacity: 0.75 }}>{p.pct}</span>}
                </span>
                <span className={`sr-state ${p.live ? "live" : ""}`}>{p.state}</span>
              </div>
            ))}
          </section>

          <footer className="sr-head" style={{ padding: "18px 0 8px", borderBottom: 0 }}>
            <h2>OMNI/ALPHA · SIX EXCHANGES · ZERO REBATE</h2>
            <small>DESIGN SAMPLE C · SIGNAL ROOM</small>
          </footer>
        </div>
      </div>

      <div className="sr-ticker" aria-hidden="true">
        <div className="sr-ticker-track">
          {[...ticker, ...ticker].map(([sym, chg, dir], i) => (
            <span key={`${sym}-${i}`}><b>{sym}</b> <span className={dir}>{chg}</span></span>
          ))}
        </div>
      </div>

      <CompareBar current="C" />
    </main>
  );
}
