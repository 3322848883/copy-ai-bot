"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { apiFetch, tokenStore } from "@/lib/api";

type FollowStrategy = {
  id: number;
  display_name: string;
  style: string;
  max_drawdown: number;
  exchange?: string;
};

const STYLE_LABEL: Record<string, string> = { trend: "趋势", range: "震荡", momentum: "动量" };
const STYLE_TAG: Record<string, string> = { trend: "tag-trend", range: "tag-range", momentum: "tag-momentum" };

const RATIO_OPTIONS: Array<{ label: string; mode: "fixed" | "percent" | "position_ratio"; value: number | null }> = [
  { label: "固定名义价值", mode: "fixed", value: null },
  { label: "按仓位比例（跟随带单员）", mode: "position_ratio", value: null },
  { label: "单笔 10%", mode: "percent", value: 10 },
  { label: "单笔 20%", mode: "percent", value: 20 },
  { label: "单笔 30%", mode: "percent", value: 30 },
  { label: "单笔 50%", mode: "percent", value: 50 },
];

/** ★ 跟单弹窗（策略广场 / 策略详情共用，保证两处设置完全一致）：
 *  杠杆倍数 / 保证金模式 / 开仓方式（固定名义价值 / 比例 / 跟随仓位）/ 保证金预算 / 模拟盘 / 风控提示 / 首次跟单风险揭示确认。 */
