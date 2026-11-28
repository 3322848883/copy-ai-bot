"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { Sparkline } from "@/components/Sparkline";
import FollowModal from "@/components/FollowModal";

type SparkPoint = { date: string; value: number };

type Strategy = {
  id: number;
  exchange: string;
  display_name: string;
  style: string;
  risk_rating: string;
  status: string;
  roi_7d: number;
  roi_30d: number;
  roi_90d: number;
  roi_all: number;
  sparkline?: SparkPoint[];
  roi_source?: "profit_chart" | "leader_detail" | "none";
  win_rate_all: number;
  max_drawdown: number;
  trading_days: number;
  followers: number;
  source?: string;
  hide_position?: boolean | null;
  follow_enabled?: boolean;
  live_metrics?: {
    unrealized_pnl_usdt: number;
    roi_pct: number | null;
    roi_basis: "margin" | "notional" | null;
    positions_count: number;
    stale: boolean;
  } | null;
};

const STYLE_LABEL: Record<string, string> = { trend: "趋势", range: "震荡", momentum: "动量" };
const STYLE_TAG: Record<string, string> = { trend: "tag-trend", range: "tag-range", momentum: "tag-momentum" };
const RISK_SHORT: Record<string, string> = { low: "低", mid: "中", high: "高" };
const RISK_COLOR: Record<string, string> = { low: "var(--success)", mid: "var(--warning)", high: "var(--danger)" };

const STYLE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "", label: "全部" },
  { value: "trend", label: "趋势" },
  { value: "range", label: "震荡" },
  { value: "momentum", label: "动量" },
];
const RISK_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "", label: "全部" },
  { value: "low", label: "低" },
  { value: "mid", label: "中" },
  { value: "high", label: "高" },
];
const SORT_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "followers", label: "跟单人数" },
  { value: "roi_7d", label: "7日收益" },
  { value: "roi_30d", label: "30日收益" },
  { value: "roi_all", label: "累计收益" },
  { value: "win_rate_all", label: "累计胜率" },
];

function fmt(n: number) {
  return n.toLocaleString("en-US");
}

/** 页码式分页：1 … 当前±1 … N（总页数 ≤7 时全显）。 */
function pageNumbers(current: number, total: number): Array<number | "…"> {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const out: Array<number | "…"> = [1];
  if (current > 3) out.push("…");
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  for (let i = start; i <= end; i++) out.push(i);
  if (current < total - 2) out.push("…");
  out.push(total);
  return out;
}

/** M2 T2.9 策略广场（对齐设计稿）：页眉 eyebrow + chip 胶囊筛选 + 卡片迷你 spark +
 *  底部信息行（跟单人数/7日收益 + 开启跟单/查看详情）+ 页码式分页 + 一键跟单（M6 模拟盘）。 */
