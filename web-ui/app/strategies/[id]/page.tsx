"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import FollowModal from "@/components/FollowModal";

type LiveMetrics = {
  unrealized_pnl_usdt: number;
  notional_usdt: number;
  margin_usdt: number | null;
  roi_pct: number | null;
  roi_basis: "margin" | "notional" | null;
  positions_count: number;
  source: "gate" | "binance" | null;
  as_of: number | null;
  stale: boolean;
};

type Detail = {
  id: number;
  exchange?: string;
  display_name: string;
  style: string;
  risk_rating: string;
  status: string;
  roi_7d: number;
  roi_30d: number;
  roi_90d: number;
  roi_all: number;
  sparkline?: { date: string; value: number }[];
  roi_source?: "profit_chart" | "leader_detail" | "none";
  win_rate_all: number;
  max_drawdown: number;
  trading_days: number;
  followers: number;
  profile_state: { is_stale: boolean; placeholder: boolean };
  positions: Position[];
  positions_source?: "live" | "baseline" | "replay";
  recent_orders: Order[];
  closed_trades?: ClosedTrade[];
  live_metrics?: LiveMetrics | null;
  source?: string;
  hide_position?: boolean | null;
  follow_enabled?: boolean;
  description?: string | null;
};

type Position = {
  symbol: string;
  side: string;
  qty: number | null;
  entry_price: number | null;
  mark_price: number | null;
  unrealized_pnl: number | null;
  notional_usdt?: number | null;
  leverage?: number | null;
  margin_usdt?: number | null;
};

type Order = {
  id: number;
  action: string;
  qty: number | null;
  status: string;
  executed_at?: string | null;
  symbol?: string | null;
  side?: string | null;
  price?: number | null;
  pnl?: number | null;
};

/** 已平仓记录（Gate close_position 接口采集）：真实方向/已实现盈亏/开平仓均价。 */
type ClosedTrade = {
  id: number;
  symbol: string;
  side: string;
  action: string;
  qty: number | null;
  entry_price: number | null;
  close_price: number | null;
  price?: number | null;
  pnl: number | null;
  profit_rate: number | null;
  leverage: number | null;
  opened_at: string | null;
  executed_at: string | null;
};

const STYLE_LABEL: Record<string, string> = { trend: "趋势", range: "震荡", momentum: "动量" };
const STYLE_TAG: Record<string, string> = { trend: "tag-trend", range: "tag-range", momentum: "tag-momentum" };

const ACTION_TAG: Record<string, { cls: string; label: string }> = {
  open: { cls: "act-open", label: "开仓" },
  add: { cls: "act-add", label: "加仓" },
  reduce: { cls: "act-reduce", label: "减仓" },
  close: { cls: "act-close", label: "平仓" },
};

function fmt(n: number) {
  return n.toLocaleString("en-US");
}

