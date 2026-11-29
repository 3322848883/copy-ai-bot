"use client";

import { useRouter } from "next/navigation";
import { Fragment, useCallback, useEffect, useState } from "react";
import { apiFetch, tokenStore } from "@/lib/api";
import { useConfirm } from "@/components/ConfirmDialog";
import { useToast } from "@/components/Toast";

type Strategy = {
  id: number; trader_id: number; exchange: string; display_name: string; style: string; risk_rating: string;
  status: string; followers: number; roi_30d: number; roi_all: number; win_rate_30d: number; win_rate_all: number;
  max_drawdown: number; trading_days: number; collector_ready?: boolean;
  hide_position?: boolean | null;
  follow_enabled?: boolean;
  description?: string | null;
  name_customized?: boolean;
  is_follow?: boolean; created_at?: string;
};
type Trader = {
  id: number; exchange: string; trader_id: string; name: string; roi_7d: number; roi_30d: number; roi_all: number;
  win_rate_all: number; max_drawdown: number; trading_days: number; followers: number; collector_ready?: boolean;
  hide_position?: boolean | null; profit_usdt?: number | null;
};
type SearchResult = {
  leader_id: number | string; nick: string; roi_30d: number; win_rate_all: number; max_drawdown: number;
  followers: number; is_follow: boolean; is_full: boolean; style?: string; abstract?: string;
  markets?: string[]; min_follow_amount?: string; max_follow_amount?: string;
  hide_position?: boolean | null; is_pooled?: boolean;
};

const EXCHANGES = ["全部", "GATE", "BINANCE", "OKX", "BYBIT", "BITGET"];
const STYLE_OPTIONS = [
  { v: "trend", label: "趋势" },
  { v: "range", label: "震荡" },
  { v: "momentum", label: "动量" },
];
const RISK_OPTIONS = [
  { v: "low", label: "低" },
  { v: "mid", label: "中" },
  { v: "high", label: "高" },
];

/** G04 门槛：胜率≥55% · 回撤≤30% · 带单≥30天 */
function gatePassed(t: { win_rate_all: number; max_drawdown: number; trading_days: number }) {
  return t.win_rate_all >= 55 && t.max_drawdown <= 30 && t.trading_days >= 30;
}
function gateFailures(t: { win_rate_all: number; max_drawdown: number; trading_days: number }) {
  const out: string[] = [];
  if (t.win_rate_all < 55) out.push("胜率不足");
  if (t.max_drawdown > 30) out.push("回撤超标");
  if (t.trading_days < 30) out.push("天数不足");
  return out;
}

/** 仓位公开状态徽章：公开→模式A 可用；隐藏→仅模式B（API 镜像跟单）；null→未采集 */
function PosBadge({ hide }: { hide?: boolean | null }) {
  if (hide === true)
    return <span className="badge badge-warn" title="带单员隐藏当前持仓：模式A缺方向数据不可实盘开仓；仅模式B（API镜像）方向真实。上架后可开放跟单，方向由镜像提供">隐藏</span>;
  if (hide === false) return <span className="badge badge-ok" title="当前持仓公开：模式A（广场采集）可用">公开</span>;
  return <span className="badge badge-muted" title="尚未采集到持仓公开状态（detail 未拉过）">未知</span>;
}