export default function StrategiesPage() {
  const [items, setItems] = useState<Strategy[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [style, setStyle] = useState("");
  const [risk, setRisk] = useState("");
  const [sort, setSort] = useState("followers");
  const [err, setErr] = useState("");
  const [creating, setCreating] = useState<Strategy | null>(null);
  const [page, setPage] = useState(1);
  const PAGE_SIZE = 12;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  useEffect(() => {
    setLoading(true);
    const params = new URLSearchParams();
    if (style) params.set("style", style);
    if (risk) params.set("risk_rating", risk);
    params.set("sort", sort);
    params.set("page", String(page));
    params.set("size", String(PAGE_SIZE));
    apiFetch<{ items: Strategy[]; total: number }>(`/v1/strategies?${params}`)
      .then((r) => {
        setItems(r.items);
        setTotal(r.total);
      })
      .catch((e) => setErr(e instanceof Error ? e.message : "加载失败"))
      .finally(() => setLoading(false));
  }, [style, risk, sort, page]);

  function pickSort(v: string) {
    setSort(v);
    setPage(1);
  }

  return (
    <main style={{ minHeight: "100vh", position: "relative" }}>
      <div className="aurora" />
      <div className="grid-bg" />
      <div className="page-wrap">
        {/* 页头（设计稿：eyebrow + 28px 标题） */}
        <div className="page-hdr">
          <div>
            <div className="page-eyebrow">STRATEGY PLAZA · 策略广场</div>
            <h1 className="page-title">
              策略广场<small>精选聚合策略 · 数据实时同步</small>
            </h1>
          </div>
        </div>

        {/* chip 胶囊筛选条（风格 / 风险 / 排序，替换原 select） */}
        <div className="filter-bar">
          <span className="fb-label">风格</span>
          {STYLE_OPTIONS.map((o) => (
            <button
              key={`s-${o.value}`}
              className={`chip ${style === o.value ? "active" : ""}`}
              onClick={() => { setStyle(o.value); setPage(1); }}
            >
              {o.label}
            </button>
          ))}
          <div className="filter-sep" />
          <span className="fb-label">风险</span>
          {RISK_OPTIONS.map((o) => (
            <button
              key={`r-${o.value}`}
              className={`chip ${risk === o.value ? "active" : ""}`}
              onClick={() => { setRisk(o.value); setPage(1); }}
              style={o.value === "high" && risk === "high" ? { background: "rgba(255,106,77,0.12)", borderColor: "rgba(255,106,77,0.5)", color: "#ff8a70" } : undefined}
            >
              {o.label}
            </button>
          ))}
          <div className="filter-sep" />
          <span className="fb-label">排序</span>
          {SORT_OPTIONS.map((o) => (
            <button
              key={`o-${o.value}`}
              className={`chip ${sort === o.value ? "active" : ""}`}
              onClick={() => pickSort(o.value)}
            >
              {o.label}
            </button>
          ))}
          <span style={{ marginLeft: "auto", fontSize: 12, color: "var(--muted)", fontFamily: "var(--font-geist-mono)" }}>
            共 {total} 个策略
          </span>
        </div>

        {err && <div className="error-box">{err}</div>}

        {loading ? (
          <div style={{ color: "var(--muted)", padding: 40, textAlign: "center" }}>加载中…</div>
        ) : (
          <div className="strat-grid">
            {items.map((s, idx) => {
              const hasRoi = s.roi_source !== "none";
              const sparkVals = (s.sparkline ?? []).map((p) => p.value);
              const roiColor = (v: number) => (!hasRoi ? "var(--muted)" : v >= 0 ? "var(--success)" : "var(--danger)");
              const roiText = (v: number) => (!hasRoi ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`);
              return (
                <Link key={s.id} href={`/strategies/${s.id}`} className="strat-cell">
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                    <div style={{ minWidth: 0 }}>
                      <div className="strat-idx">STRAT · {String((page - 1) * PAGE_SIZE + idx + 1).padStart(2, "0")}</div>
                      <div className="strat-name" style={{ marginTop: 4, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {s.display_name}
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                      {s.followers >= 1000 && <span className="tag tag-trend">热门</span>}
                      <span className={`tag ${STYLE_TAG[s.style] ?? ""}`}>{STYLE_LABEL[s.style] ?? s.style}</span>
                    </div>
                  </div>

                  <div>
                    <div className="strat-idx" style={{ marginBottom: 7 }}>30D RETURN · 30日收益</div>
                    <div className="strat-roi" style={{ color: roiColor(s.roi_30d) }}>{roiText(s.roi_30d)}</div>
                    {s.live_metrics && s.live_metrics.positions_count > 0 && (
                      <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8, fontSize: 10, color: "var(--tertiary)", fontFamily: "var(--font-geist-mono), monospace" }}>
                        <span style={{ color: s.live_metrics.stale ? "var(--warning)" : "var(--success)" }}>
                          {s.live_metrics.stale ? "· 实时延迟" : "· 实时"}
                        </span>
                        <span style={{ color: s.live_metrics.unrealized_pnl_usdt >= 0 ? "var(--success)" : "var(--danger)" }}>
                          {s.live_metrics.unrealized_pnl_usdt >= 0 ? "+" : ""}
                          {s.live_metrics.unrealized_pnl_usdt.toLocaleString("en-US", { maximumFractionDigits: 2 })} U
                        </span>
                        {s.live_metrics.roi_pct != null && (
                          <span style={{ color: "var(--muted)" }}>
                            {s.live_metrics.roi_pct >= 0 ? "+" : ""}{s.live_metrics.roi_pct.toFixed(2)}%
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="strat-spark">
                    {sparkVals.length >= 2 ? (
                      <Sparkline id={`${s.id}`} values={sparkVals} color="#8a8177" h={38} />
                    ) : (
                      <div style={{ display: "flex", alignItems: "center", height: "100%", fontSize: 10, color: "var(--tertiary)", fontFamily: "var(--font-geist-mono), monospace" }}>
                        NO SERIES · 暂无收益数据
                      </div>
                    )}
                  </div>

                  <div className="strat-spec">
                    <div>
                      <span>7D · 7日收益</span>
                      <b style={{ color: roiColor(s.roi_7d) }}>{roiText(s.roi_7d)}</b>
                    </div>
                    <div>
                      <span>ALL · 累计收益</span>
                      <b style={{ color: roiColor(s.roi_all) }}>{roiText(s.roi_all)}</b>
                    </div>
                    <div>
                      <span>WIN · 累计胜率</span>
                      <b>{s.win_rate_all.toFixed(1)}%</b>
                    </div>
                    <div>
                      <span>DD · 最大回撤</span>
                      <b>{s.max_drawdown}%</b>
                    </div>
                  </div>

                  <div className="strat-foot">
                    <span style={{ fontFamily: "var(--font-geist-mono), monospace", fontSize: 9.5, letterSpacing: "0.04em", color: "var(--tertiary)" }}>
                      {fmt(s.followers)} 跟单
                      <span style={{ marginLeft: 8, color: RISK_COLOR[s.risk_rating] ?? "var(--muted)" }}>
                        {RISK_SHORT[s.risk_rating] ?? s.risk_rating}风险
                      </span>
                      {s.roi_source === "leader_detail" && <span style={{ marginLeft: 8 }}>· 详情口径</span>}
                    </span>
                    {s.status === "listed" ? (
                      s.follow_enabled === false ? (
                        <span
                          className="btn btn-secondary"
                          style={{ padding: "5px 12px", fontSize: 11, pointerEvents: "none", borderStyle: "dashed", opacity: 0.7 }}
                        >
                          暂未开放
                        </span>
                      ) : (
                        <button
                          className="btn btn-primary"
                          style={{ padding: "5px 12px", fontSize: 11 }}
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setCreating(s);
                          }}
                        >
                          开启跟单
                        </button>
                      )
                    ) : (
                      <span style={{ fontFamily: "var(--font-geist-mono), monospace", fontSize: 10, color: "var(--tertiary)" }}>
                        查看详情 →
                      </span>
                    )}
                  </div>
                </Link>
              );
            })}
            {items.length === 0 && (
              <div style={{ color: "var(--muted)", gridColumn: "1/-1", textAlign: "center", padding: 40 }}>
                暂无策略，请稍后再来
              </div>
            )}
          </div>
        )}

        {/* 页码式分页（page-btn） */}
        {!loading && totalPages > 1 && (
          <div className="pagination" style={{ justifyContent: "center", marginTop: 24 }}>
            <button className="page-btn" disabled={page <= 1} onClick={() => setPage(page - 1)}>‹</button>
            {pageNumbers(page, totalPages).map((n, i) =>
              n === "…" ? (
                <span key={`e${i}`} style={{ color: "var(--tertiary)", fontSize: 12, fontFamily: "var(--font-geist-mono)", padding: "0 2px" }}>…</span>
              ) : (
                <button key={n} className={`page-btn ${n === page ? "active" : ""}`} onClick={() => setPage(n)}>{n}</button>
              )
            )}
            <button className="page-btn" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>›</button>
          </div>
        )}

        {/* ★ 跟单弹窗（与策略详情共用 FollowModal，设置完全一致） */}
        <FollowModal
          strategy={creating ? { id: creating.id, display_name: creating.display_name, style: creating.style, max_drawdown: creating.max_drawdown, exchange: creating.exchange } : null}
          onClose={() => setCreating(null)}
        />
      </div>
    </main>
  );
}
