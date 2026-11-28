import Link from "next/link";
import CompareBar from "../../CompareBar";
import "../f.css";
import "./strategies.css";

const strategies = [
  {
    sheet: "01",
    mark: "AT",
    name: "阿布·趋势",
    meta: "BTC/USDT · GATE · TREND",
    roi: "+38.4%",
    dd: "12.4%",
    win: "63%",
    followers: "1,284",
    fee: "29",
    risk: "中",
    hot: true,
    spark: [10, 14, 12, 18, 16, 22, 20, 26, 24, 30, 28, 34, 38],
  },
  {
    sheet: "02",
    mark: "NF",
    name: "北向资金",
    meta: "ETH/USDT · BINANCE · SWING",
    roi: "+21.7%",
    dd: "8.9%",
    win: "58%",
    followers: "962",
    fee: "39",
    risk: "中",
    spark: [12, 10, 15, 14, 19, 17, 21, 20, 24, 23, 27, 26, 30],
  },
  {
    sheet: "03",
    mark: "D1",
    name: "Delta One",
    meta: "SOL/USDT · OKX · TREND",
    roi: "+17.2%",
    dd: "15.1%",
    win: "61%",
    followers: "1,506",
    fee: "19",
    risk: "高",
    spark: [18, 12, 20, 14, 22, 16, 25, 19, 27, 22, 29, 24, 31],
  },
  {
    sheet: "04",
    mark: "SL",
    name: "慢线",
    meta: "HYPE/USDT · BYBIT · TREND",
    roi: "+12.9%",
    dd: "6.4%",
    win: "71%",
    followers: "2,318",
    fee: "15",
    risk: "低",
    spark: [8, 11, 13, 12, 16, 18, 17, 21, 23, 22, 26, 28, 30],
  },
  {
    sheet: "05",
    mark: "AR",
    name: "深水套利",
    meta: "ARB/USDT · GATE · ARB",
    roi: "+9.8%",
    dd: "3.2%",
    win: "82%",
    followers: "3,047",
    fee: "49",
    risk: "低",
    spark: [14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26],
  },
  {
    sheet: "06",
    mark: "NV",
    name: "夜航",
    meta: "DOGE/USDT · BINANCE · HFT",
    roi: "+27.6%",
    dd: "18.3%",
    win: "55%",
    followers: "741",
    fee: "25",
    risk: "高",
    spark: [22, 16, 24, 15, 26, 18, 28, 20, 30, 22, 32, 25, 36],
  },
];

const points = (vals: number[]) =>
  vals.map((v, i) => `${(i / (vals.length - 1)) * 300 + 10},${100 - v * 2}`).join(" ");

