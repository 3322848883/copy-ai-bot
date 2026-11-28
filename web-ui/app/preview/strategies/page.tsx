import Link from "next/link";
import CompareBar from "../CompareBar";
import "../preview.css";
import "./strategies.css";

const strategies = [
  {
    mark: "AT",
    name: "阿布·趋势",
    meta: "BTC/USDT · GATE · 趋势",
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
    mark: "NF",
    name: "北向资金",
    meta: "ETH/USDT · BINANCE · 波段",
    roi: "+21.7%",
    dd: "8.9%",
    win: "58%",
    followers: "962",
    fee: "39",
    risk: "中",
    spark: [12, 10, 15, 14, 19, 17, 21, 20, 24, 23, 27, 26, 30],
  },
  {
    mark: "D1",
    name: "Delta One",
    meta: "SOL/USDT · OKX · 趋势",
    roi: "+17.2%",
    dd: "15.1%",
    win: "61%",
    followers: "1,506",
    fee: "19",
    risk: "高",
    spark: [18, 12, 20, 14, 22, 16, 25, 19, 27, 22, 29, 24, 31],
  },
  {
    mark: "SL",
    name: "慢线",
    meta: "HYPE/USDT · BYBIT · 趋势",
    roi: "+12.9%",
    dd: "6.4%",
    win: "71%",
    followers: "2,318",
    fee: "15",
    risk: "低",
    spark: [8, 11, 13, 12, 16, 18, 17, 21, 23, 22, 26, 28, 30],
  },
  {
    mark: "AR",
    name: "深水套利",
    meta: "ARB/USDT · GATE · 套利",
    roi: "+9.8%",
    dd: "3.2%",
    win: "82%",
    followers: "3,047",
    fee: "49",
    risk: "低",
    spark: [14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26],
  },
  {
    mark: "NV",
    name: "夜航",
    meta: "DOGE/USDT · BINANCE · 高频",
    roi: "+27.6%",
    dd: "18.3%",
    win: "55%",
    followers: "741",
    fee: "25",
    risk: "高",
    spark: [22, 16, 24, 15, 26, 18, 28, 20, 30, 22, 32, 25, 36],
  },
];

const sparkPoints = (vals: number[]) =>
  vals.map((v, i) => `${(i / (vals.length - 1)) * 116 + 2},${42 - v}`).join(" ");

export default function StrategiesPreviewA() {
  return (
    <main className="pv-root">
      <div className="pv-shell">
        <nav className="pv-nav" aria-label="主导航">
          <Link className="pv-brand" href="/preview">
            <b>OMNI</b><i>/</i><b>ALPHA</b>
            <small>EXECUTION FIRST</small>
          </Link>
          <div className="pv-nav-links">
            <Link href="/preview">总览</Link>
            <Link href="/preview/strategies" data-active="true">策略广场</Link>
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

        <section className="pvs-head">
          <div>
            <p className="pv-kicker">Strategy Index / 2026-11-28</p>
            <h1 className="pvs-display">
              <span>选对带单员，</span>
              <span>剩下交给<em>执行</em>。</span>
            </h1>
            <p className="pv-lede">
              全部策略共用同一套执行口径：限价 IOC、0.5% 保护价、逐币种 tick 对齐。
              你负责挑人，<b>成交质量由我们负责</b>。
            </p>
          </div>
          <div className="pvs-index" aria-label="策略概览">
            <div className="pvs-index-row"><span>注册策略</span><b>128</b></div>
            <div className="pvs-index-row"><span>正在运行</span><b>24</b></div>
            <div className="pvs-index-row"><span>本月新增</span><b>08</b></div>
            <div className="pvs-index-row"><span>平均跟单延迟</span><b>86<em>ms</em></b></div>
          </div>
        </section>

        <section className="pvs-bar" aria-label="筛选">
          <div className="pvs-group">
            <span>交易所</span>
            <button className="pvs-chip" type="button" data-on="true">全部</button>
            <button className="pvs-chip" type="button">Gate</button>
            <button className="pvs-chip" type="button">Binance</button>
            <button className="pvs-chip" type="button">OKX</button>
            <button className="pvs-chip" type="button">Bybit</button>
          </div>
          <div className="pvs-group">
            <span>风格</span>
            <button className="pvs-chip" type="button" data-on="true">全部</button>
            <button className="pvs-chip" type="button">趋势</button>
            <button className="pvs-chip" type="button">套利</button>
            <button className="pvs-chip" type="button">高频</button>
          </div>
          <span className="pvs-count">24 个在跑 · 按 30D ROI 排序 ↓</span>
        </section>

        <section className="pvs-grid" aria-label="策略列表">
          {strategies.map((s) => (
            <article className="pvs-card" key={s.name}>
              <div className="pvs-card-top">
                <span className="pvs-mark">{s.mark}</span>
                <div className="pvs-id">
                  <b>{s.name}{s.hot && <i>精选</i>}</b>
                  <small>{s.meta}</small>
                </div>
                <span className="pvs-risk" data-risk={s.risk}>{s.risk}风险</span>
              </div>

              <div className="pvs-card-main">
                <div className="pvs-roi">
                  <small>30D ROI</small>
                  <b>{s.roi}</b>
                </div>
                <svg className="pvs-spark" viewBox="0 0 120 44" preserveAspectRatio="none" aria-hidden="true">
                  <polygon points={`2,44 ${sparkPoints(s.spark)} 118,44`} fill="rgba(255,77,28,0.08)" />
                  <polyline
                    points={sparkPoints(s.spark)}
                    fill="none"
                    stroke="#ff4d1c"
                    strokeWidth="1.4"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                </svg>
              </div>

              <div className="pvs-card-stats">
                <div><small>最大回撤</small><b>{s.dd}</b></div>
                <div><small>胜率</small><b>{s.win}</b></div>
                <div><small>跟单人数</small><b>{s.followers}</b></div>
              </div>

              <div className="pvs-card-foot">
                <span className="pvs-fee">订阅 <b>{s.fee}</b> USDT / 月</span>
                <Link className="pvs-link" href="/preview/strategies">查看策略 →</Link>
              </div>
            </article>
          ))}
        </section>

        <section className="pvs-rule" aria-label="执行规则">
          <div className="pvs-rule-item">
            <small>Execution</small>
            <b>限价 IOC + 0.5% 保护价</b>
            <p>逐币种 tick 对齐，超出保护价的订单直接拒单，不追价。</p>
          </div>
          <div className="pvs-rule-item">
            <small>Risk</small>
            <b>单策略仓位上限 25%</b>
            <p>信号到达后先过风控再下单，保护价外零成交。</p>
          </div>
          <div className="pvs-rule-item">
            <small>Custody</small>
            <b>资金不离开你的账户</b>
            <p>子账户直连交易所，跟单只是一次次受控的下单请求。</p>
          </div>
        </section>

        <footer className="pv-foot">
          <span><b>OMNI/ALPHA</b> · 六家交易所 · 零抽成</span>
          <span className="pv-sample">DESIGN SAMPLE A · STRATEGIES</span>
          <span>© 2026 OmniAlpha</span>
        </footer>
      </div>
      <CompareBar current="A" sub="strategies" />
    </main>
  );
}
