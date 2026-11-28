import Link from "next/link";
import CompareBar from "../../CompareBar";
import "../../preview.css";
import "../signal.css";
import "./strategies.css";

const strategies = [
  { rank: "01", name: "阿布·趋势", sym: "BTC/USDT", ex: "GATE", style: "TREND", roi: "+38.4%", dd: "12.4%", win: "63%", followers: "1,284", fee: "29", hot: true },
  { rank: "02", name: "北向资金", sym: "ETH/USDT", ex: "BINANCE", style: "SWING", roi: "+21.7%", dd: "8.9%", win: "58%", followers: "962", fee: "39" },
  { rank: "03", name: "Delta One", sym: "SOL/USDT", ex: "OKX", style: "TREND", roi: "+17.2%", dd: "15.1%", win: "61%", followers: "1,506", fee: "19" },
  { rank: "04", name: "慢线", sym: "HYPE/USDT", ex: "BYBIT", style: "TREND", roi: "+12.9%", dd: "6.4%", win: "71%", followers: "2,318", fee: "15" },
  { rank: "05", name: "深水套利", sym: "ARB/USDT", ex: "GATE", style: "ARB", roi: "+9.8%", dd: "3.2%", win: "82%", followers: "3,047", fee: "49" },
  { rank: "06", name: "夜航", sym: "DOGE/USDT", ex: "BINANCE", style: "HFT", roi: "+27.6%", dd: "18.3%", win: "55%", followers: "741", fee: "25" },
];

const ticker = [
  ["BTC", "+2.14%", "up"], ["ETH", "+1.02%", "up"], ["SOL", "−0.44%", "down"], ["HYPE", "+3.81%", "up"],
  ["DOGE", "−0.19%", "down"], ["XRP", "+0.62%", "up"], ["BNB", "+0.38%", "up"], ["ARB", "−0.71%", "down"],
];

export default function StrategiesPreviewC() {
  return (
    <main className="sr-root">
      <aside className="sr-rail">
        <Link className="sr-mark" href="/preview/signal" aria-label="OmniAlpha">OA</Link>
        <nav className="sr-rail-nav" aria-label="主导航">
          <Link href="/preview/signal">01</Link>
          <Link href="/preview/signal/strategies" data-on="true">02</Link>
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
            <span>/ STRATEGY INDEX</span>
            <div className="sr-top-right">
              <span>UTC 13:48:22</span>
              <span><i className="sr-led" />ALL SYSTEMS NOMINAL</span>
              <span className="ok">24 LIVE</span>
            </div>
          </header>

          <header className="src-head">
            <div>
              <h1><b>02</b> / STRATEGY INDEX</h1>
              <p className="src-sub">ALL STRATEGIES SHARE ONE EXECUTION POLICY · LIMIT IOC · ±0.5% PROTECTION</p>
            </div>
            <div className="src-head-meta">
              <span>128 REGISTERED · 24 LIVE</span>
              <span>SORTED BY 30D ROI ↓</span>
            </div>
          </header>

          <div className="src-filters" aria-label="筛选">
            <div className="src-group">
              <span>EXCHANGE</span>
              <button type="button" data-on="true">ALL</button>
              <button type="button">GATE</button>
              <button type="button">BINANCE</button>
              <button type="button">OKX</button>
              <button type="button">BYBIT</button>
            </div>
            <div className="src-group">
              <span>STYLE</span>
              <button type="button" data-on="true">ALL</button>
              <button type="button">TREND</button>
              <button type="button">ARB</button>
              <button type="button">HFT</button>
            </div>
            <span className="src-count">24 / 128 SHOWN</span>
          </div>

          <section className="src-top3" aria-label="本期前三">
            {strategies.slice(0, 3).map((s) => (
              <div className="src-top" key={s.rank}>
                <span className="src-top-rank">RANK {s.rank}</span>
                <p className="src-top-name">{s.name}<small>{s.sym} · {s.ex}</small></p>
                <b className="src-top-roi">{s.roi}<em>30D</em></b>
                <div className="src-top-stats">
                  <span>DD {s.dd}</span>
                  <span>WIN {s.win}</span>
                  <span>{s.followers} FOLLOWERS</span>
                </div>
              </div>
            ))}
          </section>

          <section className="src-list" aria-label="策略列表">
            <div className="src-list-head">
              <h2><b>03</b> / ALL STRATEGIES</h2>
              <small>LIVE FEED · REFRESH 3S</small>
            </div>
            <div className="src-table-wrap">
              <table className="src-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>策略 / 带单员</th>
                    <th>币种</th>
                    <th>交易所</th>
                    <th className="num">30D ROI</th>
                    <th className="num">最大回撤</th>
                    <th className="num">胜率</th>
                    <th className="num">跟单</th>
                    <th className="num">订阅</th>
                    <th aria-label="操作" />
                  </tr>
                </thead>
                <tbody>
                  {strategies.map((s) => (
                    <tr key={s.rank}>
                      <td className="src-rank">{s.rank}</td>
                      <td>
                        <span className="src-strat">
                          <span className="src-strat-name">
                            <b>{s.name}{s.hot && <i>HOT</i>}</b>
                            <small>{s.style}</small>
                          </span>
                        </span>
                      </td>
                      <td className="src-sym">{s.sym}</td>
                      <td className="src-ex">{s.ex}</td>
                      <td className="num src-roi">{s.roi}</td>
                      <td className="num">{s.dd}</td>
                      <td className="num">{s.win}</td>
                      <td className="num">{s.followers}</td>
                      <td className="num">{s.fee} U</td>
                      <td className="num"><Link className="src-btn" href="/preview/signal/strategies">跟单</Link></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <footer className="sr-head" style={{ padding: "18px 0 8px", borderBottom: 0 }}>
            <h2>OMNI/ALPHA · SIX EXCHANGES · ZERO REBATE</h2>
            <small>DESIGN SAMPLE C · STRATEGY INDEX</small>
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

      <CompareBar current="C" sub="strategies" />
    </main>
  );
}