export default function FollowModal({
  strategy,
  onClose,
}: {
  strategy: FollowStrategy | null;
  onClose: () => void;
}) {
  const router = useRouter();
  const [form, setForm] = useState({
    leverage: 10,
    leverageMode: "fixed" as "fixed" | "follow" | "max",
    margin_mode: "isolated",
    ratio: "单笔 20%",
    fixedAmount: 500,
    fallbackPercent: 20,
    syncOnJoin: "new_only" as "new_only" | "sync_existing",
    maxNotional: 10000,
    budgetMode: "none" as "none" | "fixed" | "equity_pct",
    budgetValue: 1000,
    paper: false,
    paperStartBalance: 10000,
  });
  const [formMsg, setFormMsg] = useState("");
  // ★ 多账户扩容：同一交易所可绑定多个 API Key，跟单时可选择用哪个账户
  const [boundKeys, setBoundKeys] = useState<Array<{ id: number; exchange: string; label?: string | null }>>([]);
  const [apiKeyId, setApiKeyId] = useState<number | null>(null);
  // ★ 同一交易账户已被多少机器人使用（仅推荐提示，不阻止创建）
  const [botUsage, setBotUsage] = useState<Record<number, number>>({});
  const strategyId = strategy?.id;
  const strategyExchange = strategy?.exchange;
  useEffect(() => {
    if (!tokenStore.access) return;
    apiFetch<{ items: Array<{ api_key_id?: number | null; paper?: boolean; status?: string }> }>("/v1/bots", {}, tokenStore.access)
      .then((r) => {
        const usage: Record<number, number> = {};
        for (const b of r.items ?? []) {
          if (b.paper || !b.api_key_id || b.status === "stopped") continue;
          usage[b.api_key_id] = (usage[b.api_key_id] ?? 0) + 1;
        }
        setBotUsage(usage);
      })
      .catch(() => setBotUsage({}));
  }, [strategyId]);
  useEffect(() => {
    if (!tokenStore.access) return;
    apiFetch<{ items: Array<{ id: number; exchange: string; label?: string | null }> }>("/v1/apikeys", {}, tokenStore.access)
      .then((r) => {
        const items = r.items ?? [];
        setBoundKeys(items);
        const pool = strategyExchange ? items.filter((k) => k.exchange === strategyExchange) : items;
        setApiKeyId(pool[0]?.id ?? null);
      })
      .catch(() => setBoundKeys([]));
  }, [strategyId, strategyExchange]);
  if (!strategy) return null;
  const s = strategy;
  const keyPool = s.exchange ? boundKeys.filter((k) => k.exchange === s.exchange) : boundKeys;

  async function createBot() {
    setFormMsg("");
    try {
      if (!tokenStore.access) {
        router.push("/login");
        return;
      }
      // ★ 首次跟单强制确认风险揭示（后端 create_bot 亦强制校验）
      if (!tokenStore.riskAccepted) {
        if (!window.confirm("跟单交易具有高风险，可能导致全部本金损失。\n阅读并同意《服务条款》与《风险揭示》后，确认继续？")) {
          return;
        }
        try {
          await apiFetch("/v1/auth/accept-risk-disclosure", { method: "POST" }, tokenStore.access);
          tokenStore.setRiskAccepted(true);
        } catch {
          setFormMsg("风险揭示确认失败，请稍后再试");
          return;
        }
      }
      let keys = boundKeys;
      if (keys.length === 0) {
        const r = await apiFetch<{ items: Array<{ id: number; exchange: string; label?: string | null }> }>("/v1/apikeys", {}, tokenStore.access);
        keys = r.items ?? [];
        setBoundKeys(keys);
      }
      // ★ 与后端跨所校验保持一致：实盘只能用策略所属交易所的 API Key；多账户按选择命中
      const pool = s.exchange ? keys.filter((k) => k.exchange === s.exchange) : keys;
      const key = pool.find((k) => k.id === apiKeyId) ?? pool[0] ?? (s.exchange ? undefined : keys[0]);
      // ★ 模拟盘不触达交易所，无需 API Key；实盘必须绑定
      if (!key && !form.paper) {
        setFormMsg(`请先到「我的账户」绑定 ${(s.exchange ?? "对应交易所").toUpperCase()} API Key 后再开启实盘跟单，或勾选模拟盘免 Key 体验`);
        return;
      }
      const exchange = s.exchange ?? key?.exchange ?? "gate";
      if (form.paper && !(form.paperStartBalance > 0)) {
        setFormMsg("请输入大于 0 的模拟盘初始资金");
        return;
      }
      const ratio = RATIO_OPTIONS.find((o) => o.label === form.ratio) ?? RATIO_OPTIONS[2];
      if (ratio.mode === "fixed" && !(form.fixedAmount > 0)) {
        setFormMsg("请输入大于 0 的固定跟单金额");
        return;
      }
      if (ratio.mode === "fixed" && form.budgetMode === "fixed" && form.fixedAmount / Math.max(form.leverage, 1) > form.budgetValue) {
        setFormMsg("每笔名义价值按当前杠杆所需保证金超过机器人保证金预算");
        return;
      }
      if (ratio.mode === "position_ratio" && !(form.fallbackPercent > 0 && form.fallbackPercent <= 100)) {
        setFormMsg("兜底比例需在 1-100 之间");
        return;
      }
      if (!(form.maxNotional > 0)) {
        setFormMsg("请输入大于 0 的最大保证金占用");
        return;
      }
      if (form.budgetMode === "fixed" && !(form.budgetValue > 0)) {
        setFormMsg("请输入大于 0 的保证金预算");
        return;
      }
      if (form.budgetMode === "equity_pct" && !(form.budgetValue > 0 && form.budgetValue <= 100)) {
        setFormMsg("权益百分比预算需在 1-100 之间");
        return;
      }
      await apiFetch(
        "/v1/bots",
        {
          method: "POST",
          body: JSON.stringify({
            strategy_id: s.id, exchange,
            api_key_id: key?.id ?? null,
            amount_mode: ratio.mode,
            percent: ratio.mode === "percent" ? ratio.value : ratio.mode === "position_ratio" ? form.fallbackPercent : null,
            fixed_amount_usdt: ratio.mode === "fixed" ? form.fixedAmount : null,
            leverage: form.leverage,
            leverage_mode: form.leverageMode,
            sync_on_join: form.syncOnJoin,
            margin_mode: form.margin_mode,
            max_total_position_usdt: form.maxNotional,
            margin_budget_mode: form.budgetMode,
            margin_budget_value: form.budgetMode === "none" ? null : form.budgetValue,
            paper: form.paper,
            paper_start_balance: form.paper ? form.paperStartBalance : null,
          }),
        },
        tokenStore.access
      );
      setFormMsg("跟单机器人已创建");
      setTimeout(() => { onClose(); router.push("/bots"); }, 900);
    } catch (e) {
      setFormMsg(e instanceof Error ? e.message : "创建失败");
    }
  }

  return (
    <div
      style={{ position: "fixed", inset: 0, background: "rgba(11,10,8,0.8)", backdropFilter: "blur(4px)", zIndex: 999, display: "flex", alignItems: "center", justifyContent: "center" }}
      onClick={(e) => { if (e.target === e.currentTarget) { onClose(); setFormMsg(""); } }}
    >
      <div style={{ width: 520, maxWidth: "92vw", maxHeight: "88vh", overflowY: "auto", background: "var(--surface-overlay)", border: "1px solid var(--rule)", borderRadius: 10, boxShadow: "0 16px 48px rgba(0,0,0,0.45)", padding: 24, display: "flex", flexDirection: "column", gap: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ fontSize: 16, fontWeight: 700 }}>开启跟单</div>
          <button className="btn btn-secondary" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => { onClose(); setFormMsg(""); }}>✕</button>
        </div>
        <div style={{ fontSize: 12, color: "var(--muted)", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {strategy.display_name} · <span className={`tag ${STYLE_TAG[strategy.style] ?? ""}`}>{STYLE_LABEL[strategy.style] ?? strategy.style}</span>
          <span className="badge badge-ok">运行中</span>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div>
            <label className="label">杠杆模式</label>
            <select className="input" value={form.leverageMode} onChange={(e) => setForm({ ...form, leverageMode: e.target.value as "fixed" | "follow" | "max" })}>
              <option value="fixed">固定杠杆</option>
              <option value="follow">跟随交易员杠杆</option>
              <option value="max">该币种最大杠杆</option>
            </select>
          </div>
          <div>
            <label className="label">{form.leverageMode === "fixed" ? "杠杆倍数" : "兜底杠杆（信号/接口取不到时）"}</label>
            <select className="input" value={form.leverage} disabled={form.leverageMode !== "fixed"} onChange={(e) => setForm({ ...form, leverage: Number(e.target.value) })}>
              {[125, 100, 50, 20, 10, 5, 3, 1].map((lv) => <option key={lv} value={lv}>{lv}×</option>)}
            </select>
          </div>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div>
            <label className="label">保证金模式</label>
            <select className="input" value={form.margin_mode} onChange={(e) => setForm({ ...form, margin_mode: e.target.value })}>
              <option value="isolated">逐仓</option>
              <option value="cross">全仓</option>
            </select>
          </div>
          <div>
            <label className="label">交易账户（同交易所多账户时选择）</label>
            <select
              className="input"
              value={apiKeyId ?? ""}
              onChange={(e) => setApiKeyId(e.target.value ? Number(e.target.value) : null)}
              disabled={keyPool.length <= 1}
            >
              {keyPool.length === 0 && <option value="">未绑定（需先绑定 API）</option>}
              {keyPool.map((k) => (
                <option key={k.id} value={k.id}>
                  {(k.label || "默认账户")} · #{k.id}
                </option>
              ))}
            </select>
          </div>
        </div>
        {!form.paper && apiKeyId != null && (botUsage[apiKeyId] ?? 0) > 0 && (
          <div style={{ fontSize: 12, color: "var(--warning)", padding: "8px 12px", borderRadius: 6, background: "rgba(232,180,90,0.08)", border: "1px solid rgba(232,180,90,0.3)" }}>
            该交易账户已有 {botUsage[apiKeyId]} 个跟单机器人在使用。推荐一个账户只跟一个策略：
            多策略共用账户时，杠杆/保证金模式需保持一致，且单个策略的仓位无法独立核对。
          </div>
        )}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div>
            <label className="label">单笔开仓比例</label>
            <select className="input" value={form.ratio} onChange={(e) => setForm({ ...form, ratio: e.target.value })}>
              {RATIO_OPTIONS.map((o) => <option key={o.label} value={o.label}>{o.label}</option>)}
            </select>
          </div>
          {form.ratio === "固定名义价值" && (
            <div>
              <label className="label">每笔名义价值（USDT）</label>
              <input
                className="input"
                type="number" min={1}
                value={form.fixedAmount}
                onChange={(e) => setForm({ ...form, fixedAmount: Number(e.target.value) })}
                placeholder="例：500"
              />
            </div>
          )}
          {RATIO_OPTIONS.find((o) => o.label === form.ratio)?.mode === "position_ratio" && (
            <div>
              <label className="label">兜底比例（信号无仓位占比时）</label>
              <input
                className="input"
                type="number" min={1} max={100}
                value={form.fallbackPercent}
                onChange={(e) => setForm({ ...form, fallbackPercent: Number(e.target.value) })}
                placeholder="默认 20%"
              />
            </div>
          )}
        </div>
        {RATIO_OPTIONS.find((o) => o.label === form.ratio)?.mode === "percent" && (
          <div style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.6 }}>
            {form.budgetMode !== "none"
              ? `单笔保证金 = 机器人预算 × ${RATIO_OPTIONS.find((o) => o.label === form.ratio)?.value ?? 0}%（例：预算 2000 × 20% = 400，再乘杠杆得到名义仓位）`
              : "未设置保证金预算时，单笔保证金 = 账户可用余额 × 该比例；设置预算后改为以机器人预算为基数"}
          </div>
        )}
        {RATIO_OPTIONS.find((o) => o.label === form.ratio)?.mode === "fixed" && (
          <div style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.6 }}>
            {form.budgetMode === "fixed"
              ? `每笔名义 ${form.fixedAmount} USDT，按 ${form.leverage}x 约需 ${(form.fixedAmount / Math.max(form.leverage, 1)).toFixed(2)} USDT 保证金，累计不超过 ${form.budgetValue} USDT（约 ${Math.max(1, Math.floor(form.budgetValue / Math.max(form.fixedAmount / Math.max(form.leverage, 1), 0.01)))} 笔）；剩余不足一笔时跳过`
              : form.budgetMode === "equity_pct"
                ? `每笔名义 ${form.fixedAmount} USDT，按 ${form.leverage}x 约需 ${(form.fixedAmount / Math.max(form.leverage, 1)).toFixed(2)} USDT 保证金，累计不超过账户权益的 ${form.budgetValue}%；剩余不足一笔时跳过`
                : `每笔名义 ${form.fixedAmount} USDT，保证金 = 名义 ÷ 杠杆（未设置预算，仅受账户可用余额与 90% 敞口约束）`}
          </div>
        )}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div>
            <label className="label">保证金预算（累计上限）</label>
            <select className="input" value={form.budgetMode} onChange={(e) => setForm({ ...form, budgetMode: e.target.value as "none" | "fixed" | "equity_pct" })}>
              <option value="none">不额外限制（仅受账户 90% 敞口约束）</option>
              <option value="fixed">固定金额</option>
              <option value="equity_pct">账户权益百分比</option>
            </select>
          </div>
          {form.budgetMode !== "none" && (
            <div>
              <label className="label">{form.budgetMode === "fixed" ? "预算金额（USDT）" : "占账户总权益（%）"}</label>
              <input
                className="input"
                type="number" min={1} max={form.budgetMode === "equity_pct" ? 100 : undefined}
                value={form.budgetValue}
                onChange={(e) => setForm({ ...form, budgetValue: Number(e.target.value) })}
                placeholder={form.budgetMode === "fixed" ? "例：1000" : "例：20"}
              />
            </div>
          )}
        </div>
        {form.budgetMode !== "none" && (
          <div style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.6 }}>
            该机器人累计最多占用这份保证金，预算用完后不再开新仓，减仓/平仓后释放额度。
            单笔开仓按「机器人预算 × 单笔比例」计算，剩余预算不足一单时跳过。
            {form.margin_mode === "cross"
              ? " 全仓模式下预算只限制开仓额度：整个账户共享保证金，其他机器人的亏损仍会影响本仓位。"
              : " 逐仓模式下各仓位独立保证金，单个仓位爆仓不会拖累其他仓位。"}
          </div>
        )}
        <div>
          <label className="label">加入时的已有仓位</label>
          <select className="input" value={form.syncOnJoin} onChange={(e) => setForm({ ...form, syncOnJoin: e.target.value as "new_only" | "sync_existing" })}>
            <option value="new_only">仅跟新单（推荐，不处理历史持仓）</option>
            <option value="sync_existing">同步当前已开仓位（只归属展示，不下单）</option>
          </select>
        </div>
        <div>
          <label className="label">单机器人最大保证金占用（累计上限）</label>
          <input
            className="input"
            type="number" min={1}
            value={form.maxNotional}
            onChange={(e) => setForm({ ...form, maxNotional: Number(e.target.value) })}
            placeholder="例：10000（默认 10000 USDT）"
          />
        </div>
        <label className="label" style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", marginBottom: 0 }}>
          <input type="checkbox" checked={form.paper} onChange={(e) => setForm({ ...form, paper: e.target.checked })} />
          模拟盘（沙箱验证，不触达真实资金，无需 API Key）
        </label>
        {form.paper && (
          <div>
            <label className="label">模拟盘初始资金（USDT）</label>
            <input
              className="input"
              type="number" min={1}
              value={form.paperStartBalance}
              onChange={(e) => setForm({ ...form, paperStartBalance: Number(e.target.value) })}
              placeholder="例：10000"
            />
          </div>
        )}
        <div style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: 12, borderRadius: 6, background: "rgba(232,180,90,0.08)", border: "1px solid rgba(232,180,90,0.3)", fontSize: 12, color: "var(--warning)" }}>
          <span>⚠</span>
          <span>本策略为高风险合约交易，历史最大回撤 {strategy.max_drawdown.toFixed(1)}%。我已阅读并同意<Link href="/terms" style={{ color: "var(--warning)" }}>风险揭示</Link>。</span>
        </div>
        {formMsg && (
          <div style={{ color: formMsg.includes("已创建") ? "var(--success)" : "var(--danger)", fontSize: 13 }}>{formMsg}</div>
        )}
        <button className="btn btn-primary" style={{ height: 48, fontSize: 15, fontWeight: 600, width: "100%" }} onClick={createBot}>
          确认开启跟单
        </button>
      </div>
    </div>
  );
}
