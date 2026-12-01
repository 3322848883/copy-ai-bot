"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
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
  leverage_mode?: string;
  sync_on_join?: string;
  margin_mode: string;
  max_total_position_usdt: number;
  margin_budget_mode?: string;
  margin_budget_value?: number | null;
  virtual_locked_usdt: number;
  status: string;
  paper: boolean;
  paper_start_balance?: number;
  free_balance?: number | null;
  pnl: { open_positions: number; total_notional_usdt: number; unrealized_pnl_usdt: number; realized_pnl_usdt: number };
};

type Position = { symbol: string; side: string; qty: number; entry_price: number; mark_price: number; unrealized_pnl: number; notional_usdt: number };
type Order = { id: number; action: string; qty: number; filled_qty?: number; status: string; failure_category: string | null; fail_reason?: string | null; latency_ms: number; created_at?: string | null; executed_at?: string | null; symbol?: string | null; anchor_price?: number | null; target_price?: number | null; expires_at?: string | null; wait_reason?: string | null; timeline?: Array<{ stage: string; label: string; at: string | null; status: string; detail: string }> };
type FundingItem = { symbol: string; amount: number; asset: string; time: number | null };

const STATUS_META: Record<string, { label: string; color: string }> = {
  active: { label: "运行中", color: "#86e3b5" },
  paused: { label: "已暂停", color: "#e8b45a" },
  stopped: { label: "已停止", color: "#ff6a4d" },
};

/** ★ 更优价等待入场的订单状态文案（waiting/expired/canceled 不再走「失败·查看原因」）。 */
const ORDER_STATUS_LABEL: Record<string, string> = {
  pending: "待执行", waiting: "等待更优价入场", expired: "等待超时", canceled: "已取消", cancelled: "已取消",
};

