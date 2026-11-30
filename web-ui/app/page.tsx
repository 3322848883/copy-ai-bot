"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch, tokenStore } from "@/lib/api";
import { useWsChannel } from "@/components/WsProvider";
import { localDate, localDateTime } from "@/lib/time";

type Bot = {
  id: number;
  strategy_id: number;
  strategy_name: string;
  exchange: string;
  amount_mode: string;
  fixed_amount_usdt: number | null;
  percent: number | null;
  leverage: number;
  margin_mode: string;
  max_total_position_usdt: number;
  virtual_locked_usdt: number;
  status: string;
  paper: boolean;
  pnl: { open_positions: number; total_notional_usdt: number; unrealized_pnl_usdt: number; realized_pnl_usdt: number };
};

type Order = {
  id: number;
  bot_id: number;
  strategy_name: string | null;
  action: string;
  qty: number;
  status: string;
  failure_category: string | null;
  fail_reason?: string | null;
  latency_ms: number | null;
  created_at?: string | null;
  executed_at: string | null;
};

type Ticker = { symbol: string; price: number; change_pct: number };

type Dashboard = {
  metrics: {
    available_usdt: number;
    total_reward_usdt: number;
    running_bots: number;
    total_bots: number;
    total_pnl_usdt: number;
    total_profit_usdt: number;
    profit_rate_pct: number | null;
    total_assets_usdt: number | null;
    today_profit_usdt: number;
    today_profit_rate_pct: number | null;
    subscription: { active: boolean; plan_id?: string; expires_at?: string; days_left?: number };
  };
  onboarding: { has_api: boolean; has_bot: boolean; step: number };
  bots: Bot[];
  recent_orders: Order[];
  tickers: Ticker[];
};

const ACTION_LABEL: Record<string, string> = { open: "开仓", add: "加仓", reduce: "减仓", close: "平仓" };

/** 访客预览用：策略广场公开字段（/v1/strategies 无需登录） */
type PreviewStrategy = {
  id: number;
  display_name: string;
  style: string;
  risk_rating: string;
  roi_7d: number;
  roi_30d: number;
  roi_source?: "profit_chart" | "leader_detail" | "none";
  win_rate_all: number;
  followers: number;
};
const STYLE_LABEL: Record<string, string> = { trend: "趋势", range: "震荡", momentum: "动量" };
const STYLE_TAG: Record<string, string> = { trend: "tag-trend", range: "tag-range", momentum: "tag-momentum" };
const RISK_SHORT: Record<string, string> = { low: "低风险", mid: "中风险", high: "高风险" };
const RISK_COLOR: Record<string, string> = { low: "var(--success)", mid: "var(--warning)", high: "var(--danger)" };

