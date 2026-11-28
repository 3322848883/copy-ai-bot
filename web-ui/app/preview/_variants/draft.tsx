import Link from "next/link";
import "../preview.css";
import "../f/f.css";

const steps = [
  { node: "A", name: "SIGNAL", time: "13:48:22.114", delta: "T+0", text: "Gate · 开多 0.35 BTC" },
  { node: "B", name: "RISK", time: "13:48:22.162", delta: "Δ 48ms", text: "订阅有效 · 仓位 12.4% · 通过" },
  { node: "C", name: "ORDER", time: "13:48:22.190", delta: "Δ 76ms", text: "LIMIT IOC 68,742.0 · 12 张" },
  { node: "D", name: "FILL", time: "13:48:22.341", delta: "Δ 227ms", text: "12 张 @ 68,731.5 · 滑点 −0.015%", live: true },
];

const tolerances = [
  { p: "延迟 P50", v: "86", u: "ms", limit: "≤ 150 ms", ok: true },
  { p: "平均滑点", v: "0.012", u: "%", limit: "≤ 0.500 %", ok: true },
  { p: "成交率", v: "99.2", u: "%", limit: "≥ 98.0 %", ok: true },
  { p: "保护价拒单", v: "0.8", u: "%", limit: "≤ 2.0 %", ok: true },
];

const rows = [
  { item: "01", sym: "BTC/USDT", leader: "阿布·趋势", qty: "0.35 BTC", entry: "67,840.0", mark: "68,731.5", pnl: "+1,284.20", pct: "+1.89%", state: "执行中", live: true },
  { item: "02", sym: "ETH/USDT", leader: "北向资金", qty: "4.20 ETH", entry: "3,842.10", mark: "3,814.60", pnl: "+486.30", pct: "+0.72%", state: "执行中", live: true },
  { item: "03", sym: "SOL/USDT", leader: "Delta One", qty: "86.0 SOL", entry: "172.40", mark: "171.86", pnl: "-92.80", pct: "-0.31%", state: "观察中", down: true },
  { item: "04", sym: "HYPE/USDT", leader: "慢线", qty: "—", entry: "—", mark: "—", pnl: "—", pct: "—", state: "已暂停" },
];