function fmtNum(n: number, digits = 2) {
  return n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** M3 T3.9 我的跟单（对齐设计稿）：页头「查看策略+新增跟单」+ 指标条 + 订阅过期横幅 +
 *  机器人卡片（编号/状态呼吸圆点/2×2 参数网格/spark+操作按钮组）+ 暂停/恢复确认弹窗 +
 *  空态引导卡。保留展开详情、WS 实时、删除需输名称、修改配置（含固定金额/比例）等增强。 */
export default function MyBotsPage() {
  const router = useRouter();
  const [bots, setBots] = useState<Bot[]>([]);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [expanded, setExpanded] = useState<number | null>(null);
  const [positions, setPositions] = useState<Position[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [loadingDetail, setLoadingDetail] = useState(false);
  // ★ 失败订单详情弹窗（长错误信息完整阅读）
  const [failDetail, setFailDetail] = useState<Order | null>(null);
  const [orderFills, setOrderFills] = useState<Record<number, number>>({});
  // 订阅状态（G10 过期横幅）
  const [sub, setSub] = useState<{ active: boolean; expires_at?: string } | null>(null);
  // ★ 暂停 / 恢复确认弹窗
  const [pauseTarget, setPauseTarget] = useState<Bot | null>(null);
  const [resumeTarget, setResumeTarget] = useState<Bot | null>(null);
  // ★ M6 删除机器人（双重确认，需输入机器人名称）+ 修改配置
  const [deleteTarget, setDeleteTarget] = useState<Bot | null>(null);
  const [confirmText, setConfirmText] = useState("");
  const [configTarget, setConfigTarget] = useState<Bot | null>(null);
  const [cfgForm, setCfgForm] = useState({
    amount_mode: "percent" as "fixed" | "percent" | "position_ratio",
    percent: 20,
    fixed_amount_usdt: 500,
    leverage: 10,
    leverage_mode: "fixed" as "fixed" | "follow" | "max",
    margin_mode: "isolated",
    max_total_position_usdt: 10000,
    margin_budget_mode: "none" as "none" | "fixed" | "equity_pct",
    margin_budget_value: 1000,
  });
  const [cfgMsg, setCfgMsg] = useState("");
  // ★ P1：资金费 / 评分 / 立即同步
  const [funding, setFunding] = useState<{ items: FundingItem[]; note?: string } | null>(null);
  const [fundingLoading, setFundingLoading] = useState(false);
  const [syncing, setSyncing] = useState<number | null>(null);
  const [ratingTarget, setRatingTarget] = useState<Bot | null>(null);
  const [rating, setRating] = useState(5);
  const [ratingComment, setRatingComment] = useState("");
  const [ratingMsg, setRatingMsg] = useState("");
  // ★ 模拟盘重置（清空持仓并恢复初始资金）
  const [resetTarget, setResetTarget] = useState<Bot | null>(null);
  const [resetBalance, setResetBalance] = useState(10000);
  const [resetMsg, setResetMsg] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await apiFetch<{ items: Bot[] }>("/v1/bots", {}, tokenStore.access);
      setBots(r.items);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "加载失败");
    }
  }, []);

  useEffect(() => {
    if (!tokenStore.access) {
      router.push("/login");
      return;
    }
    load();
    apiFetch<{ active: boolean; expires_at?: string }>("/v1/subscriptions/me", {}, tokenStore.access)
      .then((d) => setSub(d))
      .catch(() => setSub(null));
  }, [load, router]);

  // ── WS 实时：bot.position 仓位变化（更新保证金占用）──
  useWsChannel("bot.position", (raw) => {
    const payload = raw as { bot_id?: number; virtual_locked_usdt?: number; action?: string };
    if (!payload?.bot_id) return;
    setBots((bs) =>
      bs.map((b) =>
        b.id === payload.bot_id && payload.virtual_locked_usdt != null
          ? { ...b, virtual_locked_usdt: payload.virtual_locked_usdt! }
          : b
      )
    );
  });

  // ── WS 实时：account.balance 余额变动（奖励到账/解锁 → 刷新列表）──
  useWsChannel("account.balance", () => {
    load();
  });

  async function onStatus(bot: Bot, status: string) {
    try {
      await apiFetch(`/v1/bots/${bot.id}/status`, { method: "PATCH", body: JSON.stringify({ status }) }, tokenStore.access);
      setMsg(`「${bot.strategy_name}」已${status === "paused" ? "暂停" : "恢复"}`);
      setPauseTarget(null);
      setResumeTarget(null);
      load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "操作失败");
    }
  }

  async function onDelete() {
    if (!deleteTarget) return;
    try {
      await apiFetch(`/v1/bots/${deleteTarget.id}`, { method: "DELETE" }, tokenStore.access);
      setMsg(`「${deleteTarget.strategy_name}」已删除`);
      setDeleteTarget(null);
      setConfirmText("");
      load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "删除失败");
    }
  }

  function openConfig(bot: Bot) {
    setCfgForm({
      amount_mode: (bot.amount_mode === "fixed" || bot.amount_mode === "position_ratio" ? bot.amount_mode : "percent") as "fixed" | "percent" | "position_ratio",
      percent: bot.percent ?? 20,
      fixed_amount_usdt: bot.fixed_amount_usdt ?? 500,
      leverage: bot.leverage,
      leverage_mode: (bot.leverage_mode === "follow" || bot.leverage_mode === "max" ? bot.leverage_mode : "fixed") as "fixed" | "follow" | "max",
      margin_mode: bot.margin_mode,
      max_total_position_usdt: bot.max_total_position_usdt,
      margin_budget_mode: (bot.margin_budget_mode === "fixed" || bot.margin_budget_mode === "equity_pct" ? bot.margin_budget_mode : "none") as "none" | "fixed" | "equity_pct",
      margin_budget_value: bot.margin_budget_value ?? 1000,
    });
    setCfgMsg("");
    setConfigTarget(bot);
  }

  async function onSaveConfig() {
    if (!configTarget) return;
    setCfgMsg("");
    try {
      await apiFetch(
        `/v1/bots/${configTarget.id}`,
        {
          method: "PATCH",
          body: JSON.stringify({
            amount_mode: cfgForm.amount_mode,
            percent: cfgForm.amount_mode !== "fixed" ? cfgForm.percent : null,
            fixed_amount_usdt: cfgForm.amount_mode === "fixed" ? cfgForm.fixed_amount_usdt : null,
            leverage: cfgForm.leverage,
            leverage_mode: cfgForm.leverage_mode,
            margin_mode: cfgForm.margin_mode,
            max_total_position_usdt: cfgForm.max_total_position_usdt,
            margin_budget_mode: cfgForm.margin_budget_mode,
            margin_budget_value: cfgForm.margin_budget_mode === "none" ? null : cfgForm.margin_budget_value,
          }),
        },
        tokenStore.access
      );
      setMsg(`「${configTarget.strategy_name}」配置已更新`);
      setConfigTarget(null);
      load();
    } catch (e) {
      setCfgMsg(e instanceof Error ? e.message : "保存失败");
    }
  }

  /** 立即同步交易所持仓（只读，不下单/不反向开仓）。 */
  async function onSync(bot: Bot) {
    setErr(""); setMsg(""); setSyncing(bot.id);
    try {
      const r = await apiFetch<{ message: string }>(`/v1/bots/${bot.id}/sync-positions`, { method: "POST" }, tokenStore.access);
      setMsg(r.message);
      if (expanded === bot.id) {
        const [p, o] = await Promise.all([
          apiFetch<{ items: Position[] }>(`/v1/bots/${bot.id}/positions`, {}, tokenStore.access),
          apiFetch<{ items: Order[] }>(`/v1/bots/${bot.id}/orders`, {}, tokenStore.access),
        ]);
        setPositions(p.items);
        setOrders(o.items);
      }
      load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "同步失败");
    } finally {
      setSyncing(null);
    }
  }

  async function onLoadFunding(bot: Bot) {
    setFundingLoading(true);
    try {
      const r = await apiFetch<{ items: FundingItem[]; note?: string }>(`/v1/bots/${bot.id}/funding-fees`, {}, tokenStore.access);
      setFunding(r);
    } catch (e) {
      setFunding({ items: [], note: e instanceof Error ? e.message : "查询失败" });
    } finally {
      setFundingLoading(false);
    }
  }

  async function onSubmitRating() {
    if (!ratingTarget) return;
    setRatingMsg("");
    try {
      const r = await apiFetch<{ message: string; rating: number; review_count: number }>(
        `/v1/strategies/${ratingTarget.strategy_id}/reviews`,
        { method: "POST", body: JSON.stringify({ rating, comment: ratingComment || undefined }) },
        tokenStore.access
      );
      setRatingMsg(`${r.message}（当前 ${r.rating} 分 · ${r.review_count} 人评价）`);
      setTimeout(() => { setRatingTarget(null); setRatingMsg(""); setRatingComment(""); }, 1200);
    } catch (e) {
      setRatingMsg(e instanceof Error ? e.message : "提交失败");
    }
  }

  async function onResetPaper() {
    if (!resetTarget) return;
    setResetMsg("");
    try {
      const r = await apiFetch<{ paper_start_balance: number }>(
        `/v1/bots/${resetTarget.id}/reset-paper`,
        { method: "POST", body: JSON.stringify({ balance: resetBalance }) },
        tokenStore.access
      );
      setMsg(`「${resetTarget.strategy_name}」模拟盘已重置，初始资金 ${fmtNum(r.paper_start_balance)} USDT`);
      setResetTarget(null);
      load();
    } catch (e) {
      setResetMsg(e instanceof Error ? e.message : "重置失败");
    }
  }

  async function onExpand(bot: Bot) {
    if (expanded === bot.id) {
      setExpanded(null);
      setPositions([]);
      setOrders([]);
      return;
    }
    setExpanded(bot.id);
    setLoadingDetail(true);
    try {
      const [p, o] = await Promise.all([
        apiFetch<{ items: Position[] }>(`/v1/bots/${bot.id}/positions`, {}, tokenStore.access),
        apiFetch<{ items: Order[] }>(`/v1/bots/${bot.id}/orders`, {}, tokenStore.access),
      ]);
      setPositions(p.items);
      setOrders(o.items);
      setOrderFills((prev) => ({ ...prev, [bot.id]: o.items.filter((x) => x.status === "filled").length }));
    } catch (e) {
      setErr(e instanceof Error ? e.message : "详情加载失败");
    } finally {
      setLoadingDetail(false);
    }
  }

  /** 方向：展开且已加载持仓时按净持仓推断，否则显示「跟随信号」。 */
  function botDirection(bot: Bot): { text: string; color: string } {
    if (expanded === bot.id && positions.length > 0) {
      const long = positions.filter((p) => p.side === "long").reduce((s, p) => s + p.qty, 0);
      const short = positions.filter((p) => p.side === "short").reduce((s, p) => s + p.qty, 0);
      if (long > short) return { text: "做多", color: "var(--success)" };
      if (short > long) return { text: "做空", color: "var(--danger)" };
    }
    return { text: "跟随信号", color: "var(--muted)" };
  }

  // ★ 顶部指标条：聚合所有机器人的 pnl
  const stats = bots.reduce(
    (acc, b) => {
      acc.running += b.status === "active" ? 1 : 0;
      acc.paused += b.status === "paused" ? 1 : 0;
      acc.positions += b.pnl.open_positions;
      acc.unrealized += b.pnl.unrealized_pnl_usdt;
      acc.realized += b.pnl.realized_pnl_usdt;
      acc.locked += b.virtual_locked_usdt;
      return acc;
    },
    { running: 0, paused: 0, positions: 0, unrealized: 0, realized: 0, locked: 0 }
  );

  return (
    <main style={{ minHeight: "100vh", position: "relative" }}>
      <div className="aurora" />
      <div className="grid-bg" />
      <style>{`
        @keyframes saasPulse { 0%,100% { opacity: 1; } 50% { opacity: 0.35; } }
      `}</style>

      <div className="page-wrap">
        {/* 页头（设计稿：eyebrow + 标题 + 查看策略/新增跟单） */}
        <div className="page-hdr">
          <div>
            <div className="page-eyebrow">MY COPY BOTS · 我的跟单</div>
            <h1 className="page-title">
              我的跟单管理<small>独立机器人 · 实时同步交易所</small>
            </h1>
          </div>
          <div className="page-actions">
            <Link href="/strategies" className="btn btn-secondary">查看策略</Link>
            <Link href="/strategies" className="btn btn-primary">＋ 新增跟单</Link>
          </div>
        </div>

        {/* 指标条（发丝线四栏，等宽数字） */}
        <div className="home-strip">
          <div className="home-strip-cell">
            <div className="home-strip-l">运行中 <span>BOTS</span></div>
            <div className="home-strip-v">
              {stats.running}<em>/ {bots.length}</em>
            </div>
            <div className="home-strip-s">{stats.paused} 个已暂停</div>
          </div>
          <div className="home-strip-cell">
            <div className="home-strip-l">当前持仓 <span>POSITIONS</span></div>
            <div className="home-strip-v">{stats.positions}</div>
            <div className="home-strip-s">占用保证金 {fmtNum(stats.locked)} USDT</div>
          </div>
          <div className="home-strip-cell">
            <div className="home-strip-l">已实现盈亏 <span>REALIZED</span></div>
            <div className="home-strip-v" style={{ color: stats.realized >= 0 ? "var(--success)" : "var(--danger)" }}>
              {stats.realized >= 0 ? "+" : ""}{fmtNum(stats.realized)}
            </div>
            <div className="home-strip-s">USDT · 含手续费</div>
          </div>
          <div className="home-strip-cell">
            <div className="home-strip-l">未实现盈亏 <span>UNREALIZED</span></div>
            <div className="home-strip-v" style={{ color: stats.unrealized >= 0 ? "var(--success)" : "var(--danger)" }}>
              {stats.unrealized >= 0 ? "+" : ""}{fmtNum(stats.unrealized)}
            </div>
            <div className="home-strip-s">USDT · WS 实时推送</div>
          </div>
        </div>
        {/* 订阅过期横幅（G10：已过期可平仓不可开仓 + 续费链接） */}
        {sub && !sub.active && (
          <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 16px", borderRadius: 0, border: "1px solid rgba(232,180,90,0.35)", background: "rgba(232,180,90,0.07)", fontSize: 12, color: "var(--warning)", marginBottom: 16, flexWrap: "wrap" }}>
            <span>⚠</span>
            <span>
              订阅未开通或已过期{sub.expires_at ? `（${localDate(sub.expires_at) ?? "—"}）` : ""} · <strong style={{ color: "var(--warning)" }}>跟单已暂停开仓，已有持仓可正常平仓</strong>。请尽快{" "}
              <Link href="/subscriptions" style={{ color: "var(--warning)", textDecoration: "underline" }}>续费</Link> 恢复跟单。
            </span>
          </div>
        )}

        {msg && <div className="alert-ok">{msg}</div>}
        {err && <div className="error-box">{err}</div>}

        {bots.length === 0 ? (
          /* 空态引导卡 */
          <div className="empty-state" style={{ marginTop: 8 }}>
            <div className="es-ic">＋</div>
            <div style={{ textAlign: "center" }}>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>开启新的跟单</div>
              <div style={{ fontSize: 12, color: "var(--muted)", maxWidth: 260, margin: "0 auto" }}>从策略广场挑选策略，配置方向与杠杆，一键跟单</div>
            </div>
            <Link href="/strategies" className="btn btn-primary">去策略广场</Link>
          </div>
        ) : (
          <div className="bot-table">
            <div className="bot-head">
              <span>机器人 / 策略</span>
              <span>交易所</span>
              <span>杠杆 · 名义</span>
              <span style={{ textAlign: "right" }}>未实现</span>
              <span style={{ textAlign: "right" }}>已实现</span>
              <span>状态</span>
              <span />
            </div>

            {bots.map((bot) => {
              const sm = STATUS_META[bot.status] ?? STATUS_META.stopped;
              const dir = botDirection(bot);
              const open = expanded === bot.id;
              const total = bot.pnl.realized_pnl_usdt + bot.pnl.unrealized_pnl_usdt;
              return (
                <div key={bot.id}>
                  <div
                    className="bot-row"
                    data-open={open}
                    data-off={bot.status === "stopped"}
                    role="button"
                    tabIndex={0}
                    aria-expanded={open}
                    onClick={() => onExpand(bot)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onExpand(bot);
                      }
                    }}
                  >
                    <div className="bot-name">
                      <div className="bot-name-top">
                        <i
                          className="bot-state-dot"
                          style={{
                            width: 6, height: 6, borderRadius: "50%", flex: "none", background: sm.color, boxShadow: `0 0 8px ${sm.color}`,
                            animation: bot.status === "active" ? "saasPulse 2s infinite" : "none",
                          }}
                        />
                        <b>{bot.strategy_name}</b>
                        {bot.paper && <span className="bot-tag">模拟盘</span>}
                        <span className="bot-state bot-state-m">
                          <i style={{ background: sm.color }} />
                          {sm.label}
                        </span>
                      </div>
                      <div className="bot-meta">
                        #{String(bot.id).padStart(4, "0")} · {dir.text}
                        {bot.paper && bot.free_balance != null ? ` · 余额 ${fmtNum(bot.free_balance)}` : ""}
                      </div>
                    </div>

                    <div className="bot-c-ex bot-num">
                      <small>Exchange</small>
                      {bot.exchange.toUpperCase()}
                    </div>

                    <div className="bot-c-lev bot-num">
                      <small>Lev / Notional</small>
                      {bot.leverage}× · {fmtNum(bot.pnl.total_notional_usdt)}
                    </div>

                    <div className="bot-c-unreal bot-num" style={{ textAlign: "right", color: bot.pnl.unrealized_pnl_usdt >= 0 ? "var(--success)" : "var(--danger)" }}>
                      <small>Unrealized</small>
                      {bot.pnl.unrealized_pnl_usdt >= 0 ? "+" : ""}{fmtNum(bot.pnl.unrealized_pnl_usdt)}
                    </div>

                    <div className="bot-c-real bot-num" style={{ textAlign: "right", color: bot.pnl.realized_pnl_usdt >= 0 ? "var(--success)" : "var(--danger)" }}>
                      <small>Realized</small>
                      {bot.pnl.realized_pnl_usdt >= 0 ? "+" : ""}{fmtNum(bot.pnl.realized_pnl_usdt)}
                    </div>

                    <div className="bot-c-state">
                      <span className="bot-state">
                        <i style={{ background: sm.color }} />
                        {sm.label}
                      </span>
                    </div>

                    <div className="bot-chev">{open ? "−" : "+"}</div>
                  </div>

                  {open && (
                    <div className="bot-detail">
                      <div className="bot-detail-sum">
                        <div>
                          <span>Total PnL · 总盈亏</span>
                          <b style={{ color: total >= 0 ? "var(--success)" : "var(--danger)" }}>
                            {total >= 0 ? "+" : ""}{fmtNum(total)} USDT
                          </b>
                        </div>
                        <div>
                          <span>Margin · 保证金模式</span>
                          <b>{bot.margin_mode === "isolated" ? "逐仓" : "全仓"}</b>
                        </div>
                        <div>
                          <span>Ratio · 单笔比例</span>
                          <b>
                            {bot.amount_mode === "fixed"
                              ? `${fmtNum(bot.fixed_amount_usdt ?? 0)} USDT 名义/笔`
                              : bot.amount_mode === "position_ratio"
                                ? "按仓位比例"
                                : `${bot.percent ?? 0}%`}
                          </b>
                        </div>
                        <div>
                          <span>Budget · 保证金预算</span>
                          <b>
                            {bot.margin_budget_mode === "fixed"
                              ? `${fmtNum(bot.margin_budget_value ?? 0)} USDT`
                              : bot.margin_budget_mode === "equity_pct"
                                ? `${bot.margin_budget_value ?? 0}% 权益`
                                : "不限制"}
                          </b>
                        </div>
                        <div>
                          <span>Fills · 今日成交</span>
                          <b>{orderFills[bot.id] != null ? `${orderFills[bot.id]} 笔` : "—"}</b>
                        </div>
                      </div>

                      <div className="bot-actions">
                        {bot.status === "active" && (
                          <button className="btn btn-secondary" onClick={() => setPauseTarget(bot)}>暂停</button>
                        )}
                        {bot.status === "paused" && (
                          <button className="btn btn-primary" onClick={() => setResumeTarget(bot)}>恢复</button>
                        )}
                        {bot.status === "stopped" && (
                          <button
                            className="btn btn-secondary"
                            onClick={() => {
                              if (sub && !sub.active) {
                                setErr("订阅未开通或已过期，无法重新开启");
                              } else {
                                onStatus(bot, "active");
                              }
                            }}
                          >
                            重新开启
                          </button>
                        )}
                        <button className="btn btn-secondary" onClick={() => openConfig(bot)}>修改配置</button>
                        {!bot.paper && (
                          <button className="btn btn-secondary" disabled={syncing === bot.id} onClick={() => onSync(bot)}>
                            {syncing === bot.id ? "同步中…" : "同步持仓"}
                          </button>
                        )}
                        <button className="btn btn-secondary" onClick={() => { setRating(5); setRatingMsg(""); setRatingComment(""); setRatingTarget(bot); }}>评价策略</button>
                        {bot.paper && (
                          <button className="btn btn-secondary" onClick={() => { setResetBalance(bot.paper_start_balance ?? 10000); setResetMsg(""); setResetTarget(bot); }}>
                            重置模拟盘
                          </button>
                        )}
                        <button
                          className="btn btn-secondary"
                          style={{ color: "var(--danger)", borderColor: "rgba(255,106,77,0.4)" }}
                          onClick={() => { setConfirmText(""); setDeleteTarget(bot); }}
                        >
                          删除
                        </button>
                      </div>

                      <div style={{ display: "flex", gap: 8, alignItems: "center", margin: "14px 0 12px", flexWrap: "wrap" }}>
                        <button className="btn btn-secondary" style={{ padding: "4px 12px", fontSize: 11.5 }} onClick={() => onLoadFunding(bot)}>
                          {fundingLoading ? "查询中…" : "资金费流水"}
                        </button>
                        <span style={{ fontSize: 10.5, color: "var(--tertiary)" }}>
                          同步持仓仅把交易所现有仓位归属到本机器人，不下单、不做反向开仓。
                        </span>
                      </div>

                      {loadingDetail ? (
                        <div style={{ color: "var(--muted)", fontSize: 12 }}>加载中…</div>
                      ) : (
                        <>
                          {funding && (
                            <div style={{ marginBottom: 14, padding: 12, border: "1px solid var(--rule)" }}>
                              {funding.note && <div style={{ fontSize: 11.5, color: "var(--muted)", marginBottom: 6 }}>{funding.note}</div>}
                              {funding.items.length === 0 ? (
                                <div style={{ fontSize: 11.5, color: "var(--muted)" }}>暂无资金费记录</div>
                              ) : (
                                funding.items.slice(0, 20).map((f, idx) => (
                                  <div key={`${f.symbol}-${idx}`} style={{ display: "flex", justifyContent: "space-between", fontSize: 11.5, padding: "4px 0", borderBottom: "1px solid var(--rule-soft)" }}>
                                    <span>{f.symbol}</span>
                                    <span style={{ color: f.amount >= 0 ? "var(--success)" : "var(--danger)" }}>{f.amount >= 0 ? "+" : ""}{f.amount.toFixed(4)} {f.asset}</span>
                                    <span style={{ color: "var(--muted)" }}>{f.time ? new Date(f.time).toLocaleString("zh-CN") : "—"}</span>
                                  </div>
                                ))
                              )}
                            </div>
                          )}

                          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 24 }}>
                            <div>
                              <div style={{ fontSize: 8.5, fontFamily: "var(--font-geist-mono)", letterSpacing: "0.16em", textTransform: "uppercase", color: "var(--tertiary)", marginBottom: 6, paddingBottom: 6, borderBottom: "1px solid var(--rule)" }}>当前持仓</div>
                              {positions.length === 0 ? (
                                <div style={{ color: "var(--muted)", fontSize: 11.5, paddingTop: 6 }}>暂无持仓</div>
                              ) : (
                                positions.map((p) => (
                                  <div key={p.symbol} style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 11.5, padding: "7px 0", borderBottom: "1px solid var(--rule-soft)" }}>
                                    <span>{p.symbol} <span style={{ color: p.side === "long" ? "var(--success)" : "var(--danger)" }}>{p.side === "long" ? "多" : "空"}</span></span>
                                    <span style={{ color: "var(--muted)" }}>{p.qty} @ {p.entry_price} · 标记 {p.mark_price} · 名义 {fmtNum(p.notional_usdt)}</span>
                                    <span style={{ color: p.unrealized_pnl >= 0 ? "var(--success)" : "var(--danger)" }}>{p.unrealized_pnl.toFixed(2)}</span>
                                  </div>
                                ))
                              )}
                            </div>

                            <div>
                              <div style={{ fontSize: 8.5, fontFamily: "var(--font-geist-mono)", letterSpacing: "0.16em", textTransform: "uppercase", color: "var(--tertiary)", marginBottom: 6, paddingBottom: 6, borderBottom: "1px solid var(--rule)" }}>最近订单</div>
                              <div className="order-scroll" style={{ maxHeight: 320, overflowY: "auto", scrollbarWidth: "thin", marginRight: -6, paddingRight: 6 }}>
                              {orders.length === 0 ? (
                                <div style={{ color: "var(--muted)", fontSize: 11.5, paddingTop: 6 }}>暂无订单</div>
                              ) : (
                                orders.map((o) => (
                                  <div key={o.id} style={{ fontSize: 11.5, padding: "7px 0", borderBottom: "1px solid var(--rule-soft)" }}>
                                    <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
                                      <span style={{ whiteSpace: "nowrap", color: "var(--muted)", fontFamily: "var(--font-geist-mono)", fontSize: 10.5 }}>{localDateTime(o.created_at ?? o.executed_at)}</span>
                                      <span style={{ color: "var(--muted)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", minWidth: 0 }}>{o.symbol ? `${o.symbol} · ` : ""}{o.action.toUpperCase()} {o.status === "waiting" ? `委托 ${o.qty}` : `成交 ${o.filled_qty ?? 0}/${o.qty}`}</span>
                                      {o.status === "filled" ? (
                                        <span style={{ whiteSpace: "nowrap" }}>成交 ({o.latency_ms}ms)</span>
                                      ) : o.status === "failed" ? (
                                        <button
                                          className="btn btn-secondary"
                                          style={{ padding: "2px 8px", fontSize: 10.5, color: "var(--danger)", borderColor: "rgba(255,106,77,0.4)", whiteSpace: "nowrap" }}
                                          onClick={() => setFailDetail(o)}
                                        >
                                          失败 · 查看原因
                                        </button>
                                      ) : (
                                        <span style={{ whiteSpace: "nowrap", color: "var(--muted)" }}>
                                          {ORDER_STATUS_LABEL[o.status] ?? o.status}
                                          {o.status === "waiting" && o.target_price != null ? ` @ ${o.target_price}` : ""}
                                        </span>
                                      )}
                                    </div>
                                    {o.status === "failed" && (
                                      <div style={{ color: "var(--danger)", marginTop: 4, lineHeight: 1.6, opacity: 0.9, overflow: "hidden", display: "-webkit-box", WebkitLineClamp: 1, WebkitBoxOrient: "vertical" }}>
                                        失败: {o.fail_reason || o.failure_category || "?"}
                                      </div>
                                    )}
                                    {o.timeline && o.timeline.length > 0 && (
                                      <div style={{ marginTop: 3, display: "flex", flexWrap: "nowrap", gap: 4, alignItems: "center", fontSize: 10, overflow: "hidden" }}>
                                        {o.timeline.map((t, idx) => (
                                          <span key={t.stage} style={{ color: t.status === "failed" ? "var(--danger)" : "var(--tertiary)", whiteSpace: "nowrap" }}>
                                            {t.label}
                                            {t.at ? ` ${new Date(t.at).toLocaleTimeString("zh-CN", { hour12: false })}` : ""}
                                            {idx < o.timeline!.length - 1 ? " →" : ""}
                                          </span>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                ))
                              )}
                              </div>
                            </div>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            <Link href="/strategies" className="home-bot-add">＋ 新增跟单 · 从策略广场选择策略</Link>
          </div>
        )}
      </div>

      {/* 暂停确认弹窗（非破坏性说明） */}
      {pauseTarget && (
        <div
          style={{ position: "fixed", inset: 0, background: "rgba(11,10,8,0.8)", backdropFilter: "blur(4px)", zIndex: 999, display: "flex", alignItems: "center", justifyContent: "center" }}
          onClick={(e) => { if (e.target === e.currentTarget) setPauseTarget(null); }}
        >
          <div style={{ width: 480, maxWidth: "92vw", background: "var(--surface-overlay)", border: "1px solid var(--rule)", borderRadius: 0, boxShadow: "0 16px 48px rgba(0,0,0,0.45)", padding: 24, display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ fontSize: 16, fontWeight: 700 }}>暂停跟单机器人？</div>
              <button className="btn btn-secondary" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => setPauseTarget(null)}>✕</button>
            </div>
            <div style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.8 }}>
              <strong style={{ color: "var(--fg)" }}>{pauseTarget.strategy_name}</strong> 暂停后不再开新仓，<strong style={{ color: "var(--fg)" }}>已有持仓不受影响，仍可平仓</strong>。可随时恢复。
            </div>
            <div style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: 12, borderRadius: 0, background: "rgba(134,227,181,0.08)", border: "1px solid rgba(134,227,181,0.3)", fontSize: 12, color: "var(--success)" }}>
              <span>✓</span>
              <span>暂停为非破坏性操作，持仓与收益均保留</span>
            </div>
            <div style={{ display: "flex", gap: 12, marginTop: 6 }}>
              <button className="btn btn-secondary" style={{ flex: 1 }} onClick={() => setPauseTarget(null)}>取消</button>
              <button className="btn btn-primary" style={{ flex: 1 }} onClick={() => onStatus(pauseTarget, "paused")}>确认暂停</button>
            </div>
          </div>
        </div>
      )}

      {/* 恢复确认弹窗（校验订阅/API/风控说明） */}
      {resumeTarget && (
        <div
          style={{ position: "fixed", inset: 0, background: "rgba(11,10,8,0.8)", backdropFilter: "blur(4px)", zIndex: 999, display: "flex", alignItems: "center", justifyContent: "center" }}
          onClick={(e) => { if (e.target === e.currentTarget) setResumeTarget(null); }}
        >
          <div style={{ width: 480, maxWidth: "92vw", background: "var(--surface-overlay)", border: "1px solid rgba(232,180,90,0.4)", borderRadius: 0, boxShadow: "0 16px 48px rgba(0,0,0,0.45)", padding: 24, display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ fontSize: 16, fontWeight: 700 }}>恢复跟单机器人？</div>
              <button className="btn btn-secondary" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => setResumeTarget(null)}>✕</button>
            </div>
            <div style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.8 }}>
              <strong style={{ color: "var(--fg)" }}>{resumeTarget.strategy_name}</strong> 恢复后将立即重新同步信号并开始跟单。
            </div>
            <div style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: 12, borderRadius: 0, background: "rgba(232,180,90,0.08)", border: "1px solid rgba(232,180,90,0.3)", fontSize: 12, color: "var(--warning)" }}>
              <span>⚠</span>
              <span>恢复前将校验：订阅状态 · API 权限 · 风控白名单</span>
            </div>
            <div style={{ display: "flex", gap: 12, marginTop: 6 }}>
              <button className="btn btn-secondary" style={{ flex: 1 }} onClick={() => setResumeTarget(null)}>取消</button>
              <button className="btn btn-primary" style={{ flex: 1 }} onClick={() => onStatus(resumeTarget, "active")}>确认恢复</button>
            </div>
          </div>
        </div>
      )}

      {/* M6 修改机器人配置（含固定金额/比例） */}
      {configTarget && (
        <div
          style={{ position: "fixed", inset: 0, background: "rgba(11,10,8,0.85)", zIndex: 999, display: "flex", alignItems: "center", justifyContent: "center" }}
          onClick={(e) => { if (e.target === e.currentTarget) setConfigTarget(null); }}
        >
          <div style={{ width: 460, maxWidth: "92vw", maxHeight: "88vh", overflowY: "auto", background: "var(--surface-overlay)", border: "1px solid var(--rule)", borderRadius: 0, boxShadow: "0 16px 48px rgba(0,0,0,0.45)", padding: 24, display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ fontSize: 16, fontWeight: 700 }}>修改「{configTarget.strategy_name}」配置</div>
              <button className="btn btn-secondary" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => setConfigTarget(null)}>✕</button>
            </div>
            <div style={{ color: "var(--muted)", fontSize: 12 }}>修改后立即生效，适用于后续新开仓位</div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <div>
                <label className="label">杠杆模式</label>
                <select className="input" value={cfgForm.leverage_mode} onChange={(e) => setCfgForm({ ...cfgForm, leverage_mode: e.target.value as "fixed" | "follow" | "max" })}>
                  <option value="fixed">固定杠杆</option>
                  <option value="follow">跟随交易员</option>
                  <option value="max">该币种最大</option>
                </select>
              </div>
              <div>
                <label className="label">{cfgForm.leverage_mode === "fixed" ? "杠杆（1-125x）" : "兜底杠杆（1-125x）"}</label>
                <input className="input" type="number" min={1} max={125} value={cfgForm.leverage} onChange={(e) => setCfgForm({ ...cfgForm, leverage: Number(e.target.value) })} />
              </div>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <div>
                <label className="label">保证金模式</label>
                <select className="input" value={cfgForm.margin_mode} onChange={(e) => setCfgForm({ ...cfgForm, margin_mode: e.target.value })}>
                  <option value="isolated">逐仓</option>
                  <option value="cross">全仓</option>
                </select>
              </div>
              <div>
                <label className="label">单笔开仓方式</label>
                <select className="input" value={cfgForm.amount_mode} onChange={(e) => setCfgForm({ ...cfgForm, amount_mode: e.target.value as "fixed" | "percent" | "position_ratio" })}>
                  <option value="percent">按比例</option>
                  <option value="position_ratio">按仓位比例（跟随带单员）</option>
                  <option value="fixed">固定名义价值</option>
                </select>
              </div>
            </div>
            <div>
              <label className="label">{cfgForm.amount_mode === "fixed" ? "每笔名义价值（USDT）" : cfgForm.amount_mode === "position_ratio" ? "兜底比例（%，信号无占比时）" : "单笔比例（%）"}</label>
              {cfgForm.amount_mode === "fixed" ? (
                <input className="input" type="number" min={1} value={cfgForm.fixed_amount_usdt} onChange={(e) => setCfgForm({ ...cfgForm, fixed_amount_usdt: Number(e.target.value) })} />
              ) : (
                <input className="input" type="number" min={1} max={100} value={cfgForm.percent} onChange={(e) => setCfgForm({ ...cfgForm, percent: Number(e.target.value) })} />
              )}
            </div>
            <div>
              <label className="label">单机器人最大保证金占用（USDT）</label>
              <input className="input" type="number" min={1} value={cfgForm.max_total_position_usdt} onChange={(e) => setCfgForm({ ...cfgForm, max_total_position_usdt: Number(e.target.value) })} />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <div>
                <label className="label">保证金预算（累计上限）</label>
                <select className="input" value={cfgForm.margin_budget_mode} onChange={(e) => setCfgForm({ ...cfgForm, margin_budget_mode: e.target.value as "none" | "fixed" | "equity_pct" })}>
                  <option value="none">不额外限制</option>
                  <option value="fixed">固定金额</option>
                  <option value="equity_pct">账户权益百分比</option>
                </select>
              </div>
              {cfgForm.margin_budget_mode !== "none" && (
                <div>
                  <label className="label">{cfgForm.margin_budget_mode === "fixed" ? "预算金额（USDT）" : "占账户总权益（%）"}</label>
                  <input className="input" type="number" min={1} max={cfgForm.margin_budget_mode === "equity_pct" ? 100 : undefined} value={cfgForm.margin_budget_value} onChange={(e) => setCfgForm({ ...cfgForm, margin_budget_value: Number(e.target.value) })} />
                </div>
              )}
            </div>
            <div style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: 12, borderRadius: 0, background: "rgba(232,180,90,0.08)", border: "1px solid rgba(232,180,90,0.3)", fontSize: 12, color: "var(--warning)" }}>
              <span>⚠</span>
              <span>修改杠杆/保证金模式将同步至交易所，已有持仓不追溯。单笔比例以机器人预算为基数（未设预算时为账户可用余额）；固定金额为每笔名义价值，保证金 = 名义 ÷ 杠杆，累计不超过预算，剩余不足一笔时跳过。</span>
            </div>
            {cfgMsg && <div style={{ color: "var(--danger)", fontSize: 13 }}>{cfgMsg}</div>}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 6 }}>
              <button className="btn btn-secondary" onClick={() => setConfigTarget(null)}>取消</button>
              <button className="btn btn-primary" onClick={onSaveConfig}>保存配置</button>
            </div>
          </div>
        </div>
      )}

      {/* 策略评分/评价 */}
      {ratingTarget && (
        <div
          style={{ position: "fixed", inset: 0, background: "rgba(11,10,8,0.85)", zIndex: 999, display: "flex", alignItems: "center", justifyContent: "center" }}
          onClick={(e) => { if (e.target === e.currentTarget) setRatingTarget(null); }}
        >
          <div style={{ width: 440, maxWidth: "92vw", background: "var(--surface-overlay)", border: "1px solid var(--rule)", borderRadius: 0, boxShadow: "0 16px 48px rgba(0,0,0,0.45)", padding: 24, display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ fontSize: 16, fontWeight: 700 }}>评价「{ratingTarget.strategy_name}」</div>
              <button className="btn btn-secondary" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => setRatingTarget(null)}>✕</button>
            </div>
            <div>
              <label className="label">评分</label>
              <div style={{ display: "flex", gap: 6 }}>
                {[1, 2, 3, 4, 5].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setRating(n)}
                    style={{ background: "none", border: "none", cursor: "pointer", fontSize: 24, color: n <= rating ? "#e8b45a" : "var(--tertiary)" }}
                    aria-label={`${n} 星`}
                  >★</button>
                ))}
              </div>
            </div>
            <div>
              <label className="label">评价（可选）</label>
              <textarea className="input" rows={3} maxLength={500} value={ratingComment} onChange={(e) => setRatingComment(e.target.value)} placeholder="跟单体验、回撤控制、执行速度…" />
            </div>
            {ratingMsg && <div style={{ fontSize: 12, color: ratingMsg.includes("已提交") ? "var(--success)" : "var(--danger)" }}>{ratingMsg}</div>}
            <div style={{ display: "flex", gap: 12 }}>
              <button className="btn btn-secondary" style={{ flex: 1 }} onClick={() => setRatingTarget(null)}>取消</button>
              <button className="btn btn-primary" style={{ flex: 1 }} onClick={onSubmitRating}>提交评价</button>
            </div>
          </div>
        </div>
      )}

      {/* 模拟盘重置：清空持仓快照，可指定新的初始资金 */}
      {resetTarget && (
        <div
          style={{ position: "fixed", inset: 0, background: "rgba(11,10,8,0.85)", zIndex: 999, display: "flex", alignItems: "center", justifyContent: "center" }}
          onClick={(e) => { if (e.target === e.currentTarget) setResetTarget(null); }}
        >
          <div style={{ width: 440, maxWidth: "92vw", background: "var(--surface-overlay)", border: "1px solid var(--rule)", borderRadius: 0, boxShadow: "0 16px 48px rgba(0,0,0,0.45)", padding: 24, display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ fontSize: 16, fontWeight: 700 }}>重置「{resetTarget.strategy_name}」模拟盘？</div>
              <button className="btn btn-secondary" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => setResetTarget(null)}>✕</button>
            </div>
            <div style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.8 }}>
              将清空该机器人的全部模拟持仓与盈亏记录，并按下方资金重新开始。历史订单保留可查。
            </div>
            <div>
              <label className="label">初始资金（USDT）</label>
              <input className="input" type="number" min={1} value={resetBalance} onChange={(e) => setResetBalance(Number(e.target.value))} />
            </div>
            {resetMsg && <div style={{ color: "var(--danger)", fontSize: 13 }}>{resetMsg}</div>}
            <div style={{ display: "flex", gap: 12, marginTop: 6 }}>
              <button className="btn btn-secondary" style={{ flex: 1 }} onClick={() => setResetTarget(null)}>取消</button>
              <button className="btn btn-primary" style={{ flex: 1 }} onClick={onResetPaper}>确认重置</button>
            </div>
          </div>
        </div>
      )}

      {/* M6 删除机器人：双重确认（需输入机器人名称） */}
      {deleteTarget && (
        <div
          style={{ position: "fixed", inset: 0, background: "rgba(11,10,8,0.85)", zIndex: 999, display: "flex", alignItems: "center", justifyContent: "center" }}
          onClick={(e) => { if (e.target === e.currentTarget) { setDeleteTarget(null); setConfirmText(""); } }}
        >
          <div style={{ width: 440, maxWidth: "92vw", background: "var(--surface-overlay)", border: "1px solid rgba(255,106,77,0.4)", borderRadius: 0, boxShadow: "0 16px 48px rgba(0,0,0,0.45)", padding: 24, display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ fontSize: 16, fontWeight: 700, color: "var(--danger)" }}>删除跟单机器人？</div>
              <button className="btn btn-secondary" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => { setDeleteTarget(null); setConfirmText(""); }}>✕</button>
            </div>
            <div style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.8 }}>
              即将删除「<strong style={{ color: "var(--danger)" }}>{deleteTarget.strategy_name}</strong>」。删除后该策略的跟单将立即停止，持仓与历史订单记录将被移除，此操作<strong style={{ color: "var(--danger)" }}>不可恢复</strong>。
            </div>
            <div>
              <label className="label">请输入机器人名称确认：<strong style={{ color: "var(--fg)" }}>{deleteTarget.strategy_name}</strong></label>
              <input
                className="input"
                placeholder={deleteTarget.strategy_name}
                value={confirmText}
                onChange={(e) => setConfirmText(e.target.value)}
              />
            </div>
            <div style={{ display: "flex", gap: 12 }}>
              <button className="btn btn-secondary" style={{ flex: 1 }} onClick={() => { setDeleteTarget(null); setConfirmText(""); }}>取消</button>
              <button
                className="btn btn-primary"
                style={{ flex: 1, background: "var(--danger)", color: "#fff", opacity: confirmText === deleteTarget.strategy_name ? 1 : 0.5, cursor: confirmText === deleteTarget.strategy_name ? "pointer" : "not-allowed" }}
                disabled={confirmText !== deleteTarget.strategy_name}
                onClick={onDelete}
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}
      {/* 失败订单详情弹窗：完整错误信息 */}
      {failDetail && (
        <div
          style={{ position: "fixed", inset: 0, background: "rgba(11,10,8,0.85)", zIndex: 999, display: "flex", alignItems: "center", justifyContent: "center" }}
          onClick={(e) => { if (e.target === e.currentTarget) setFailDetail(null); }}
        >
          <div style={{ width: 460, maxWidth: "92vw", background: "var(--surface-overlay)", border: "1px solid rgba(255,106,77,0.4)", borderRadius: 0, boxShadow: "0 16px 48px rgba(0,0,0,0.45)", padding: 24, display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ fontSize: 16, fontWeight: 700, color: "var(--danger)" }}>订单执行失败</div>
              <button className="btn btn-secondary" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => setFailDetail(null)}>✕</button>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, fontSize: 12 }}>
              <div>
                <div style={{ color: "var(--tertiary)", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.06em" }}>动作</div>
                <div style={{ marginTop: 2 }}>{failDetail.action.toUpperCase()} {failDetail.qty}</div>
              </div>
              <div>
                <div style={{ color: "var(--tertiary)", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.06em" }}>时间</div>
                <div style={{ marginTop: 2 }}>{localDateTime(failDetail.created_at ?? failDetail.executed_at)}</div>
              </div>
            </div>
            <div>
              <div style={{ color: "var(--tertiary)", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.06em" }}>失败原因</div>
              <div style={{ marginTop: 6, fontSize: 13, color: "var(--danger)", lineHeight: 1.7, wordBreak: "break-word", whiteSpace: "pre-wrap" }}>
                {failDetail.fail_reason || failDetail.failure_category || "未知原因"}
              </div>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 6 }}>
              <button className="btn btn-primary" style={{ padding: "6px 18px", fontSize: 12 }} onClick={() => setFailDetail(null)}>知道了</button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