/** M5 T5.4 信号源审核：交易所 Tab + G04 门槛 + 上架/强制上架 + G26 运维看板。 */
export default function AdminStrategiesPage() {
  const router = useRouter();
  const confirm = useConfirm();
  const toast = useToast();
  const [ex, setEx] = useState("全部");
  // ★ 待选池筛选：最低 30 日收益率（%）与最低收益额（USDT），空=不限
  const [minRoi, setMinRoi] = useState("");
  const [minProfit, setMinProfit] = useState("");
  const [listed, setListed] = useState<Strategy[]>([]);
  const [pending, setPending] = useState<Trader[]>([]);
  const [session, setSession] = useState<{ state?: string; follow_count?: number } | null>(null);

  // 上架弹窗状态
  const [listTarget, setListTarget] = useState<Trader | null>(null);
  const [customName, setCustomName] = useState("");
  const [style, setStyle] = useState("trend");
  const [riskRating, setRiskRating] = useState("mid");
  const [forceReason, setForceReason] = useState("");
  const [delistTarget, setDelistTarget] = useState<Strategy | null>(null);
  // ★ 已添加池编辑：自定义策略名称/介绍
  const [editTarget, setEditTarget] = useState<Strategy | null>(null);
  const [editName, setEditName] = useState("");
  const [editDesc, setEditDesc] = useState("");

  const [searchKw, setSearchKw] = useState("");
  const [searchEx, setSearchEx] = useState<"gate" | "binance" | "okx">("gate");
  const [searchResults, setSearchResults] = useState<SearchResult[] | null>(null);
  const [searchMsg, setSearchMsg] = useState("");
  const [searching, setSearching] = useState(false);
  const [syncing, setSyncing] = useState(false);

  // ★ M6 T8 设为数据源（进入审核流水线）：手动新增待选带单员 + 搜索结果导入
  const [impEx, setImpEx] = useState("gate");
  const [impId, setImpId] = useState("");
  const [impName, setImpName] = useState("");
  const [importing, setImporting] = useState(false);

  async function importSource(exchange: string, traderId: string, name?: string): Promise<boolean> {
    if (!traderId) return false;
    setImporting(true);
    let ok = false;
    try {
      const r = await apiFetch<{ ok: boolean; message?: string; already_listed?: boolean; collector_ready?: boolean }>(
        "/admin/v1/signals/import",
        { method: "POST", body: JSON.stringify({ exchange, trader_id: traderId, name: name || "", followers: 0 }) },
        tokenStore.adminAccess,
      );
      ok = !!r.ok;
      toast(r.ok ? "success" : "warn", r.message || (r.ok ? "已加入待选池，请在待选池完成审核上架" : "导入失败"));
      if (ok) {
        setImpId("");
        setImpName("");
        load();
      }
    } catch (e) {
      toast("error", e instanceof Error ? e.message : "导入失败");
    } finally {
      setImporting(false);
    }
    return ok;
  }

  const importFromSearch = async (r: SearchResult) => {
    const ok = await importSource(searchEx, String(r.leader_id), r.nick);
    // ★ 导入成功后原地标记「已入池」，避免重复点击（搜索结果不重新请求）
    if (ok) {
      setSearchResults((prev) =>
        prev ? prev.map((x) => (String(x.leader_id) === String(r.leader_id) ? { ...x, is_pooled: true } : x)) : prev,
      );
    }
  };

  const collectorTag = (t: { exchange?: string; collector_ready?: boolean }) =>
    t.collector_ready === false ? <span className="badge badge-warn">待接入采集</span> : null;

  async function syncProfiles() {
    setSyncing(true);
    try {
      const r = await apiFetch<{ mode: string; async?: boolean; task_id?: string; count?: number; note?: string }>(
        "/admin/v1/signals/sync",
        { method: "POST", body: JSON.stringify({}) },
        tokenStore.adminAccess,
      );
      toast("success", r.async ? "已触发全量画像同步（后台任务）" : `画像同步完成：${r.count ?? 0} 个带单员`);
      load();
    } catch (e) {
      toast("error", e instanceof Error ? e.message : "同步失败");
    } finally {
      setSyncing(false);
    }
  }

  const load = useCallback(async () => {
    try {
      const [l, p, s] = await Promise.all([
        apiFetch<{ items: Strategy[] }>("/admin/v1/signals", {}, tokenStore.adminAccess),
        apiFetch<{ items: Trader[] }>("/admin/v1/signals/pending", {}, tokenStore.adminAccess),
        apiFetch<{ state?: string; follow_count?: number }>("/admin/v1/signal-session/status", {}, tokenStore.adminAccess).catch(() => ({})),
      ]);
      setListed(l.items);
      setPending(p.items);
      setSession(s);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    if (!tokenStore.adminAccess) {
      router.push("/login");
      return;
    }
    load();
  }, [load, router]);

  const pendingFiltered = (ex === "全部" ? pending : pending.filter((t) => (t.exchange || "gate").toUpperCase() === ex))
    .filter((t) => {
      const roiFloor = parseFloat(minRoi);
      if (!Number.isNaN(roiFloor) && (t.roi_30d ?? 0) < roiFloor) return false;
      const profitFloor = parseFloat(minProfit);
      // 收益额缺失（来源未提供）时，仅在设置了收益额下限时排除
      if (!Number.isNaN(profitFloor) && (t.profit_usdt == null || t.profit_usdt < profitFloor)) return false;
      return true;
    });
  const listedFiltered = ex === "全部" ? listed : listed.filter((s) => (s.exchange || "gate").toUpperCase() === ex);

  async function setStatus(s: Strategy, status: string) {
    const label = status === "paused" ? "暂停" : status === "delisted" ? "下架" : "恢复";
    const ok = await confirm({
      title: `${label}策略`,
      message: `「${s.display_name}」${label}后将影响其下跟单机器人，确认${label}？`,
      danger: status !== "listed",
      confirmText: label,
    });
    if (!ok) return;
    try {
      await apiFetch(`/admin/v1/signals/${s.id}/status`, { method: "PATCH", body: JSON.stringify({ status }) }, tokenStore.adminAccess);
      toast("success", `「${s.display_name}」已${label}`);
      load();
    } catch (e) {
      toast("error", e instanceof Error ? e.message : "操作失败");
    }
  }

  // ★ 跟单阀门上移后台管理员：显式开关用户端是否可跟单（不再由隐藏仓位隐式推导）
  async function toggleFollow(s: Strategy) {
    const nextDisabled = s.follow_enabled !== false; // 当前=开放则转为关闭
    const label = nextDisabled ? "关闭跟单" : "开放跟单";
    const warn = s.hide_position === true ? "\n提示：该策略带单员隐藏仓位，关闭后用户将无法跟单；若模式A保留展示。" : "";
    const ok = await confirm({
      title: label,
      message: `「${s.display_name}」${label}。用户端广场将${nextDisabled ? "显示「暂未开放跟单」" : "可点「开启跟单」"}。${warn}`,
      danger: nextDisabled,
      confirmText: label,
    });
    if (!ok) return;
    try {
      await apiFetch(
        `/admin/v1/signals/${s.id}/follow_enabled`,
        { method: "PATCH", body: JSON.stringify({ enabled: !nextDisabled }) },
        tokenStore.adminAccess,
      );
      toast("success", `「${s.display_name}」已${label}`);
      load();
    } catch (e) {
      toast("error", e instanceof Error ? e.message : "操作失败");
    }
  }

  async function doList() {
    if (!listTarget) return;
    const passed = gatePassed(listTarget);
    const ok = await confirm({
      title: passed ? "确认上架？" : "强制上架（G04 豁免）",
      message: passed
        ? `「${listTarget.trader_id}」已通过 G04 门槛校验，上架后将出现在用户端策略广场`
        : `「${listTarget.trader_id}」未通过门槛（${gateFailures(listTarget).join(" / ")}）\n强制上架必须填写原因，并将写入审计日志`,
      danger: !passed,
      confirmText: passed ? "确认上架" : "强制上架",
    });
    if (!ok) return;
    try {
      const r = await apiFetch<{ id: number }>("/admin/v1/signals", {
        method: "POST",
        body: JSON.stringify({
          trader_id: listTarget.id,
          exchange: (ex === "全部" ? "gate" : ex.toLowerCase()),
          display_name: customName.trim() || listTarget.name,
          style,
          risk_rating: riskRating,
          force: !passed,
          force_reason: passed ? "" : forceReason,
        }),
      }, tokenStore.adminAccess);
      toast("success", passed ? `已上架 #${r.id} · G04 校验通过 · 已写入审计日志` : `已强制上架 #${r.id}（G04 留痕）`);
      setListTarget(null);
      setForceReason("");
      load();
    } catch (e) {
      toast("error", e instanceof Error ? e.message : "上架失败");
    }
  }

  async function doEdit() {
    if (!editTarget) return;
    const name = editName.trim();
    if (!name) {
      toast("error", "策略名称不能为空");
      return;
    }
    const ok = await confirm({
      title: "确认保存？",
      message: `更新「${editTarget.display_name}」的名称/介绍，用户端策略广场将同步显示。`,
      confirmText: "保存",
    });
    if (!ok) return;
    try {
      const r = await apiFetch<{ id: number; display_name: string }>(
        `/admin/v1/signals/${editTarget.id}`,
        { method: "PATCH", body: JSON.stringify({ display_name: name, description: editDesc }) },
        tokenStore.adminAccess,
      );
      toast("success", `「${r.display_name}」已更新`);
      setEditTarget(null);
      load();
    } catch (e) {
      toast("error", e instanceof Error ? e.message : "保存失败");
    }
  }

  async function doDelist() {
    if (!delistTarget) return;
    const ok = await confirm({
      title: "确认下架？",
      message: `下架「${delistTarget.display_name}」后：策略广场不再展示，已有跟单机器人暂停开仓，可正常平仓。`,
      danger: true,
      confirmText: "确认下架",
    });
    if (!ok) return;
    try {
      await apiFetch(`/admin/v1/signals/${delistTarget.id}/status`, { method: "PATCH", body: JSON.stringify({ status: "delisted" }) }, tokenStore.adminAccess);
      toast("success", `「${delistTarget.display_name}」已下架`);
      setDelistTarget(null);
      load();
    } catch (e) {
      toast("error", e instanceof Error ? e.message : "下架失败");
    }
  }

  async function onSearch() {
    const kw = searchKw.trim();
    if (!kw) return;
    setSearching(true);
    setSearchMsg("");
    try {
      const res = await apiFetch<{ ok: boolean; message?: string; items: SearchResult[]; source?: string }>(
        `/admin/v1/signal-session/search?keyword=${encodeURIComponent(kw)}&exchange=${searchEx}`,
        {},
        tokenStore.adminAccess
      );
      if (!res.ok) {
        setSearchMsg(res.message || "搜索失败");
        setSearchResults([]);
      } else {
        setSearchResults(res.items);
        setSearchMsg(
          res.message
            || (res.items.length === 0 ? "未找到匹配的带单员" : `找到 ${res.items.length} 个带单员`)
        );
      }
    } catch (e) {
      setSearchMsg(e instanceof Error ? e.message : "搜索失败");
      setSearchResults([]);
    } finally {
      setSearching(false);
    }
  }

  const riskBadge = (r: string) =>
    r === "high" ? <span className="badge badge-err">高</span> : r === "low" ? <span className="badge badge-ok">低</span> : <span className="badge badge-warn">中</span>;

  const statusBadge = (s: string) =>
    s === "listed" ? <span className="badge badge-ok">已上架</span> : s === "paused" ? <span className="badge badge-warn">已暂停</span> : <span className="badge badge-muted">已下架</span>;

  return (
    <div>
      {/* 同步画像 */}
      <div className="page-hdr">
        <div>
          <div className="page-eyebrow">SIGNAL REVIEW · 信号源审核</div>
          <h1 className="page-title">信号源审核<small>{pendingFiltered.length} 待审 · G04 门槛校验</small></h1>
        </div>
        <button className="btn btn-secondary" onClick={syncProfiles} disabled={syncing}>
          {syncing ? "同步中…" : "同步画像"}
        </button>
      </div>

      {/* 交易所 Tab */}
      <div className="ex-tabs">
        {EXCHANGES.map((e) => (
          <button key={e} className={`ex-tab${ex === e ? " active" : ""}`} onClick={() => setEx(e)}>{e}</button>
        ))}
      </div>

      {/* 待选池 */}
      <div className="panel">
        <div className="panel-hdr">
          <div className="panel-title"><span className="sec-dot"></span>待选池（候选带单员）</div>
          <span className="panel-sub">/admin/v1/signals/pending · 门槛：胜率≥55% · 回撤≤30% · 带单≥30天（G04） · 仓位：公开→模式A可用，隐藏→仅模式B</span>
        </div>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
          <span style={{ fontSize: 12, color: "var(--muted)" }}>筛选</span>
          <input
            className="input"
            type="number"
            style={{ width: 160 }}
            value={minRoi}
            onChange={(e) => setMinRoi(e.target.value)}
            placeholder="最低收益率 30日（%）"
          />
          <input
            className="input"
            type="number"
            style={{ width: 170 }}
            value={minProfit}
            onChange={(e) => setMinProfit(e.target.value)}
            placeholder="最低收益额（USDT）"
          />
          <button
            className="btn"
            onClick={() => { setMinRoi(""); setMinProfit(""); }}
            disabled={!minRoi && !minProfit}
          >
            重置
          </button>
          <span style={{ fontSize: 12, color: "var(--muted)" }}>
            当前 {pendingFiltered.length} / {pending.length}
          </span>
        </div>
        <div style={{ overflowX: "auto" }}>
          <table className="ftx-table">
            <thead>
              <tr><th className="num">#</th><th>带单员</th><th>仓位</th><th className="num">胜率</th><th className="num">30日收益</th><th className="num">收益额</th><th className="num">最大回撤</th><th className="num">带单天数</th><th>门槛</th><th className="num">跟单人数</th><th>操作</th></tr>
            </thead>
            <tbody>
              {pendingFiltered.length === 0 && (
                <tr><td colSpan={11} style={{ textAlign: "center", color: "var(--muted)" }}>暂无待选带单员</td></tr>
              )}
              {pendingFiltered.map((t, idx) => {
                const passed = gatePassed(t);
                const fails = gateFailures(t);
                return (
                  <tr key={t.id}>
                    <td className="num" style={{ color: "var(--muted)", fontSize: 12 }}>{idx + 1}</td>
                    <td style={{ fontFamily: "var(--font-geist-mono), monospace" }}>
                      {t.name}
                      <span style={{ marginLeft: 8, color: "var(--muted)", fontFamily: "inherit", fontSize: 11 }}>
                        · {t.exchange.toUpperCase()}
                      </span>
                      {collectorTag(t)}
                    </td>
                    <td><PosBadge hide={t.hide_position} /></td>
                    <td className="num" style={{ color: t.win_rate_all >= 55 ? "var(--success)" : "var(--danger)" }}>{t.win_rate_all.toFixed(1)}%</td>
                    <td className="num" style={{ color: t.roi_30d >= 0 ? "var(--success)" : "var(--danger)" }}>{t.roi_30d >= 0 ? "+" : ""}{t.roi_30d.toFixed(1)}%</td>
                    <td className="num" style={{ color: (t.profit_usdt ?? 0) >= 0 ? "var(--success)" : "var(--danger)" }}>
                      {t.profit_usdt == null ? "-" : `${t.profit_usdt >= 0 ? "+" : ""}${Math.round(t.profit_usdt).toLocaleString()}`}
                    </td>
                    <td className="num" style={{ color: t.max_drawdown > 30 ? "var(--danger)" : undefined }}>{t.max_drawdown.toFixed(1)}%</td>
                    <td className="num" style={{ color: t.trading_days < 30 ? "var(--danger)" : undefined }}>{t.trading_days}</td>
                    <td>
                      {passed
                        ? <span className="thresh pass">✓ 通过</span>
                        : <span className="thresh fail">✕ {fails.join(" / ")}</span>}
                    </td>
                    <td className="num">{t.followers || 0}</td>
                    <td>
                      <button
                        className={`action-link${passed ? "" : " danger"}`}
                        onClick={() => { setListTarget(t); setCustomName(t.name); setStyle("trend"); setRiskRating("mid"); setForceReason(""); }}
                      >
                        {passed ? "上架" : "强制上架"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* 新增待选带单员（★ M6 T8 设为数据源 · 进入审核流水线 · 对应5家交易所） */}
      <div className="panel">
        <div className="panel-hdr">
          <div className="panel-title"><span className="sec-dot"></span>新增待选带单员（设为数据源）</div>
          <span className="panel-sub">/admin/v1/signals/import · 写入该交易所待选池 → 审核上架 → 用户建机器人</span>
        </div>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <select className="select" style={{ width: 150 }} value={impEx} onChange={(e) => setImpEx(e.target.value.toLowerCase())}>
            {EXCHANGES.filter((e) => e !== "全部").map((e) => (
              <option key={e} value={e.toLowerCase()}>
                {e} {e === "GATE" || e === "BINANCE" || e === "OKX" ? "" : "(待接入采集)"}
              </option>
            ))}
          </select>
          <input
            className="input"
            style={{ flex: 1, maxWidth: 260 }}
            placeholder={impEx === "binance" ? "币安 portfolioId（纯数字，如 5075281354358777856）" : impEx === "okx" ? "OKX uniqueName（如 E1E1885A7FC500D3）" : "带单员 ID（如 Gate leader_id）"}
            value={impId}
            onChange={(e) => setImpId(e.target.value)}
          />
          <input className="input" style={{ flex: 1, maxWidth: 260 }} placeholder="昵称（可选，币安留空则由后台自动抓取）" value={impName} onChange={(e) => setImpName(e.target.value)} />
          <button className="btn btn-primary" onClick={() => importSource(impEx, impId.trim(), impName.trim())} disabled={importing || !impId.trim()}>
            {importing ? "导入中…" : "加入待选池"}
          </button>
        </div>
        <div style={{ color: "var(--muted)", fontSize: 12, marginTop: 8 }}>
          提示：GATE 自动采集带单广场；BINANCE 每日同步官方带单榜；OKX 每日同步公开带单榜（01:30），新面孔自动进入待选池（只入池、不自动上架）。币安手动导入时会先用官方接口校验 portfolioId，通过后自动触发后台回填（昵称、收益曲线、平仓历史，约 1 分钟可用）；OKX 导入后自动回填画像与平仓历史；其余交易所仅人工录入待选池。
        </div>
      </div>

      {/* 已添加池 */}
      <div className="panel">
        <div className="panel-hdr">
          <div className="panel-title"><span className="sec-dot"></span>已添加池（线上策略）</div>
          <span className="panel-sub">/admin/v1/signals · add/pause/resume/delist</span>
        </div>
        <div style={{ overflowX: "auto" }}>
          <table className="ftx-table">
            <thead>
              <tr><th className="num">#</th><th>策略名</th><th>仓位</th><th>风格</th><th>风险</th><th className="num">30日收益</th><th className="num">跟单人数</th><th>状态</th><th>跟单</th><th>操作</th></tr>
            </thead>
            <tbody>
              {listedFiltered.length === 0 && (
                <tr><td colSpan={10} style={{ textAlign: "center", color: "var(--muted)" }}>暂无已上架策略</td></tr>
              )}
              {listedFiltered.map((s, idx) => (
                <tr key={s.id}>
                  <td className="num" style={{ color: "var(--muted)", fontSize: 12 }}>{idx + 1}</td>
                  <td style={{ fontFamily: "var(--font-geist-mono), monospace" }}>
                    {s.display_name}
                    {s.is_follow && <span className="badge badge-ok" style={{ marginLeft: 8, fontSize: 10 }}>已跟单</span>}
                    {collectorTag(s)}
                  </td>
                  <td><PosBadge hide={s.hide_position} /></td>
                  <td>{STYLE_OPTIONS.find((o) => o.v === s.style)?.label || s.style}</td>
                  <td>{riskBadge(s.risk_rating)}</td>
                  <td className="num" style={{ color: s.roi_30d >= 0 ? "var(--success)" : "var(--danger)" }}>{s.roi_30d >= 0 ? "+" : ""}{s.roi_30d.toFixed(1)}%</td>
                  <td className="num">{s.followers || 0}</td>
                  <td>{statusBadge(s.status)}</td>
                  <td>
                    {s.follow_enabled === false ? (
                      <span className="badge badge-muted" title="跟单未开放，用户端广场显示「暂未开放跟单」">未开放</span>
                    ) : (
                      <span className="badge badge-ok" title="跟单开放中，用户端广场可「开启跟单」">开放</span>
                    )}{" "}
                    <button className="action-link" onClick={() => toggleFollow(s)} style={{ fontSize: 12 }}>
                      {s.follow_enabled === false ? "开放" : "关闭"}
                    </button>
                  </td>
                  <td>
                    <button className="action-link" onClick={() => { setEditTarget(s); setEditName(s.display_name); setEditDesc(s.description || ""); }}>编辑</button>
                    {" · "}
                    {s.status === "listed" ? (
                      <button className="action-link" onClick={() => setStatus(s, "paused")}>暂停</button>
                    ) : s.status === "paused" ? (
                      <button className="action-link" onClick={() => setStatus(s, "listed")}>恢复</button>
                    ) : (
                      <button className="action-link" onClick={() => setStatus(s, "listed")}>重新上架</button>
                    )}
                    {" · "}
                    <button className="action-link danger" onClick={() => setDelistTarget(s)}>下架</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* G26 运维看板 */}
      <div className="panel">
        <div className="panel-hdr">
          <div className="panel-title"><span className="sec-dot"></span>运维看板</div>
          <span className="panel-sub">信号源采集会话 · 模式 A</span>
        </div>
        <div className="ops-grid">
          <div className="ops-card">
            <div className="ops-head">
              <span className="ops-name">信号源会话</span>
              <span className="badge badge-info">模式 A · 爬虫</span>
            </div>
            <div className="ops-grid2">
              <div><div className="ops-f">会话状态</div><div className="ops-v">{session?.state || "—"}</div></div>
              <div><div className="ops-f">跟单数</div><div className="ops-v">{session?.follow_count ?? "—"}</div></div>
              <div><div className="ops-f">采集状态</div><div className="ops-v"><span className={`ws-dot ${session?.state === "logged_in" ? "ws-online" : session?.state ? "ws-reconnect" : "ws-offline"}`}></span> {session?.state === "logged_in" ? "在线" : session?.state ? "连接中" : "未启动"}</div></div>
            </div>
          </div>
        </div>
      </div>

      {/* 搜索带单员（只展示，不跟单） */}
      <div className="panel">
        <div className="panel-hdr">
          <div className="panel-title"><span className="sec-dot"></span>搜索带单员</div>
          <span className="panel-sub">signal-session/search · Gate 按昵称/ID；币安按昵称（榜单）或 portfolioId；OKX 按昵称（榜单前 180）或 uniqueName</span>
        </div>
        <div style={{ display: "flex", gap: 10, marginBottom: 12 }}>
          <select className="select" style={{ width: 130 }} value={searchEx} onChange={(e) => { setSearchEx(e.target.value as "gate" | "binance" | "okx"); setSearchResults(null); setSearchMsg(""); }}>
            <option value="gate">GATE</option>
            <option value="binance">BINANCE</option>
            <option value="okx">OKX</option>
          </select>
          <input
            className="input"
            style={{ flex: 1, maxWidth: 360 }}
            value={searchKw}
            onChange={(e) => setSearchKw(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && onSearch()}
            placeholder={
              searchEx === "binance"
                ? "昵称（榜单前 300 名）或 portfolioId，如 4908633203782592768"
                : searchEx === "okx"
                  ? "昵称（榜单前 180 名）或 uniqueName，如 E1E1885A7FC500D3"
                  : "输入带单员昵称或 ID，如：风懃"
            }
          />
          <button className="btn btn-primary" onClick={onSearch} disabled={searching || !searchKw.trim()}>
            {searching ? "搜索中…" : "搜索"}
          </button>
        </div>
        {searchMsg && <div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 10 }}>{searchMsg}</div>}
        {searchResults !== null && searchResults.length > 0 && (
          <div style={{ overflowX: "auto" }}>
            <table className="ftx-table">
              <thead>
                <tr><th className="num">#</th><th>leader_id</th><th>昵称</th><th>仓位</th><th className="num">30日收益</th><th className="num">胜率</th><th className="num">回撤</th><th className="num">跟单人数</th><th>状态</th><th>操作</th></tr>
              </thead>
              <tbody>
                {searchResults.map((r, idx) => (
                  <Fragment key={String(r.leader_id)}>
                    <tr>
                      <td className="num" style={{ color: "var(--muted)", fontSize: 12 }}>{idx + 1}</td>
                      <td style={{ fontFamily: "var(--font-geist-mono), monospace" }}>{r.leader_id}</td>
                      <td style={{ fontWeight: 600 }}>{r.nick}</td>
                      <td><PosBadge hide={r.hide_position} /></td>
                      <td className="num">{r.roi_30d.toFixed(2)}%</td>
                      <td className="num">{r.win_rate_all.toFixed(1)}%</td>
                      <td className="num">{r.max_drawdown.toFixed(1)}%</td>
                      <td className="num">{r.followers}</td>
                      <td>
                        {r.is_pooled
                          ? <span style={{ color: "var(--success)" }}>已入池</span>
                          : r.is_follow
                            ? <span style={{ color: "var(--success)" }}>已跟单</span>
                            : r.is_full
                              ? <span style={{ color: "var(--warning)" }}>已满员</span>
                              : <span style={{ color: "var(--muted)" }}>未跟单</span>}
                      </td>
                      <td>
                        <button
                          className="action-link"
                          disabled={importing || r.is_pooled}
                          onClick={() => importFromSearch(r)}
                        >
                          {r.is_pooled ? "已入池" : "设为数据源"}
                        </button>
                      </td>
                    </tr>
                    {r.style && (
                      <tr style={{ background: "var(--surface-hover)" }}>
                        <td colSpan={10} style={{ color: "var(--muted)", paddingTop: 6, paddingBottom: 6 }}>
                          <div style={{ lineHeight: 1.7 }}>
                            <div><b style={{ color: "var(--fg)" }}>风格</b>：{r.style.replace(/\|/g, " / ")}　<b style={{ color: "var(--fg)" }}>跟单区间</b>：{r.min_follow_amount || "-"} ~ {r.max_follow_amount || "-"} USDT</div>
                            {r.abstract && <div style={{ marginTop: 2 }}><b style={{ color: "var(--fg)" }}>简介</b>：{r.abstract}</div>}
                            {r.markets && r.markets.length > 0 && <div style={{ marginTop: 2 }}><b style={{ color: "var(--fg)" }}>交易标的</b>：{(r.markets as string[]).join("、")}</div>}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 上架 / 强制上架弹窗 */}
      {listTarget && (
        <div className="modal-overlay">
          <div className={`modal${gatePassed(listTarget) ? "" : " danger"}`}>
            <div className="modal-hdr">
              <div className="modal-title" style={{ color: gatePassed(listTarget) ? undefined : "var(--danger)" }}>
                {gatePassed(listTarget) ? "确认上架？" : "强制上架（G04 豁免）"}
              </div>
              <button className="modal-close" onClick={() => setListTarget(null)}>✕</button>
            </div>
            <div style={{ fontSize: 12, color: "var(--muted)" }}>
              {gatePassed(listTarget) ? (
                <><strong style={{ color: "var(--fg)" }}>{listTarget.name}</strong> 已通过 G04 门槛校验，上架后将出现在用户端策略广场</>
              ) : (
                <><strong style={{ color: "var(--danger)" }}>{listTarget.name}</strong> 未通过门槛校验（{gateFailures(listTarget).join(" / ")}）。强制上架必须填写原因，并将写入审计日志。</>
              )}
              <div style={{ marginTop: 6 }}>
                {listTarget.hide_position === true ? (
                  <span style={{ color: "var(--warning)" }}>
                    ⚠ 该带单员隐藏当前持仓：模式A无方向数据，<strong>不能在此上架</strong>。
                    请用跟单账户关注该带单员（系统自动以模式B上架，方向数据真实），或放弃上架。
                  </span>
                ) : listTarget.hide_position === false ? (
                  <span style={{ color: "var(--success)" }}>✓ 该带单员公开当前持仓：模式A（公开广场采集）可用。</span>
                ) : (
                  <span>仓位公开状态未知（尚未采集）：上架后信号时将实时补拉方向。</span>
                )}
              </div>
            </div>
            {!gatePassed(listTarget) && (
              <div className="warn-note"><span>⚠</span><span>强制上架绕过 G04 门槛，将承担额外的信号质量风险，请审慎操作</span></div>
            )}
            <div className="field">
              <label className="field-label">策略名称（默认「昵称（id）」，可自定义）</label>
              <input
                className="input"
                value={customName}
                maxLength={64}
                onChange={(e) => setCustomName(e.target.value)}
                placeholder={listTarget.name}
              />
            </div>
            <div className="field" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <div>
                <label className="field-label">风格</label>
                <select className="select" value={style} onChange={(e) => setStyle(e.target.value)}>
                  {STYLE_OPTIONS.map((o) => <option key={o.v} value={o.v}>{o.label}</option>)}
                </select>
              </div>
              <div>
                <label className="field-label">风险评级</label>
                <select className="select" value={riskRating} onChange={(e) => setRiskRating(e.target.value)}>
                  {RISK_OPTIONS.map((o) => <option key={o.v} value={o.v}>{o.label}</option>)}
                </select>
              </div>
            </div>
            {!gatePassed(listTarget) && (
              <div className="field">
                <label className="field-label">强制上架原因（必填）</label>
                <textarea className="input" placeholder="例：实盘观察 2 周，胜率波动系短线止损策略导致…" value={forceReason} onChange={(e) => setForceReason(e.target.value)} />
              </div>
            )}
            <div className="modal-btn-row">
              <button className="btn btn-secondary" style={{ flex: 1 }} onClick={() => setListTarget(null)}>取消</button>
              <button
                className={`btn ${gatePassed(listTarget) ? "btn-primary" : "btn-danger"}`}
                style={{ flex: 1 }}
                onClick={doList}
                disabled={
                  listTarget.hide_position === true ||
                  (!gatePassed(listTarget) && !forceReason)
                }
              >
                {gatePassed(listTarget) ? "确认上架" : "强制上架"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 编辑策略弹窗（★ 自定义名称/介绍，用户端广场同步显示） */}
      {editTarget && (
        <div className="modal-overlay">
          <div className="modal">
            <div className="modal-hdr">
              <div className="modal-title">编辑策略</div>
              <button className="modal-close" onClick={() => setEditTarget(null)}>✕</button>
            </div>
            <div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 12 }}>
              自定义名称/介绍将同步到用户端策略广场。模式B（自动跟单）策略改过名称后，同步不再覆盖。
            </div>
            <div className="field">
              <label className="field-label">策略名称（用户端显示）</label>
              <input className="input" value={editName} maxLength={64} onChange={(e) => setEditName(e.target.value)} />
            </div>
            <div className="field">
              <label className="field-label">策略介绍（用户端详情页显示，可留空）</label>
              <textarea className="input" rows={4} placeholder="介绍该策略的交易风格、适用场景等…" value={editDesc} onChange={(e) => setEditDesc(e.target.value)} />
            </div>
            <div className="modal-btn-row">
              <button className="btn btn-secondary" style={{ flex: 1 }} onClick={() => setEditTarget(null)}>取消</button>
              <button className="btn btn-primary" style={{ flex: 1 }} onClick={doEdit}>保存</button>
            </div>
          </div>
        </div>
      )}

      {/* 下架弹窗 */}
      {delistTarget && (
        <div className="modal-overlay">
          <div className="modal danger">
            <div className="modal-hdr">
              <div className="modal-title" style={{ color: "var(--danger)" }}>确认下架？</div>
              <button className="modal-close" onClick={() => setDelistTarget(null)}>✕</button>
            </div>
            <div style={{ fontSize: 12, color: "var(--muted)" }}>
              下架 <strong style={{ color: "var(--danger)" }}>{delistTarget.display_name}</strong> 后：策略广场不再展示，<strong style={{ color: "var(--fg)" }}>已有跟单机器人暂停开仓，可正常平仓</strong>。
            </div>
            <div className="modal-btn-row">
              <button className="btn btn-secondary" style={{ flex: 1 }} onClick={() => setDelistTarget(null)}>取消</button>
              <button className="btn btn-danger" style={{ flex: 1 }} onClick={doDelist}>确认下架</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