export default function StrategyRegisterF() {
  return (
    <main className="pf-root">
      <div className="pf-page">
        <div className="pf-sheet">
          <div className="pf-meta">
            <span>DRAWING NO. OA-2026-11-28-02</span>
            <span>REV F</span>
            <span>SCALE 1:1</span>
            <span className="pf-meta-right">SHEET 01 / 01 · STRATEGY REGISTER</span>
          </div>

          <header className="pf-top">
            <Link className="pf-brand" href="/preview/f">
              OMNI<i>/</i>ALPHA
            </Link>
            <nav className="pf-nav" aria-label="主导航">
              <Link href="/preview/f">总览</Link>
              <Link href="/preview/f/strategies" data-active="true">策略广场</Link>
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

          <section className="pfs-head">
            <div>
              <p className="pf-kicker"><span>FIG. 01</span> STRATEGY REGISTER / 2026</p>
              <h1 className="pf-display">
                挑策略，
                <br />
                先看它的<em>公差</em>。
              </h1>
              <p className="pf-lede">
                曲线只说明过去，公差决定你能不能拿住。每个策略都附上
                <b>回撤、胜率、跟单规模与执行容差</b>，像查零件图一样逐项核对。
              </p>
              <div className="pf-actions">
                <Link className="pf-btn" href="/preview/f/strategies">按公差筛选</Link>
                <Link className="pf-link" href="/preview/f">回到执行图 →</Link>
              </div>
            </div>

            <aside className="pfs-key" aria-label="图例说明">
              <div className="pfs-key-head">
                <span>READING KEY</span>
                <span>4 NOTES</span>
              </div>
              <div className="pfs-key-row"><span>ROI / 30D</span><b>已扣手续费与资金费</b></div>
              <div className="pfs-key-row"><span>MAX DD</span><b>峰值到谷值的最大回撤</b></div>
              <div className="pfs-key-row"><span>WIN RATE</span><b>按已平仓笔数统计</b></div>
              <div className="pfs-key-row"><span>TOLERANCE</span><b>±0.5% 保护价内才成交</b></div>
            </aside>
          </section>

          <section className="pf-measure" aria-label="登记簿概览">
            <div className="pf-m">
              <small>注册策略</small>
              <b>128</b>
              <span>通过审核 41%</span>
            </div>
            <div className="pf-m">
              <small>正在运行</small>
              <b>24<em>个</em></b>
              <span>全时段在线</span>
            </div>
            <div className="pf-m">
              <small>本月新增</small>
              <b>08</b>
              <span>已过复核</span>
            </div>
            <div className="pf-m">
              <small>典型延迟</small>
              <b>86<em>ms</em></b>
              <span>P50 · 六家交易所</span>
            </div>
          </section>

          <section className="pfs-bar" aria-label="筛选">
            <div className="pfs-group">
              <span>EXCHANGE</span>
              <button type="button" data-on="true">ALL</button>
              <button type="button">GATE</button>
              <button type="button">BINANCE</button>
              <button type="button">OKX</button>
              <button type="button">BYBIT</button>
            </div>
            <div className="pfs-group">
              <span>STYLE</span>
              <button type="button" data-on="true">ALL</button>
              <button type="button">TREND</button>
              <button type="button">ARB</button>
              <button type="button">HFT</button>
            </div>
            <span className="pfs-count">24 / 128 SHOWN · SORT 30D ROI ↓</span>
          </section>

          <section className="pfs-grid" aria-label="策略图纸">
            {strategies.map((s) => (
              <article className="pfs-card" key={s.name}>
                <div className="pfs-card-meta">
                  <span>SHEET {s.sheet} / REV A</span>
                  <span>RISK / {s.risk}</span>
                </div>
                <div className="pfs-card-head">
                  <div>
                    <h2>{s.name}{s.hot && <i>HOT</i>}</h2>
                    <small>{s.meta}</small>
                  </div>
                  <b className="pfs-roi">{s.roi}</b>
                </div>

                <svg className="pfs-plot" viewBox="0 0 320 110" preserveAspectRatio="none" role="img" aria-label={`${s.name} 30 天净值走势`}>
                  {[14, 40, 70, 100].map((y) => (
                    <line key={y} x1="0" y1={y} x2="320" y2={y} stroke="rgba(14,33,54,0.09)" strokeWidth="1" />
                  ))}
                  {[10, 110, 210, 310].map((x) => (
                    <line key={x} x1={x} y1="10" x2={x} y2="104" stroke="rgba(14,33,54,0.06)" strokeWidth="1" />
                  ))}
                  <line x1="0" y1="104" x2="320" y2="104" stroke="rgba(14,33,54,0.35)" strokeWidth="1" />
                  <polygon points={`10,104 ${points(s.spark)} 310,104`} fill="rgba(29,63,224,0.07)" />
                  <polyline
                    points={points(s.spark)}
                    fill="none"
                    stroke="#12294a"
                    strokeWidth="1.6"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                  <circle cx="310" cy={100 - s.spark[s.spark.length - 1] * 2} r="2.6" fill="#ff4d0d" />
                </svg>

                <div className="pfs-specs">
                  <div><small>MAX DD</small><b>{s.dd}</b></div>
                  <div><small>WIN RATE</small><b>{s.win}</b></div>
                  <div><small>FOLLOWERS</small><b>{s.followers}</b></div>
                  <div><small>FEE</small><b>{s.fee}<em>U/月</em></b></div>
                </div>

                <div className="pfs-card-foot">
                  <span>Δ 30D · 含手续费</span>
                  <Link className="pfs-link" href="/preview/f/strategies">查看图纸 →</Link>
                </div>
              </article>
            ))}
          </section>

          <section className="pfs-notes" aria-label="口径说明">
            <div className="pfs-note">
              <span className="pfs-note-no">01</span>
              <div>
                <small>EXECUTION</small>
                <b>所有策略共用一套执行口径</b>
                <p>LIMIT IOC、±0.5% 保护价、逐币种 tick 对齐；超出保护价不追价。</p>
              </div>
            </div>
            <div className="pfs-note">
              <span className="pfs-note-no">02</span>
              <div>
                <small>BILLING</small>
                <b>只收订阅，零抽成</b>
                <p>不按盈利分成，也不从你的成交里拿点差；费用固定在图纸右下角。</p>
              </div>
            </div>
            <div className="pfs-note">
              <span className="pfs-note-no">03</span>
              <div>
                <small>CUSTODY</small>
                <b>资金不离开你的账户</b>
                <p>子账户直连交易所，跟单只是一次次受控的下单请求，随时可停。</p>
              </div>
            </div>
          </section>

          <footer className="pf-titleblock">
            <div><small>PROJECT</small><b>OMNI/ALPHA STRATEGY REGISTER</b></div>
            <div><small>DRAWN</small><b>PRODUCT DESIGN</b></div>
            <div><small>CHECKED</small><b>RISK DESK</b></div>
            <div><small>DATE</small><b>2026-11-28</b></div>
            <div><small>SCALE</small><b>1 : 1</b></div>
            <div className="pf-titleblock-note"><small>SHEET</small><b>01 / 01 · REV F</b></div>
          </footer>
        </div>
      </div>
      <CompareBar current="F" sub="strategies" />
    </main>
  );
}