function fmtNum(n: number, digits = 2) {
  return n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function fmtPrice(n?: number | null) {
  if (n == null) return "—";
  return n.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

function fmtTime(iso?: string | null) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const p = (x: number) => String(x).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 同步时间：精确到秒（交易终端口径）。 */
function fmtSync(iso?: string | null) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const p = (x: number) => String(x).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 年化夏普比率：日收益 = 累计净值逐日差分，√365 年化；样本不足或零波动返回 null。 */
function calcSharpe(pts: EquityPoint[]): number | null {
  if (pts.length < 3) return null;
  const rs: number[] = [];
  for (let i = 1; i < pts.length; i++) rs.push(pts[i].value - pts[i - 1].value);
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const std = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length);
  if (std <= 1e-12) return null;
  return (mean / std) * Math.sqrt(365);
}

const DONUT_COLORS = ["#ff4d1c", "#86e3b5", "#e8b45a", "#64748b", "#ff8a5c", "#c9b6ff", "#8fb8ff"];

/** 持仓分布环图：一眼看出仓位集中度（对齐参考设计）。 */
function PositionDonut({ positions }: { positions: Array<{ symbol: string; notional_usdt?: number | null }> }) {
  const rows = positions
    .filter((p) => (p.notional_usdt ?? 0) > 0)
    .sort((a, b) => (b.notional_usdt ?? 0) - (a.notional_usdt ?? 0));
  if (rows.length === 0) return null;
  const total = rows.reduce((s, p) => s + (p.notional_usdt ?? 0), 0);
  const R = 34;
  const C = 2 * Math.PI * R;
  let offset = 0;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 18, flexWrap: "wrap", padding: "4px 0 14px" }}>
      <svg width={88} height={88} viewBox="0 0 88 88" style={{ flexShrink: 0 }}>
        <circle cx={44} cy={44} r={R} fill="none" style={{ stroke: "var(--rule-soft)" }} strokeWidth={11} />
        {rows.map((p, i) => {
          const frac = (p.notional_usdt ?? 0) / total;
          const el = (
            <circle
              key={p.symbol}
              cx={44} cy={44} r={R} fill="none"
              stroke={DONUT_COLORS[i % DONUT_COLORS.length]}
              strokeWidth={11}
              strokeDasharray={`${frac * C} ${C}`}
              strokeDashoffset={-offset * C}
              transform="rotate(-90 44 44)"
            />
          );
          offset += frac;
          return el;
        })}
      </svg>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {rows.map((p, i) => (
          <div key={p.symbol} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11.5 }}>
            <span style={{ width: 7, height: 7, borderRadius: 0, background: DONUT_COLORS[i % DONUT_COLORS.length], display: "inline-block" }} />
            <span style={{ fontWeight: 500, fontFamily: "var(--font-geist-mono)", fontSize: 11 }}>{p.symbol}</span>
            <span style={{ color: "var(--muted)", fontFamily: "var(--font-geist-mono)", fontSize: 10.5 }}>
              {(((p.notional_usdt ?? 0) / total) * 100).toFixed(0)}% · {fmtNum(p.notional_usdt ?? 0)} U
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

type EquityPoint = { date: string; value: number };
type EquityData = { points: EquityPoint[]; ranges: Record<string, EquityPoint[]>; total_points: number };

const RANGE_TABS: Array<[string, string]> = [
  ["7d", "7 天"],
  ["30d", "30 天"],
  ["90d", "90 天"],
  ["all", "历史"],
];

/** 收益曲线图（SVG 折线 + 渐变填充 + 时间范围 Tab，对齐设计稿 tab-btn 胶囊）。 */
function EquityChart({ data }: { data: EquityData }) {
  const [range, setRange] = useState("30d");
  const pts = data.ranges[range] ?? [];
  const W = 800;
  const H = 240;
  const PAD = { l: 46, r: 14, t: 18, b: 28 };

  if (pts.length < 2) {
    return <div style={{ color: "var(--muted)", fontSize: 13, padding: "24px 0" }}>暂无收益数据</div>;
  }

  const values = pts.map((p) => p.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = Math.max(max - min, 1e-6);
  const innerW = W - PAD.l - PAD.r;
  const innerH = H - PAD.t - PAD.b;
  const x = (i: number) => PAD.l + (i / (pts.length - 1)) * innerW;
  const y = (v: number) => PAD.t + innerH - ((v - min) / span) * innerH;
  const path = pts.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ");
  const area = `${path} L${x(pts.length - 1).toFixed(1)},${(PAD.t + innerH).toFixed(1)} L${x(0).toFixed(1)},${(PAD.t + innerH).toFixed(1)} Z`;
  const last = pts[pts.length - 1];
  const positive = last.value >= 0;
  const color = positive ? "var(--success)" : "var(--danger)";
  const gid = `eq-grad-${range}`;

  return (
    <div style={{ color }}>
      <div style={{ display: "flex", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
        {RANGE_TABS.map(([key, label]) => (
          <button
            key={key}
            onClick={() => setRange(key)}
            style={{
              padding: "6px 13px", borderRadius: 0, fontSize: 11, cursor: "pointer",
              border: range === key ? "1px solid var(--fg)" : "1px solid var(--rule)",
              background: range === key ? "var(--fg)" : "transparent",
              color: range === key ? "var(--bg)" : "var(--muted)",
              fontWeight: range === key ? 500 : 400,
              fontFamily: "var(--font-geist-mono)",
              letterSpacing: "0.04em",
            }}
          >
            {label}
          </button>
        ))}
        <div style={{ marginLeft: "auto", fontSize: 12, color: "var(--muted)", alignSelf: "center" }}>
          区间收益 <strong style={{ color, fontSize: 15 }}>{last.value >= 0 ? "+" : ""}{last.value.toFixed(1)}%</strong>
        </div>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", display: "block" }}>
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.32" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0, 0.25, 0.5, 0.75, 1].map((t) => {
          const gy = PAD.t + innerH * t;
          return <line key={t} x1={PAD.l} x2={W - PAD.r} y1={gy} y2={gy} style={{ stroke: "var(--rule)" }} strokeWidth="1" strokeDasharray="3 4" />;
        })}
        <path d={area} fill={`url(#${gid})`} />
        <path d={path} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" filter="drop-shadow(0 0 8px color-mix(in srgb, currentColor 40%, transparent))" />
        {pts.map((p, i) => (
          <circle key={i} cx={x(i)} cy={y(p.value)} r="2.2" fill="currentColor" />
        ))}
        {[0, 0.25, 0.5, 0.75, 1].map((t) => {
          const v = min + span * (1 - t);
          return (
            <text key={t} x={PAD.l - 8} y={PAD.t + innerH * t + 4} textAnchor="end" fontSize="10" style={{ fill: "var(--muted)" }}>
              {v >= 0 ? "+" : ""}{v.toFixed(0)}%
            </text>
          );
        })}
        <text x={x(0)} y={H - 8} fontSize="10" style={{ fill: "var(--muted)" }}>{pts[0].date.slice(5)}</text>
        <text x={x(pts.length - 1)} y={H - 8} textAnchor="end" fontSize="10" style={{ fill: "var(--muted)" }}>{last.date.slice(5)}</text>
      </svg>
    </div>
  );
}

/** M2 T2.10 策略详情（对齐设计稿）：面包屑 + hero 大卡（5 项大数字 meta + 大按钮 + 已绑定交易所）+
 *  持仓卡片化 pos-card + 交易表 7 列（action-tag 四色）+ 交易记录分页 + 跟单弹窗高级字段。
 *  保留现有 /v1/strategies/{id} 与 /equity API、风控确认与一键跟单逻辑。 */
export default function StrategyDetailPage() {
  const params = useParams<{ id: string }>();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [equity, setEquity] = useState<EquityData | null>(null);
  const [err, setErr] = useState("");
  // 交易记录分页
  const [orderPage, setOrderPage] = useState(1);
  const ORDER_PAGE_SIZE = 10;
  // ★ 首屏账户快照 + 内容分栏（对齐专业交易终端：持仓/历史仓位/近期操作）
  const [tab, setTab] = useState<"positions" | "closed" | "orders">("positions");
  // ★ 一键跟单（弹窗逻辑抽到共享 FollowModal，与策略广场完全一致）
  const [followOpen, setFollowOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    const loadDetail = (silent = false) => {
      apiFetch<Detail>(`/v1/strategies/${params.id}`)
        .then((d) => {
          if (alive) setDetail(d);
        })
        .catch((e) => {
          if (alive && !silent) setErr(e instanceof Error ? e.message : "加载失败");
        });
    };
    loadDetail();
    apiFetch<EquityData>(`/v1/strategies/${params.id}/equity`)
      .then((d) => {
        if (alive) setEquity(d);
      })
      .catch(() => {
        if (alive) setEquity(null);
      });
    // ★ 详情页静默轮询：实时持仓/盈亏/历史仓位每 10s 自动刷新（页面不可见时暂停）
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") loadDetail(true);
    }, 10_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [params.id]);

  // ★ 已平仓记录优先（close_position 接口：真实方向/已实现盈亏/开平仓均价），
  //   无数据回退信号重放（无价格无盈亏的旧数据源）
  const closedTrades = detail?.closed_trades ?? [];
  const signalOrders = detail?.recent_orders ?? [];
  // 当前 Tab 对应的列表（持仓 Tab 不使用）
  const activeList = tab === "closed" ? closedTrades : signalOrders;
  const totalOrderPages = Math.max(1, Math.ceil(activeList.length / ORDER_PAGE_SIZE));
  const pageOrders = activeList.slice((orderPage - 1) * ORDER_PAGE_SIZE, orderPage * ORDER_PAGE_SIZE);

  // ★ 账户快照聚合（仅实时持仓口径有名义/保证金，其余显示「—」，不臆造）
  const posNotional = (detail?.positions ?? []).reduce((s, p) => s + (p.notional_usdt ?? 0), 0);
  const posMargin = (detail?.positions ?? []).reduce(
    (s, p) => s + (p.margin_usdt ?? (p.notional_usdt && p.leverage ? p.notional_usdt / p.leverage : 0)),
    0,
  );
  const posPnl = (detail?.positions ?? []).reduce((s, p) => s + (p.unrealized_pnl ?? 0), 0);
  const hasPosMetrics = (detail?.positions.length ?? 0) > 0 && posNotional > 0;
  const actualLeverage = posMargin > 0 ? posNotional / posMargin : null;
  const lastSync = [...signalOrders, ...closedTrades]
    .map((x) => x.executed_at)
    .filter((x): x is string => Boolean(x))
    .sort()
    .pop();

  // ★ 7/30 天已实现盈亏（从已平仓记录按时间聚合，绝对额口径）
  const nowMs = Date.now();
  const pnlWithin = (days: number) =>
    closedTrades.reduce((s, t) => {
      const ts = t.executed_at ? new Date(t.executed_at).getTime() : NaN;
      return Number.isFinite(ts) && nowMs - ts <= days * 86_400_000 ? s + (t.pnl ?? 0) : s;
    }, 0);
  const pnl7 = pnlWithin(7);
  const pnl30 = pnlWithin(30);
  const hasClosedPnl = closedTrades.some((t) => t.pnl != null);
  // ★ 年化夏普（从全期日净值序列计算）
  const sharpe = calcSharpe(equity?.ranges.all ?? []);

  if (err) {
    return (
      <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", position: "relative" }}>
        <div className="aurora" />
        <div className="error-box">{err}</div>
      </main>
    );
  }
  if (!detail) {
    return (
      <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", position: "relative" }}>
        <div className="aurora" />
        <div style={{ color: "var(--muted)" }}>加载中…</div>
      </main>
    );
  }

  const listed = detail.status === "listed";
  // ★ 阀门上移后台管理员（2026-08-24）：能否跟单由后台 follow_enabled 显式控制，
  //   不再由 hide_position 隐式推导。隐藏仓位仅作后台数据标记（展示型信号源）。
  const followDisabled = detail.follow_enabled === false;
  // 展示型信号源（模式A+隐藏，公开渠道无方向数据，后端安全拦截并友好提示）
  const displayOnly = detail.hide_position === true && detail.source !== "B";
  const desc =
    detail.description?.trim()
      ? detail.description
      : `${STYLE_LABEL[detail.style] ?? detail.style}策略，全市场信号实时跟随、自动执行。` +
        `已运行 ${detail.trading_days} 天，累计胜率 ${detail.win_rate_all.toFixed(1)}%，` +
        `历史最大回撤 ${detail.max_drawdown.toFixed(1)}%，开平仓秒级同步。`;
  const tabDefs = [
    { key: "positions" as const, label: "当前持仓", count: detail.positions.length },
    { key: "closed" as const, label: "历史仓位", count: closedTrades.length },
    { key: "orders" as const, label: "近期操作", count: signalOrders.length },
  ];
  // 账户快照卡片（实时口径缺失时显示「—」，不臆造数据）
  const lm = detail?.live_metrics ?? null;
  const liveRoi = lm?.roi_pct ?? null;
  const accountCards = [
    { label: "持仓总价值", value: hasPosMetrics ? `${fmtNum(posNotional)} U` : "—", color: undefined },
    { label: "保证金余额", value: hasPosMetrics && posMargin > 0 ? `${fmtNum(posMargin)} U` : "—", color: undefined },
    { label: "实际杠杆", value: actualLeverage != null ? `${actualLeverage.toFixed(2)}×` : "—", color: undefined },
    {
      label: "当前浮盈亏",
      value: hasPosMetrics ? `${posPnl >= 0 ? "+" : ""}${fmtNum(posPnl)} U` : "—",
      color: hasPosMetrics ? (posPnl >= 0 ? "var(--success)" : "var(--danger)") : "var(--muted)",
    },
    {
      // ★ 实时收益率：Gate 按保证金口径（含杠杆），币安无保证金按名义价值价格变动率
      label: lm?.roi_basis === "margin" ? "实时收益率（保证金）" : "实时收益率（价格）",
      value: liveRoi != null ? `${liveRoi >= 0 ? "+" : ""}${liveRoi.toFixed(2)}%` : "—",
      color: liveRoi != null ? (liveRoi >= 0 ? "var(--success)" : "var(--danger)") : "var(--muted)",
    },
    {
      label: "7天已实现盈亏",
      value: hasClosedPnl ? `${pnl7 >= 0 ? "+" : ""}${fmtNum(pnl7)} U` : "—",
      color: hasClosedPnl ? (pnl7 >= 0 ? "var(--success)" : "var(--danger)") : "var(--muted)",
    },
    {
      label: "30天已实现盈亏",
      value: hasClosedPnl ? `${pnl30 >= 0 ? "+" : ""}${fmtNum(pnl30)} U` : "—",
      color: hasClosedPnl ? (pnl30 >= 0 ? "var(--success)" : "var(--danger)") : "var(--muted)",
    },
  ];

  return (
    <main style={{ minHeight: "100vh", position: "relative" }}>
      <div className="aurora" />
      <div className="grid-bg" />
      <style>{`
        .saas-poscard { transition: border-color .15s; }
        .saas-poscard:hover { border-color: rgba(255,77,28,.35); }
      `}</style>

      <div className="page-wrap">
        {/* 面包屑 */}
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--muted)", marginBottom: 16 }}>
          <Link href="/strategies" style={{ color: "var(--muted)", textDecoration: "none" }}>策略广场</Link>
          <span style={{ color: "var(--tertiary)", fontFamily: "var(--font-geist-mono)" }}>/</span>
          <span style={{ color: "var(--fg)", fontWeight: 500 }}>{detail.display_name}</span>
        </div>

        {/* ★ T2.11 缓存兜底标注 */}
        {detail.profile_state?.placeholder && (
          <div style={{ background: "rgba(232,180,90,0.1)", border: "1px solid rgba(232,180,90,0.35)", color: "var(--warning)", borderRadius: 0, padding: "10px 14px", fontSize: 12, marginBottom: 12 }}>
            数据同步中，请稍后查看
          </div>
        )}
        {detail.profile_state?.is_stale && (
          <div style={{ background: "rgba(232,180,90,0.1)", border: "1px solid rgba(232,180,90,0.35)", color: "var(--warning)", borderRadius: 0, padding: "10px 14px", fontSize: 12, marginBottom: 12 }}>
            数据更新于昨日（画像同步延迟）· 最新信号仍实时推送，收益率曲线暂缓更新
          </div>
        )}

        {/* hero 大卡：名称 + 风格标签 + 运行中 badge + 描述 + 5 项大数字 meta + 右侧大按钮 + 已绑定交易所 */}
        <div
          style={{
            position: "relative", overflow: "hidden", background: "var(--surface)", border: "1px solid var(--rule)",
            borderRadius: 0, padding: "30px 32px", display: "flex", justifyContent: "space-between", alignItems: "center",
            gap: 24, flexWrap: "wrap", marginBottom: 16,
          }}
        >
          <div style={{ position: "absolute", bottom: -60, right: -60, width: 240, height: 240, borderRadius: "50%", background: "radial-gradient(circle, rgba(255,77,28,0.1), transparent 70%)", pointerEvents: "none" }} />
          <div style={{ position: "relative", zIndex: 1, display: "flex", flexDirection: "column", gap: 12, flex: 1, minWidth: 320 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
              <span style={{ fontSize: 34, fontWeight: 600, letterSpacing: "-0.03em", lineHeight: 1.1 }}>{detail.display_name}</span>
              <span className={`tag ${STYLE_TAG[detail.style] ?? ""}`} style={{ fontSize: 11, padding: "3px 12px" }}>{STYLE_LABEL[detail.style] ?? detail.style}</span>
              {listed ? (
                <span className="badge badge-ok">运行中</span>
              ) : (
                <span className={`badge ${detail.status === "paused" ? "badge-warn" : "badge-muted"}`}>
                  {detail.status === "paused" ? "已暂停" : "已下架"}
                </span>
              )}
            </div>
            <div style={{ color: "var(--muted)", maxWidth: 620, fontSize: 13, lineHeight: 1.85 }}>{desc}</div>
            <div style={{ display: "flex", gap: 32, flexWrap: "wrap", marginTop: 4 }}>
              {[
                { label: "30日收益", value: `${detail.roi_30d >= 0 ? "+" : ""}${detail.roi_30d.toFixed(1)}%`, color: detail.roi_30d >= 0 ? "var(--success)" : "var(--danger)", big: true },
                { label: "7日收益", value: `${detail.roi_7d >= 0 ? "+" : ""}${detail.roi_7d.toFixed(1)}%`, color: detail.roi_7d >= 0 ? "var(--success)" : "var(--danger)", big: true },
                { label: "累计收益", value: `${detail.roi_all >= 0 ? "+" : ""}${detail.roi_all.toFixed(1)}%`, color: detail.roi_all >= 0 ? "var(--success)" : "var(--danger)", big: true },
                { label: "累计胜率", value: `${detail.win_rate_all.toFixed(1)}%`, color: undefined, big: false },
                { label: "跟单人数", value: fmt(detail.followers), color: undefined, big: false },
                { label: "最大回撤", value: `-${detail.max_drawdown.toFixed(1)}%`, color: "var(--warning)", big: false },
                { label: "夏普比率", value: sharpe != null ? sharpe.toFixed(2) : "—", color: undefined, big: false },
              ].map((m) => (
                <div key={m.label}>
                  <div style={{ fontSize: 8.5, color: "var(--tertiary)", textTransform: "uppercase", letterSpacing: "0.14em", fontFamily: "var(--font-geist-mono)" }}>{m.label}</div>
                  <div style={{ fontFamily: "var(--font-geist-mono)", fontSize: m.big ? 26 : 13, fontWeight: 500, color: m.color ?? "var(--fg)", marginTop: 4, fontVariantNumeric: "tabular-nums", letterSpacing: m.big ? "-0.03em" : "0" }}>
                    {m.value}
                  </div>
                </div>
              ))}
            </div>
          </div>
          <div style={{ position: "relative", zIndex: 1, display: "flex", flexDirection: "column", gap: 12, alignItems: "stretch" }}>
            {listed ? (
              followDisabled ? (
                <div style={{
                  height: 48, display: "flex", alignItems: "center", justifyContent: "center", gap: 8,
                  borderRadius: 0, border: "1px dashed var(--border-strong, rgba(148,163,184,0.4))",
                  background: "rgba(148,163,184,0.06)", color: "var(--secondary)", fontSize: 15, fontWeight: 600,
                }}>
                  暂未开放跟单 · 敬请期待
                </div>
              ) : (
                <button className="btn btn-primary" style={{ height: 48, padding: "0 32px", fontSize: 16, fontWeight: 600 }} onClick={() => setFollowOpen(true)}>
                  开启跟单
                </button>
              )
            ) : (
              <button className="btn btn-secondary" style={{ height: 48, padding: "0 32px", fontSize: 16, opacity: 0.5, cursor: "not-allowed" }} disabled>
                已停止跟单
              </button>
            )}
            <span style={{ fontSize: 10, color: "var(--tertiary)", textAlign: "center" }}>
              {displayOnly
                ? "展示型信号源：可查看历史业绩与画像 · 实时跟单入口以实际开通为准"
                : "信号源由平台审核上架 · 管理员确认开放后即可跟单"}
            </span>
          </div>
        </div>

        {/* ★ 账户实时快照（4 卡）：先回答“他现在拿多大仓、浮盈多少” */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(260px, 100%), 1fr))", gap: 12, marginBottom: 8 }}>
          {accountCards.map((c) => (
            <div key={c.label} style={{ background: "var(--surface)", border: "1px solid var(--rule)", borderRadius: 0, padding: "18px 20px" }}>
              <div style={{ fontSize: 8.5, color: "var(--tertiary)", textTransform: "uppercase", letterSpacing: "0.14em", fontFamily: "var(--font-geist-mono)" }}>{c.label}</div>
              <div style={{ fontFamily: "var(--font-geist-mono)", fontSize: 24, fontWeight: 500, color: c.color ?? "var(--fg)", marginTop: 6, fontVariantNumeric: "tabular-nums", letterSpacing: "-0.03em" }}>
                {c.value}
              </div>
            </div>
          ))}
        </div>
        <div style={{ fontSize: 11, color: "var(--tertiary)", marginBottom: 16 }}>
          浮盈亏按最新标记价估算，未计手续费与资金费；实际杠杆 = 持仓总价值 ÷ 保证金余额；
          实时收益率：Gate 按保证金口径（含杠杆），币安公开数据无保证金时按名义价值的持仓价格变动率。
          {lm?.stale && <span style={{ color: "var(--warning, #f59e0b)" }}> 实时数据已延迟。</span>}
        </div>

        {/* ★ 分栏 Tab + 数据状态/最后同步 */}
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
          {tabDefs.map((t) => (
            <button
              key={t.key}
              onClick={() => { setTab(t.key); setOrderPage(1); }}
              style={{
                padding: "7px 15px", borderRadius: 0, fontSize: 11.5, cursor: "pointer",
                border: tab === t.key ? "1px solid var(--fg)" : "1px solid var(--rule)",
                background: tab === t.key ? "var(--fg)" : "transparent",
                color: tab === t.key ? "var(--bg)" : "var(--muted)",
                fontWeight: tab === t.key ? 600 : 400, fontFamily: "inherit",
                display: "inline-flex", alignItems: "center", gap: 8,
              }}
            >
              {t.label}
              <span style={{
                fontSize: 9.5, fontFamily: "var(--font-geist-mono)", padding: "1px 7px", borderRadius: 0,
                background: tab === t.key ? "rgba(11,10,8,0.14)" : "var(--bg)",
                color: tab === t.key ? "var(--bg)" : "var(--tertiary)",
              }}>{t.count}</span>
            </button>
          ))}
          <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--muted)" }}>
            {detail.profile_state?.is_stale || detail.profile_state?.placeholder ? (
              <span className="badge badge-warn" style={{ fontSize: 10 }}>数据延迟</span>
            ) : (
              <span className="badge badge-ok" style={{ fontSize: 10 }}>数据正常</span>
            )}
            <span>最后同步 {lastSync ? fmtSync(lastSync) : detail.positions_source === "live" ? "实时" : "—"}</span>
          </span>
        </div>

        {/* 收益曲线 */}
        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-hdr">
            <div className="panel-title"><span className="sec-dot" />收益曲线</div>
            <span className="panel-sub">EQUITY · 每日画像快照</span>
          </div>
          {equity ? (
            <EquityChart data={equity} />
          ) : (
            <div style={{ color: "var(--muted)", fontSize: 13, padding: "24px 0" }}>收益数据加载中…</div>
          )}
        </div>

        {/* 当前持仓（Tab：positions） */}
        {tab === "positions" && (
        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-hdr">
            <div className="panel-title">
              <span className="sec-dot" />带单员实时持仓
              <span className="badge badge-muted" style={{ fontSize: 10 }}>{detail.positions.length}</span>
            </div>
            <span className="panel-sub">
              {detail.positions_source === "live"
                ? "与交易所同步 · 非你的跟单仓位"
                : detail.positions_source === "baseline"
                  ? "仓位分布（约 30 分钟更新）"
                  : "信号推算持仓"}
            </span>
          </div>
          {detail.positions_source === "live" && detail.positions.length > 1 ? <PositionDonut positions={detail.positions} /> : null}
          {detail.positions.length === 0 ? (
            <div style={{ color: "var(--muted)", fontSize: 13, padding: "16px 0" }}>数据同步中，请稍后查看</div>
          ) : (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: 16 }}>
              {detail.positions.map((p, i) => (
                <div key={i} className="saas-poscard" style={{ border: "1px solid var(--rule)", borderRadius: 0, padding: "16px 18px", background: "var(--bg)", display: "flex", flexDirection: "column", gap: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10 }}>
                    <span style={{ display: "flex", alignItems: "center", gap: 9, flexWrap: "wrap" }}>
                      <span style={{ fontFamily: "var(--font-geist-mono)", fontWeight: 500, fontSize: 13 }}>{p.symbol}</span>
                      <span
                        style={{
                          fontFamily: "var(--font-geist-mono)", fontSize: 9.5, fontWeight: 500, padding: "1px 7px", borderRadius: 0,
                          letterSpacing: "0.06em",
                          color: p.side === "long" ? "var(--success)" : "var(--danger)",
                          background: p.side === "long" ? "rgba(134,227,181,0.12)" : "rgba(255,106,77,0.12)",
                        }}
                      >
                        {p.side === "long" ? "做多" : "做空"}
                      </span>
                      <span style={{ fontFamily: "var(--font-geist-mono)", fontSize: 9.5, color: "var(--tertiary)" }}>
                        {p.leverage != null ? `${p.leverage}×` : "—"}
                      </span>
                    </span>
                    <span style={{ textAlign: "right" }}>
                      <span style={{ display: "block", fontSize: 8, color: "var(--tertiary)", textTransform: "uppercase", letterSpacing: "0.12em", fontFamily: "var(--font-geist-mono)", marginBottom: 3 }}>未实现盈亏</span>
                      <span style={{ fontFamily: "var(--font-geist-mono)", fontSize: 13.5, fontWeight: 500, color: p.unrealized_pnl == null ? "var(--muted)" : p.unrealized_pnl >= 0 ? "var(--success)" : "var(--danger)" }}>
                        {p.unrealized_pnl == null ? "—" : `${p.unrealized_pnl >= 0 ? "+" : ""}${fmtNum(p.unrealized_pnl)} U`}
                      </span>
                    </span>
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(96px, 1fr))", gap: "10px 14px", paddingTop: 10, borderTop: "1px solid var(--rule-soft)" }}>
                    {[
                      detail.positions_source === "live"
                        ? ["数量", p.qty != null ? fmtNum(p.qty, 4) : "—"]
                        : ["仓位占比", p.qty != null ? `${p.qty}%` : "—"],
                      ["开仓价", fmtPrice(p.entry_price)],
                      ["标记价", fmtPrice(p.mark_price)],
                    ].map(([k, v]) => (
                      <div key={k}>
                        <div style={{ fontSize: 8, color: "var(--tertiary)", textTransform: "uppercase", letterSpacing: "0.12em", fontFamily: "var(--font-geist-mono)" }}>{k}</div>
                        <div style={{ fontFamily: "var(--font-geist-mono)", fontSize: 11.5, fontWeight: 500, marginTop: 3 }}>{v}</div>
                      </div>
                    ))}
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap", paddingTop: 8, borderTop: "1px dashed var(--rule-soft)", fontSize: 10, color: "var(--muted)", fontFamily: "var(--font-geist-mono)" }}>
                    <span>名义 {p.notional_usdt != null ? `${fmtNum(p.notional_usdt)} U` : "—"}</span>
                    <span>保证金 {p.margin_usdt != null ? `${fmtNum(p.margin_usdt)} U` : "—"}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        )}

        {/* 历史仓位 / 近期操作（Tab） */}
        {tab !== "positions" && (
        <div className="panel">
          <div className="panel-hdr">
            <div className="panel-title">
              <span className="sec-dot" />{tab === "closed" ? "历史仓位" : "近期操作"}
              <span className="badge badge-muted" style={{ fontSize: 10 }}>{activeList.length}</span>
            </div>
            <span className="panel-sub">{tab === "closed" ? "已平仓记录 · 含真实方向与已实现盈亏" : "动作含开仓/加仓/减仓/平仓"}</span>
          </div>
          <div style={{ overflowX: "auto" }}>
            {tab === "closed" ? (
              <table className="ftx-table" style={{ minWidth: 860 }}>
                <thead>
                  <tr>
                    <th>平仓时间</th><th>币对</th><th>方向</th>
                    <th className="num">数量</th><th className="num">开仓均价</th><th className="num">平仓均价</th>
                    <th className="num">收益率</th><th className="num">已实现盈亏</th>
                  </tr>
                </thead>
                <tbody>
                  {pageOrders.length === 0 ? (
                    <tr>
                      <td colSpan={8} style={{ textAlign: "center", color: "var(--muted)", padding: "28px 0" }}>暂无已平仓记录</td>
                    </tr>
                  ) : pageOrders.map((o) => {
                    const t = o as ClosedTrade;
                    return (
                      <tr key={t.id}>
                        <td className="num">{fmtTime(t.executed_at)}</td>
                        <td>{t.symbol ?? "—"}</td>
                        <td style={{ color: t.side === "long" ? "var(--success)" : t.side === "short" ? "var(--danger)" : "var(--muted)", fontWeight: 600 }}>
                          {t.side === "long" ? "做多" : t.side === "short" ? "做空" : "—"}
                        </td>
                        <td className="num">{t.qty != null ? fmtNum(t.qty, t.qty >= 100 ? 0 : 2) : "—"}</td>
                        <td className="num">{fmtPrice(t.entry_price)}</td>
                        <td className="num">{fmtPrice(t.close_price)}</td>
                        <td className="num" style={{ color: t.profit_rate == null ? "var(--muted)" : t.profit_rate >= 0 ? "var(--success)" : "var(--danger)" }}>
                          {t.profit_rate == null ? "—" : `${t.profit_rate >= 0 ? "+" : ""}${fmtNum(t.profit_rate * 100)}%`}
                        </td>
                        <td className="num" style={{ color: t.pnl == null ? "var(--muted)" : t.pnl >= 0 ? "var(--success)" : "var(--danger)" }}>
                          {t.pnl == null ? "—" : `${t.pnl >= 0 ? "+" : ""}${fmtNum(t.pnl)}`}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : (
              <table className="ftx-table" style={{ minWidth: 760 }}>
                <thead>
                  <tr>
                    <th>时间</th><th>币对</th><th>动作</th><th>方向</th>
                    <th className="num">仓位占比</th><th className="num">价格</th><th className="num">盈亏</th>
                  </tr>
                </thead>
                <tbody>
                  {pageOrders.length === 0 ? (
                    <tr>
                      <td colSpan={7} style={{ textAlign: "center", color: "var(--muted)", padding: "28px 0" }}>数据同步中，请稍后查看</td>
                    </tr>
                  ) : (
                    pageOrders.map((o) => {
                      const act = ACTION_TAG[o.action];
                      return (
                        <tr key={o.id}>
                          <td className="num">{fmtTime(o.executed_at)}</td>
                          <td>{o.symbol ?? "—"}</td>
                          <td>
                            <span className={`action-tag ${act?.cls ?? ""}`}>{act?.label ?? o.action}</span>
                          </td>
                          <td style={{ color: o.side === "long" ? "var(--success)" : o.side === "short" ? "var(--danger)" : "var(--muted)" }}>
                            {o.side === "long" ? "多" : o.side === "short" ? "空" : "—"}
                          </td>
                          <td className="num">{o.qty != null ? `${o.qty}%` : "—"}</td>
                          <td className="num">{fmtPrice(o.price)}</td>
                          <td className="num" style={{ color: o.pnl == null ? "var(--muted)" : o.pnl >= 0 ? "var(--success)" : "var(--danger)" }}>
                            {o.pnl == null ? "—" : `${o.pnl >= 0 ? "+" : ""}${fmtNum(o.pnl)}`}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            )}
          </div>
          {activeList.length > ORDER_PAGE_SIZE && (
            <div className="pagination" style={{ justifyContent: "center", marginTop: 16 }}>
              <button className="page-btn" disabled={orderPage <= 1} onClick={() => setOrderPage(orderPage - 1)}>‹</button>
              {Array.from({ length: totalOrderPages }, (_, i) => i + 1).map((n) => (
                <button key={n} className={`page-btn ${n === orderPage ? "active" : ""}`} onClick={() => setOrderPage(n)}>{n}</button>
              ))}
              <button className="page-btn" disabled={orderPage >= totalOrderPages} onClick={() => setOrderPage(orderPage + 1)}>›</button>
            </div>
          )}
        </div>
        )}
      </div>

      {/* ★ 跟单弹窗（与策略广场共用 FollowModal，设置完全一致） */}
      <FollowModal
        strategy={followOpen && detail ? { id: detail.id, display_name: detail.display_name, style: detail.style, max_drawdown: detail.max_drawdown, exchange: detail.exchange } : null}
        onClose={() => setFollowOpen(false)}
      />
    </main>
  );
}