export default function DraftDashboard() {
  return (
    <div className="pf-root">
      <div className="pf-page">
        <div className="pf-sheet">
          <div className="pf-meta">
            <span>DRAWING NO. OA-2026-11-28</span>
            <span>REV F</span>
            <span>SCALE 1:1</span>
            <span className="pf-meta-right">SHEET 01 / 01 · COPY EXECUTION</span>
          </div>

          <header className="pf-top">
            <Link className="pf-brand" href="/preview/f">
              OMNI<i>/</i>ALPHA
            </Link>
            <nav className="pf-nav" aria-label="主导航">
              <Link href="/preview/f" data-active="true">总览</Link>
              <Link href="/preview/f/strategies">策略广场</Link>
              <Link href="/preview/f">我的跟单</Link>
              <Link href="/preview/f">执行记录</Link>
              <Link href="/preview/f">帮助</Link>
            </nav>
            <div className="pf-top-right">
              <span className="pf-note">订阅 27 天 · 12ms</span>
              <span className="pf-account">Y</span>
              <details className="pf-menu">
                <summary>索引</summary>
                <div className="pf-menu-panel">
                  <Link href="/preview/f">总览</Link>
                  <Link href="/preview/f/strategies">策略广场</Link>
                  <Link href="/preview/f">我的跟单</Link>
                  <Link href="/preview/f">执行记录</Link>
                  <Link href="/preview/f">帮助</Link>
                </div>
              </details>
            </div>
          </header>

          <section className="pf-hero">
            <div className="pf-hero-copy">
              <p className="pf-kicker"><span>FIG. 01</span> EXECUTION PLAN / 2026</p>
              <h1 className="pf-display">
                每一笔跟单，
                <br />
                都有<em>图纸</em>。
              </h1>
              <p className="pf-lede">
                信号是输入，成交是输出。中间那段被大多数平台略过的过程 ——
                <b>风控、限价、滑点、回填</b> —— 在这里被逐笔画出来，可测量、可复核。
              </p>
              <div className="pf-actions">
                <Link className="pf-btn" href="/preview/f">下载执行图</Link>
                <Link className="pf-link" href="/preview/f/strategies">浏览策略广场 →</Link>
              </div>
              <p className="pf-footnote">六家交易所 · 统一 LIMIT IOC · ±0.5% 保护价 · 逐币种 tick 对齐</p>
            </div>

            <aside className="pf-path" aria-label="执行路径示意">
              <div className="pf-path-head">
                <span>FIG. 01 / EXECUTION PATH</span>
                <span>BTC_USDT · GATE</span>
              </div>
              <ol className="pf-steps">
                {steps.map((s) => (
                  <li key={s.node} data-live={s.live}>
                    <span className="pf-node">{s.node}</span>
                    <div className="pf-step-main">
                      <b>{s.name}<time>{s.time}</time></b>
                      <small>{s.text}</small>
                    </div>
                    <span className="pf-delta">{s.delta}</span>
                  </li>
                ))}
              </ol>
              <div className="pf-band">
                <div className="pf-band-head">
                  <span>PROTECTION BAND</span>
                  <b>SLIPPAGE −0.015%</b>
                </div>
                <div className="pf-band-bar" aria-hidden="true">
                  <span className="pf-band-limit">−0.500%</span>
                  <span className="pf-band-zero" />
                  <span className="pf-band-mark" />
                  <span className="pf-band-limit">+0.500%</span>
                </div>
              </div>
            </aside>
          </section>

          <section className="pf-measure" aria-label="账户测量">
            <div className="pf-m">
              <small>组合净值 / USDT</small>
              <b>128,420.55</b>
              <span className="up">+1,284.20 · +1.01% 今日</span>
            </div>
            <div className="pf-m">
              <small>运行机器人</small>
              <b>06<em>/ 08</em></b>
              <span>2 个已暂停</span>
            </div>
            <div className="pf-m">
              <small>本月执行</small>
              <b>1,284<em>笔</em></b>
              <span>成交率 99.2%</span>
            </div>
            <div className="pf-m">
              <small>平均滑点</small>
              <b>0.012<em>%</em></b>
              <span>保护上限 0.500%</span>
            </div>
          </section>

          <section className="pf-figures">
            <div className="pf-plot">
              <div className="pf-fig-head">
                <span>FIG. 02 / EQUITY PLOT</span>
                <span>30D · MARK TO MARKET</span>
              </div>
              <svg viewBox="0 0 760 300" role="img" aria-label="30 天组合净值曲线上涨 21.8%">
                <defs>
                  <pattern id="pfHatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                    <line x1="0" y1="0" x2="0" y2="8" stroke="rgba(29,63,224,0.16)" strokeWidth="1" />
                  </pattern>
                </defs>
                {[40, 90, 140, 190, 240].map((y) => (
                  <line key={y} x1="0" y1={y} x2="760" y2={y} stroke="rgba(14,33,54,0.09)" strokeWidth="1" />
                ))}
                {[150, 300, 450, 600].map((x) => (
                  <line key={x} x1={x} y1="28" x2={x} y2="262" stroke="rgba(14,33,54,0.06)" strokeWidth="1" />
                ))}
                <line x1="0" y1="262" x2="760" y2="262" stroke="rgba(14,33,54,0.45)" strokeWidth="1" />
                <line x1="0" y1="28" x2="760" y2="28" stroke="rgba(14,33,54,0.28)" strokeWidth="1" strokeDasharray="3 4" />

                <path
                  d="M0,228 C40,222 64,214 96,216 C132,218 150,196 188,190 C226,184 246,198 280,188 C318,176 338,150 376,154 C414,158 432,136 470,126 C508,116 528,132 566,118 C604,104 626,86 664,82 C702,78 730,66 760,56 L760,262 L0,262 Z"
                  fill="url(#pfHatch)"
                />
                <path
                  d="M0,228 C40,222 64,214 96,216 C132,218 150,196 188,190 C226,184 246,198 280,188 C318,176 338,150 376,154 C414,158 432,136 470,126 C508,116 528,132 566,118 C604,104 626,86 664,82 C702,78 730,66 760,56"
                  className="pf-curve"
                  fill="none"
                  stroke="#12294a"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
                <path
                  d="M0,240 C50,238 80,230 120,232 C160,234 190,220 230,222 C270,224 300,210 340,206 C380,202 420,196 460,194 C500,192 540,184 580,178 C620,172 660,168 700,160 C730,154 756,150 760,148"
                  fill="none"
                  stroke="rgba(14,33,54,0.32)"
                  strokeWidth="1"
                  strokeDasharray="4 5"
                  vectorEffect="non-scaling-stroke"
                />
                <line x1="640" y1="64" x2="706" y2="40" stroke="#ff4d0d" strokeWidth="1" strokeDasharray="2 3" />
                <text x="558" y="34" fill="#ff4d0d" fontSize="11" fontFamily="monospace" letterSpacing="1">+21.8% / 30D</text>
                <circle cx="760" cy="56" r="3" fill="#ff4d0d" />
                <circle cx="760" cy="56" r="8" fill="none" stroke="rgba(255,77,13,0.4)" />
                <text x="6" y="20" fill="rgba(14,33,54,0.45)" fontSize="8" fontFamily="monospace">128,420</text>
                <text x="6" y="258" fill="rgba(14,33,54,0.45)" fontSize="8" fontFamily="monospace">105,700</text>
              </svg>
              <div className="pf-plot-axis">
                <span>10-29</span><span>11-05</span><span>11-12</span><span>11-19</span><span>11-28</span>
              </div>
              <div className="pf-plot-legend">
                <span><i />PORTFOLIO</span>
                <span><i className="dash" />BTC BENCHMARK</span>
                <span className="pf-plot-note">含未实现盈亏 · 每分钟回填</span>
              </div>
            </div>

            <div className="pf-tolerance">
              <div className="pf-fig-head">
                <span>FIG. 03 / TOLERANCE</span>
                <span>SPEC vs ACTUAL</span>
              </div>
              <div className="pf-tol-head">
                <span>PARAMETER</span><span>ACTUAL</span><span>LIMIT</span>
              </div>
              {tolerances.map((t) => (
                <div className="pf-tol-row" key={t.p}>
                  <span>{t.p}</span>
                  <b>{t.v}<em>{t.u}</em></b>
                  <span className="pf-tol-limit">{t.limit}<i>OK</i></span>
                </div>
              ))}
              <p className="pf-tol-note">
                每一次成交都对照保护价校验，超出容差直接拒单并记录原因。
              </p>
              <div className="pf-verified">
                <span>VERIFIED</span>
                <small>1,284 ORDERS · 0 EXCEPTIONS</small>
              </div>
            </div>
          </section>

          <section className="pf-schedule">
            <div className="pf-fig-head">
              <span>FIG. 04 / POSITION SCHEDULE</span>
              <span>4 ACTIVE · 2 PAUSED</span>
            </div>
            <div className="pf-table-wrap">
              <table className="pf-table">
                <thead>
                  <tr>
                    <th>ITEM</th>
                    <th>SYMBOL / LEADER</th>
                    <th>QTY</th>
                    <th className="num">ENTRY</th>
                    <th className="num">MARK</th>
                    <th className="num">UNREALIZED</th>
                    <th>STATUS</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.item}>
                      <td className="pf-item">{r.item}</td>
                      <td>
                        <span className="pf-sym">{r.sym}</span>
                        <small>{r.leader}</small>
                      </td>
                      <td>{r.qty}</td>
                      <td className="num">{r.entry}</td>
                      <td className="num">{r.mark}</td>
                      <td className="num">
                        <span className={r.down ? "down" : r.pnl === "—" ? "" : "up"}>{r.pnl}</span>
                        {r.pct !== "—" && <em className={r.down ? "down" : "up"}>{r.pct}</em>}
                      </td>
                      <td>
                        <span className={`pf-state ${r.live ? "live" : ""}`}>{r.state}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <footer className="pf-titleblock">
            <div><small>PROJECT</small><b>OMNI/ALPHA COPY TRADING</b></div>
            <div><small>DRAWN</small><b>EXECUTION ENGINE</b></div>
            <div><small>CHECKED</small><b>RISK DESK</b></div>
            <div><small>DATE</small><b>2026-11-28</b></div>
            <div><small>SCALE</small><b>1 : 1</b></div>
            <div className="pf-titleblock-note"><small>SHEET</small><b>01 / 01 · REV F</b></div>
          </footer>
        </div>
      </div>
    </div>
  );
}