function fmt(n: number, digits = 2) {
  return n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** M6 P0：首页数据看板（4 指标卡 + G22 眼睛 + G23 引导 + 跟单入口 + WS 实时）。 */
export default function Home() {
  const [data, setData] = useState<Dashboard | null>(null);
  const [err, setErr] = useState("");
  const [masked, setMasked] = useState(false);
  const [toasts, setToasts] = useState<{ id: number; type: string; msg: string }[]>([]);
  // null = 尚未判定登录态（避免已登录用户先闪一下访客页）
  const [loggedIn, setLoggedIn] = useState<boolean | null>(null);
  const [preview, setPreview] = useState<PreviewStrategy[]>([]);

  const load = useCallback(async () => {
    try {
      const d = await apiFetch<Dashboard>("/v1/dashboard", {}, tokenStore.access);
      setData(d);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "加载失败");
    }
  }, []);

  // 公开策略只拉一次（登录/登出切换时复用）
  const previewLoaded = useRef(false);
  const loadPreview = useCallback(async () => {
    if (previewLoaded.current) return;
    previewLoaded.current = true;
    try {
      const r = await apiFetch<{ items: PreviewStrategy[] }>("/v1/strategies?sort=followers&page=1&size=100");
      setPreview(r.items);
    } catch {
      previewLoaded.current = false; // 失败允许下次重试
    }
  }, []);

  useEffect(() => {
    // ★ 未登录不再强制跳登录：展示访客预览；登录态变化（登录/登出/令牌刷新/其他标签页）即时切换
    const syncAuth = () => {
      if (!tokenStore.access) {
        setLoggedIn(false);
        void loadPreview();
        return;
      }
      setLoggedIn(true);
      load();
    };
    syncAuth();
    window.addEventListener("ss:token-change", syncAuth);
    window.addEventListener("storage", syncAuth);
    window.addEventListener("pageshow", syncAuth); // bfcache 后退恢复时重新判定
    return () => {
      window.removeEventListener("ss:token-change", syncAuth);
      window.removeEventListener("storage", syncAuth);
      window.removeEventListener("pageshow", syncAuth);
    };
  }, [load, loadPreview]);

  const pushToast = useCallback((type: string, msg: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, type, msg }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4000);
  }, []);

  // ── WS 实时：pnl.tick 更新机器人盈亏 ──
  useWsChannel("pnl.tick", (raw) => {
    const payload = raw as { bots?: { bot_id: number; unrealized_pnl_usdt: number }[]; total_unrealized_pnl_usdt?: number };
    if (!payload?.bots) return;
    setData((d) => {
      if (!d) return d;
      const byId = new Map(payload.bots!.map((b) => [b.bot_id, b.unrealized_pnl_usdt]));
      const bots = d.bots.map((b) => (byId.has(b.id) ? { ...b, pnl: { ...b.pnl, unrealized_pnl_usdt: byId.get(b.id)! } } : b));
      // 累计跟单收益随浮动实时变化（口径与后端一致：仅实盘 = 已实现 + 浮动）
      const liveProfit = bots
        .filter((b) => !b.paper)
        .reduce((acc, b) => acc + b.pnl.realized_pnl_usdt + b.pnl.unrealized_pnl_usdt, 0);
      const assets = d.metrics.total_assets_usdt;
      return {
        ...d,
        metrics: {
          ...d.metrics,
          total_pnl_usdt: payload.total_unrealized_pnl_usdt ?? d.metrics.total_pnl_usdt,
          total_profit_usdt: Math.round(liveProfit * 100) / 100,
          profit_rate_pct: assets && assets > 0 ? Math.round((liveProfit / assets) * 10000) / 100 : null,
        },
        bots,
      };
    });
  });

  // ── WS 实时：bot.position 仓位变化（更新保证金占用）──
  useWsChannel("bot.position", (raw) => {
    const payload = raw as { bot_id?: number; virtual_locked_usdt?: number; action?: string };
    if (!payload?.bot_id) return;
    setData((d) => {
      if (!d) return d;
      return {
        ...d,
        bots: d.bots.map((b) =>
          b.id === payload.bot_id && payload.virtual_locked_usdt != null
            ? { ...b, virtual_locked_usdt: payload.virtual_locked_usdt! }
            : b
        ),
      };
    });
  });

  // ── WS 实时：reward.tick 奖励到账 ──
  useWsChannel("reward.tick", (raw) => {
    const payload = raw as { amount_usdt?: number; status?: string };
    pushToast("success", `奖励已到账 +${fmt(payload.amount_usdt ?? 0)} USDT（WS reward.tick）`);
    load();
  });

  // ── WS 实时：bot.order 下单结果 ──
  useWsChannel("bot.order", (raw) => {
    const payload = raw as { action?: string; symbol?: string; status?: string; failure_category?: string | null; fail_reason?: string | null };
    const act = payload.action ? ACTION_LABEL[payload.action] ?? payload.action : "";
    const ok = payload.status === "filled";
    pushToast(
      ok ? "success" : "error",
      ok ? `${payload.symbol} ${act} 已成交（WS bot.order）` : `${payload.symbol} ${act} 失败：${payload.fail_reason || payload.failure_category || "?"}`
    );
    load();
  });

  // ── WS 实时：withdrawal.status 提现状态 ──
  useWsChannel("withdrawal.status", (raw) => {
    const payload = raw as { withdrawal_id?: number; amount_usdt?: number; status?: string };
    pushToast("info", `提现单 #${payload.withdrawal_id} 状态更新：${payload.status}`);
    load();
  });

  const onboarding = data?.onboarding;

  // 新手引导步骤状态（G23：has_api + has_bot 时隐藏）
  const showOnboard = onboarding && (!onboarding.has_api || !onboarding.has_bot);

  const skeleton = (
    <div style={{ display: "grid", gap: 12 }}>
      {[1, 2, 3, 4].map((i) => (
        <div key={i} className="card" style={{ height: 90, opacity: 0.4, background: "linear-gradient(90deg, transparent, rgba(255,255,255,0.04), transparent)", animation: "shimmer 1.4s infinite" }} />
      ))}
    </div>
  );

  // 访客页策略池参考收益（公开策略的真实历史表现，非平台收益承诺）
  const roiSample = preview.filter((s) => s.roi_source !== "none");
  const avgRoi30 = roiSample.length ? roiSample.reduce((acc, s) => acc + s.roi_30d, 0) / roiSample.length : null;
  const totalFollowers = preview.reduce((acc, s) => acc + s.followers, 0);

  // ★ 访客预览（未登录不跳登录页）：只展示平台能力与公开策略，不展示任何个人数据
  const visitor = (
    <>
      <div
        className="home-hero"
        style={{
          position: "relative", borderRadius: 0, overflow: "hidden", border: "1px solid var(--rule)",
          background: "linear-gradient(120deg, rgba(255,77,28,0.06), transparent 62%)",
          minHeight: 224, display: "flex", alignItems: "center", padding: "40px 36px", marginBottom: 26,
        }}
      >
        <svg viewBox="0 0 1200 170" preserveAspectRatio="none" style={{ position: "absolute", inset: 0, width: "100%", height: "100%", opacity: 0.3, pointerEvents: "none" }}>
          <path d="M0,120 C120,80 200,140 320,100 C440,60 520,130 640,95 C760,60 840,120 960,85 C1080,50 1140,100 1200,80" fill="none" stroke="rgba(255,77,28,0.25)" strokeWidth="1" strokeDasharray="4 6" />
          <path d="M0,90 C150,60 250,110 400,80 C550,50 650,100 800,70 C950,40 1050,90 1200,60" fill="none" stroke="rgba(255,77,28,0.45)" strokeWidth="1.5" strokeDasharray="4 6" />
          <path d="M0,60 C180,35 300,80 480,55 C660,30 780,75 960,48 C1080,30 1150,55 1200,42" fill="none" stroke="#ff4d1c" strokeWidth="2" />
        </svg>
        <div style={{ position: "relative", zIndex: 2, maxWidth: 620 }}>
          <div style={{ fontFamily: "var(--font-geist-mono)", fontSize: 9, letterSpacing: "0.2em", textTransform: "uppercase", color: "var(--accent)", marginBottom: 12 }}>
            VISITOR PREVIEW · 无需登录
          </div>
          <div className="home-hero-title" style={{ fontSize: 40, fontWeight: 600, letterSpacing: "-0.04em", lineHeight: 1.14 }}>
            看见 Alpha，<span style={{ color: "var(--accent)" }}>再决定</span>跟不跟
          </div>
          <div style={{ color: "var(--muted)", fontSize: 13.5, lineHeight: 1.85, marginTop: 14, maxWidth: 560 }}>
            策略广场无需登录即可浏览：先看收益曲线、胜率与回撤，再决定是否注册。跟单资金始终留在你自己的交易所账户。
          </div>
          <div style={{ display: "flex", gap: 12, marginTop: 26, flexWrap: "wrap", alignItems: "center" }}>
            <Link href="/register" className="btn btn-primary" style={{ height: 42, padding: "0 26px" }}>免费注册</Link>
            <Link href="/strategies" className="btn btn-secondary" style={{ height: 42, padding: "0 26px" }}>先逛逛策略广场</Link>
            <Link href="/login" style={{ fontSize: 12, color: "var(--muted)" }}>已有账号？登录 →</Link>
          </div>
        </div>
      </div>

      {/* 平台能力概览（平台级数据，非个人账户数据） */}
      <div className="home-strip">
        <div className="home-strip-cell">
          <div className="home-strip-l"><span>支持交易所</span></div>
          <div className="home-strip-v">6<em>家</em></div>
          <div className="home-strip-s"><span>Gate · Binance · OKX · Bybit · Bitget · HTX</span></div>
        </div>
        <div className="home-strip-cell">
          <div className="home-strip-l"><span>策略池 30D 均收益</span></div>
          <div className="home-strip-v" style={{ color: avgRoi30 === null ? "var(--muted)" : avgRoi30 >= 0 ? "var(--success)" : "var(--danger)" }}>
            {avgRoi30 === null ? "—" : `${avgRoi30 >= 0 ? "+" : ""}${avgRoi30.toFixed(1)}`}
            {avgRoi30 !== null && <em>%</em>}
          </div>
          <div className="home-strip-s"><span>公开策略历史均值 · 非收益承诺</span></div>
        </div>
        <div className="home-strip-cell">
          <div className="home-strip-l"><span>累计跟单人次</span></div>
          <div className="home-strip-v">{totalFollowers.toLocaleString("en-US")}<em>人次</em></div>
          <div className="home-strip-s"><span>策略广场公开数据</span></div>
        </div>
        <div className="home-strip-cell">
          <div className="home-strip-l"><span>资金归属</span></div>
          <div className="home-strip-v">自持</div>
          <div className="home-strip-s"><span>资金始终留在你的交易所账户</span></div>
        </div>
      </div>

      {/* 精选策略：公开数据预览 */}
      <div className="sec-head">
        <h2>
          精选策略
          <span style={{ marginLeft: 8, fontSize: 9, color: "var(--tertiary)", letterSpacing: "0.04em", textTransform: "none", fontWeight: 400 }}>
            历史表现 · 非收益承诺
          </span>
        </h2>
        <Link href="/strategies">查看全部 →</Link>
      </div>
      {preview.length === 0 ? (
        <div className="empty-state" style={{ minHeight: 140, marginBottom: 26 }}>策略数据同步中…</div>
      ) : (
        <div className="strat-grid" style={{ marginBottom: 26 }}>
          {preview.slice(0, 6).map((s) => {
            const hasRoi = s.roi_source !== "none";
            const roi = (v: number) => (hasRoi ? `${v >= 0 ? "+" : ""}${v.toFixed(1)}%` : "—");
            return (
              <Link key={s.id} href={`/strategies/${s.id}`} className="strat-cell">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                  <div className="strat-name" style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{s.display_name}</div>
                  <span className={`tag ${STYLE_TAG[s.style] ?? ""}`}>{STYLE_LABEL[s.style] ?? s.style}</span>
                </div>
                <div>
                  <div className="strat-idx" style={{ marginBottom: 7 }}>30D RETURN · 30日收益</div>
                  <div className="strat-roi" style={{ color: hasRoi ? (s.roi_30d >= 0 ? "var(--success)" : "var(--danger)") : "var(--muted)" }}>{roi(s.roi_30d)}</div>
                </div>
                <div className="strat-spec">
                  <div>
                    <span>7D · 7日收益</span>
                    <b style={{ color: hasRoi ? (s.roi_7d >= 0 ? "var(--success)" : "var(--danger)") : "var(--muted)" }}>{roi(s.roi_7d)}</b>
                  </div>
                  <div><span>WIN · 累计胜率</span><b>{s.win_rate_all.toFixed(1)}%</b></div>
                  <div><span>FOLLOWERS · 跟单</span><b>{s.followers.toLocaleString("en-US")}</b></div>
                  <div><span>RISK · 风险</span><b style={{ color: RISK_COLOR[s.risk_rating] ?? "var(--muted)" }}>{RISK_SHORT[s.risk_rating] ?? s.risk_rating}</b></div>
                </div>
              </Link>
            );
          })}
        </div>
      )}

      {/* 三步开始 */}
      <div className="home-onboard">
        <div className="home-onboard-steps">
          {[
            { num: "1", title: "注册账号", desc: "邮箱 + 验证码，30 秒完成" },
            { num: "2", title: "选择策略", desc: "从策略广场挑选适合的策略" },
            { num: "3", title: "开启跟单", desc: "配置杠杆与比例，自动执行" },
          ].map((s) => (
            <div key={s.num} className="home-ob-step">
              <span className="home-ob-no">{s.num}</span>
              <div className="home-ob-copy"><b>{s.title}</b><small>{s.desc}</small></div>
            </div>
          ))}
        </div>
        <Link href="/register" className="btn btn-primary" style={{ height: 40, padding: "0 22px", whiteSpace: "nowrap", flex: "none" }}>免费开始</Link>
      </div>
    </>
  );

  return (
    <main style={{ minHeight: "100vh", position: "relative" }}>
      <div className="aurora" />
      <div className="grid-bg" />
      <div style={{ maxWidth: 1200, margin: "0 auto", padding: "48px 24px 72px", position: "relative", zIndex: 1 }}>
        {/* 页头 */}
        <div className="home-hdr" style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: 20, marginBottom: 28, paddingBottom: 20, borderBottom: "1px solid var(--rule)" }}>
          <div>
            <div className="home-eyebrow" style={{ fontSize: 9, fontFamily: "var(--font-geist-mono)", letterSpacing: "0.2em", textTransform: "uppercase", color: "var(--accent)", marginBottom: 10 }}>
              {loggedIn ? "Dashboard / 2026" : "OmniAlpha / Preview"}
            </div>
            <h1 className="home-title" style={{ fontSize: 38, fontWeight: 600, letterSpacing: "-0.035em", lineHeight: 1.1 }}>
              {loggedIn ? "首页数据看板" : "全维信号跟单平台"}
              <small style={{ fontSize: 9, color: "var(--tertiary)", fontWeight: 400, marginLeft: 12, fontFamily: "var(--font-geist-mono)", letterSpacing: "0.12em", textTransform: "uppercase" }}>
                {loggedIn ? "Live · 实时推送" : "Preview · 访客预览"}
              </small>
            </h1>
          </div>
          <div style={{ display: "flex", gap: 10 }}>
            {loggedIn ? (
              <>
                <button className="btn btn-secondary" onClick={load}>刷新数据</button>
                <Link href="/strategies" className="btn btn-primary">去策略广场</Link>
              </>
            ) : (
              <>
                <Link href="/login" className="btn btn-secondary">登录</Link>
                <Link href="/register" className="btn btn-primary">免费注册</Link>
              </>
            )}
          </div>
        </div>

        {err && <div className="error-box">{err}</div>}

        {loggedIn === null ? (
          skeleton
        ) : loggedIn === false ? (
          visitor
        ) : !data ? (
          skeleton
        ) : (
          <>
            {/* Hero 信号波 */}
            <div
              className="home-hero"
              style={{
                position: "relative", borderRadius: 0, overflow: "hidden", border: "1px solid var(--rule)",
                background: "linear-gradient(120deg, rgba(255,77,28,0.06), transparent 62%)",
                minHeight: 224, display: "flex", alignItems: "center", padding: "40px 36px", marginBottom: 26,
              }}
            >
              <svg viewBox="0 0 1200 170" preserveAspectRatio="none" style={{ position: "absolute", inset: 0, width: "100%", height: "100%", opacity: 0.3, pointerEvents: "none" }}>
                <path d="M0,120 C120,80 200,140 320,100 C440,60 520,130 640,95 C760,60 840,120 960,85 C1080,50 1140,100 1200,80" fill="none" stroke="rgba(255,77,28,0.25)" strokeWidth="1" strokeDasharray="4 6" />
                <path d="M0,90 C150,60 250,110 400,80 C550,50 650,100 800,70 C950,40 1050,90 1200,60" fill="none" stroke="rgba(255,77,28,0.45)" strokeWidth="1.5" strokeDasharray="4 6" />
                <path d="M0,60 C180,35 300,80 480,55 C660,30 780,75 960,48 C1080,30 1150,55 1200,42" fill="none" stroke="#ff4d1c" strokeWidth="2" />
              </svg>
              <div style={{ position: "relative", zIndex: 2, maxWidth: 560 }}>
                <div style={{ fontFamily: "var(--font-geist-mono)", fontSize: 9, letterSpacing: "0.2em", textTransform: "uppercase", color: "var(--accent)", marginBottom: 12 }}>
                  OMNI/ALPHA · AI ALPHA ENGINE
                </div>
                <div className="home-hero-title" style={{ fontSize: 40, fontWeight: 600, letterSpacing: "-0.04em", lineHeight: 1.14 }}>
                  你睡觉时，<span style={{ color: "var(--accent)" }}>AI</span><br />仍在为你捕获 Alpha
                </div>
                <div style={{ color: "var(--muted)", fontSize: 13.5, lineHeight: 1.85, marginTop: 14, maxWidth: 560 }}>
                  AI 引擎 7×24 扫描全市场信号，智能识别、自动执行、秒级跟单 —— 不盯盘、不错过、资金始终在你自己账户
                </div>
                <div style={{ display: "flex", gap: 40, marginTop: 26, flexWrap: "wrap" }}>
                  <div>
                    <div style={{ fontSize: 8.5, color: "var(--tertiary)", textTransform: "uppercase", letterSpacing: "0.16em", fontFamily: "var(--font-geist-mono)" }}>支持交易所</div>
                    <div style={{ fontSize: 22, fontWeight: 500, fontFamily: "var(--font-geist-mono)", letterSpacing: "-0.03em", marginTop: 4 }}>6 大</div>
                  </div>
                  <div>
                    <div style={{ fontSize: 8.5, color: "var(--tertiary)", textTransform: "uppercase", letterSpacing: "0.16em", fontFamily: "var(--font-geist-mono)" }}>信号源扫描</div>
                    <div style={{ fontSize: 22, fontWeight: 500, fontFamily: "var(--font-geist-mono)", letterSpacing: "-0.03em", marginTop: 4 }}>7×24</div>
                  </div>
                  <div>
                    <div style={{ fontSize: 8.5, color: "var(--tertiary)", textTransform: "uppercase", letterSpacing: "0.16em", fontFamily: "var(--font-geist-mono)" }}>信号执行</div>
                    <div style={{ fontSize: 22, fontWeight: 500, fontFamily: "var(--font-geist-mono)", letterSpacing: "-0.03em", marginTop: 4 }}>秒级</div>
                  </div>
                </div>
              </div>
            </div>

            {/* 跟单收益：累计 + 今日（仅实盘；多账户按机器人求和，不相乘不重复） */}
            <div className="home-strip" style={{ gridTemplateColumns: "repeat(2, minmax(0, 1fr))" }}>
              <div className="home-strip-cell">
                <div className="home-strip-l"><span>累计跟单收益</span></div>
                <div className="home-strip-v" style={{ color: data.metrics.total_profit_usdt >= 0 ? "var(--success)" : "var(--danger)" }}>
                  {data.metrics.total_profit_usdt >= 0 ? "+" : ""}{fmt(data.metrics.total_profit_usdt)}
                  <em>USDT</em>
                </div>
                <div className="home-strip-s">
                  {data.metrics.profit_rate_pct !== null ? (
                    <>
                      <span style={{ color: data.metrics.profit_rate_pct >= 0 ? "var(--success)" : "var(--danger)" }}>
                        收益率 {data.metrics.profit_rate_pct >= 0 ? "+" : ""}{data.metrics.profit_rate_pct.toFixed(2)}%
                      </span>
                      {data.metrics.total_assets_usdt !== null && (
                        <span>· 总资产 {fmt(data.metrics.total_assets_usdt)} USDT</span>
                      )}
                    </>
                  ) : (
                    <span>已实现 + 当前浮动</span>
                  )}
                </div>
              </div>
              <div className="home-strip-cell">
                <div className="home-strip-l"><span>今日收益</span></div>
                <div className="home-strip-v" style={{ color: data.metrics.today_profit_usdt >= 0 ? "var(--success)" : "var(--danger)" }}>
                  {data.metrics.today_profit_usdt >= 0 ? "+" : ""}{fmt(data.metrics.today_profit_usdt)}
                  <em>USDT</em>
                </div>
                <div className="home-strip-s">
                  {data.metrics.today_profit_rate_pct !== null ? (
                    <>
                      <span style={{ color: data.metrics.today_profit_rate_pct >= 0 ? "var(--success)" : "var(--danger)" }}>
                        今日收益率 {data.metrics.today_profit_rate_pct >= 0 ? "+" : ""}{data.metrics.today_profit_rate_pct.toFixed(2)}%
                      </span>
                      <span>· 北京时间</span>
                    </>
                  ) : (
                    <span>今日已实现 · 北京时间</span>
                  )}
                </div>
              </div>
            </div>

            {/* 账户统计条：发丝线四栏，A 主题编辑部署式 */}
            <div className="home-strip">
              <div className="home-strip-cell">
                <div className="home-strip-l">
                  <span>可提现余额</span>
                  <button
                    onClick={() => setMasked((m) => !m)}
                    title={masked ? "显示金额" : "隐藏金额"}
                    style={{ background: "none", border: "none", cursor: "pointer", padding: 0, color: "var(--tertiary)", fontFamily: "var(--font-geist-mono)", fontSize: 8.5, letterSpacing: "0.12em" }}
                  >
                    {masked ? "SHOW" : "HIDE"}
                  </button>
                </div>
                <div className="home-strip-v">
                  <span style={masked ? { filter: "blur(6px)", userSelect: "none" } : undefined}>{fmt(data.metrics.available_usdt)}</span>
                  <em>USDT</em>
                </div>
                <div className="home-strip-s">
                  <span style={{ color: "var(--success)", fontFamily: "var(--font-geist-mono)" }}>+{fmt(data.metrics.total_reward_usdt)}</span>
                  <span>累计奖励</span>
                </div>
              </div>

              <div className="home-strip-cell">
                <div className="home-strip-l"><span>累计奖励</span></div>
                <div className="home-strip-v">{fmt(data.metrics.total_reward_usdt)}<em>USDT</em></div>
                <div className="home-strip-s"><Link href="/rewards">查看明细 →</Link></div>
              </div>

              <div className="home-strip-cell">
                <div className="home-strip-l"><span>运行中机器人</span></div>
                <div className="home-strip-v">
                  {data.metrics.running_bots}
                  <em>/ {data.metrics.total_bots} 个</em>
                </div>
                <div className="home-strip-s"><Link href="/bots">管理跟单 →</Link></div>
              </div>

              <div className="home-strip-cell">
                <div className="home-strip-l"><span>订阅有效期</span></div>
                {data.metrics.subscription.active ? (
                  <>
                    <div className="home-strip-v">
                      {data.metrics.subscription.days_left}
                      <em>天</em>
                    </div>
                    <div className="home-strip-s">
                      {data.metrics.subscription.plan_id === "monthly_19_9u" ? "正式版" : "试用版"} · 至 {localDate(data.metrics.subscription.expires_at) ?? "—"}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="home-strip-v" style={{ color: "var(--warning)" }}>未开通</div>
                    <div className="home-strip-s"><Link href="/subscriptions">立即订阅 →</Link></div>
                  </>
                )}
              </div>
            </div>
            {/* 新手引导（G23：has_api + has_bot 时隐藏） */}
            {showOnboard && (
              <div className="home-onboard">
                <div className="home-onboard-steps">
                  {[
                    { num: onboarding.has_api ? "✓" : "1", title: "连接账户", desc: onboarding.has_api ? "已完成 API 连接" : "1 分钟完成 API 连接，随时可撤销", done: onboarding.has_api, current: !onboarding.has_api },
                    { num: onboarding.has_bot ? "✓" : "2", title: "选择策略", desc: onboarding.has_bot ? "已选择策略" : "从策略广场挑选适合的策略", done: onboarding.has_bot, current: !onboarding.has_bot && onboarding.has_api },
                    { num: "3", title: "开启跟单", desc: "配置方向/杠杆/比例，Alpha 自动执行", done: false, current: onboarding.has_bot },
                  ].map((s, i) => (
                    <div key={i} className="home-ob-step" data-done={s.done} data-current={s.current && !s.done}>
                      <span className="home-ob-no">{s.num}</span>
                      <div className="home-ob-copy">
                        <b>{s.title}</b>
                        <small>{s.desc}</small>
                      </div>
                    </div>
                  ))}
                </div>
                <Link href="/strategies" className="btn btn-primary" style={{ height: 40, padding: "0 22px", whiteSpace: "nowrap", flex: "none" }}>
                  {onboarding.has_api ? "立即选策略" : "去绑定交易所"}
                </Link>
              </div>
            )}

            {/* 我的跟单：行式列表 */}
            <div className="sec-head">
              <h2>我的跟单机器人</h2>
              <Link href="/bots">查看全部 →</Link>
            </div>
            <div className="home-bots">
              {data.bots.map((bot) => {
                const active = bot.status === "active";
                const pnl = bot.pnl.unrealized_pnl_usdt;
                return (
                  <Link key={bot.id} href={`/strategies/${bot.strategy_id}`} className="home-bot-row">
                    <div className="home-bot-name">
                      <span className={active ? "home-bot-dot" : "home-bot-dot off"} />
                      <b>{bot.strategy_name}</b>
                      {bot.paper && <span className="tag tag-trend">模拟盘</span>}
                      <small>
                        {active ? "运行中" : bot.status === "paused" ? "已暂停" : "已停止"} · {bot.exchange.toUpperCase()} · #{String(bot.id).padStart(4, "0")}
                      </small>
                    </div>
                    <div className="home-bot-spec"><span>杠杆</span><b>{bot.leverage}×</b></div>
                    <div className="home-bot-spec"><span>名义</span><b>{fmt(bot.pnl.total_notional_usdt, 0)} U</b></div>
                    <div className="home-bot-spec">
                      <span>跟单比例</span>
                      <b>{bot.amount_mode === "fixed" ? `${fmt(bot.fixed_amount_usdt ?? 0, 0)} U` : `${bot.percent ?? 0}%`}</b>
                    </div>
                    <div className="home-bot-pnl">
                      <span style={{ display: "block", fontFamily: "var(--font-geist-mono)", fontSize: 8, letterSpacing: "0.12em", textTransform: "uppercase", color: "var(--tertiary)", marginBottom: 3 }}>未实现</span>
                      <b style={{ color: pnl >= 0 ? "var(--success)" : "var(--danger)" }}>{pnl >= 0 ? "+" : ""}{fmt(pnl)}</b>
                    </div>
                    <span className="home-bot-go">→</span>
                  </Link>
                );
              })}
              <Link href="/strategies" className="home-bot-add">＋ 开启新跟单 / 去策略广场</Link>
            </div>

            {/* 实时行情 / 最近跟单订单：发丝线结构 */}
            <div className="home-live-grid" data-single={data.tickers.length === 0}>
              {data.tickers.length > 0 && (
                <div>
                  <div className="sec-head">
                    <h2>实时行情</h2>
                    <span style={{ fontFamily: "var(--font-geist-mono)", fontSize: 9, color: "var(--tertiary)", letterSpacing: "0.1em" }}>GATE · 10S</span>
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(118px, 1fr))", borderTop: "1px solid var(--rule)" }}>
                    {data.tickers.map((t) => (
                      <div key={t.symbol} style={{ padding: "12px 12px 14px", borderBottom: "1px solid var(--rule-soft)", borderRight: "1px solid var(--rule-soft)" }}>
                        <div style={{ fontFamily: "var(--font-geist-mono)", fontSize: 9, letterSpacing: "0.1em", color: "var(--tertiary)" }}>{t.symbol}</div>
                        <div style={{ fontFamily: "var(--font-geist-mono)", fontSize: 16, fontWeight: 500, marginTop: 5, letterSpacing: "-0.02em" }}>{fmt(t.price, t.price < 1 ? 4 : 1)}</div>
                        <div style={{ fontFamily: "var(--font-geist-mono)", fontSize: 11, marginTop: 2, color: t.change_pct >= 0 ? "var(--success)" : "var(--danger)" }}>
                          {t.change_pct >= 0 ? "+" : ""}{t.change_pct}%
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div>
                <div className="sec-head">
                  <h2>最近跟单订单</h2>
                  <Link href="/bots">全部 →</Link>
                </div>
                {data.recent_orders.length === 0 ? (
                  <div className="empty-state" style={{ minHeight: 160 }}>暂无跟单订单</div>
                ) : (
                  <div style={{ overflowX: "auto" }}>
                  <table className="ftx-table">
                    <thead>
                      <tr>
                        {["时间", "策略", "动作", "状态"].map((h) => (
                          <th key={h}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {data.recent_orders.slice(0, 6).map((o) => (
                        <tr key={o.id}>
                          <td style={{ color: "var(--tertiary)", fontFamily: "var(--font-geist-mono)", fontSize: 10.5 }}>{localDateTime(o.created_at ?? o.executed_at)}</td>
                          <td style={{ maxWidth: 150, overflow: "hidden", textOverflow: "ellipsis" }}>{o.strategy_name ?? "—"}</td>
                          <td>
                            <span
                              className={
                                "action-tag " +
                                (o.action === "open" ? "act-open" : o.action === "add" ? "act-add" : o.action === "reduce" ? "act-reduce" : o.action === "close" ? "act-close" : "")
                              }
                            >
                              {ACTION_LABEL[o.action] ?? o.action}
                            </span>
                          </td>
                          <td>
                            {o.status === "filled" ? (
                              <span className="badge badge-ok">已成交{o.latency_ms != null ? ` ${o.latency_ms}ms` : ""}</span>
                            ) : (
                              <span className="badge badge-err" title={o.fail_reason || o.failure_category || ""}>
                                失败 · {(o.fail_reason || o.failure_category || "?").slice(0, 10)}
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>

      {/* Toast 栈 */}
      <div style={{ position: "fixed", top: 72, right: 20, zIndex: 1000, display: "flex", flexDirection: "column", gap: 8 }}>
        {toasts.map((t) => (
          <div
            key={t.id}
            style={{
              minWidth: 280, maxWidth: 360, padding: "12px 16px", borderRadius: 8,
              background: "var(--surface-overlay)", border: `1px solid ${t.type === "success" ? "rgba(134,227,181,0.4)" : t.type === "error" ? "rgba(255,106,77,0.4)" : "var(--rule)"}`,
              boxShadow: "0 8px 24px rgba(0,0,0,0.35)", display: "flex", alignItems: "center", gap: 10, fontSize: 12,
            }}
          >
            <span style={{ color: t.type === "success" ? "var(--success)" : t.type === "error" ? "var(--danger)" : "var(--warning)" }}>
              {t.type === "success" ? "✓" : t.type === "error" ? "✕" : "i"}
            </span>
            <span>{t.msg}</span>
          </div>
        ))}
      </div>
    </main>
  );
}
