"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { apiFetch, tokenStore } from "@/lib/api";
import { usePlatformConfig } from "@/lib/config";

type Ticket = {
  id: number;
  category: string;
  subject: string;
  content: string;
  status: string;
  reply?: string | null;
  created_at?: string | null;
};

const CATEGORY_LABEL: Record<string, string> = {
  api: "API 绑定",
  billing: "订阅 / 支付",
  trade: "跟单执行",
  account: "账户与安全",
  other: "其他",
};

const STEPS: Array<{ title: string; desc: string }> = [
  { title: "注册并验证邮箱", desc: "使用邮箱注册，输入邮件验证码完成激活；首次跟单需阅读并确认风险揭示。" },
  { title: "绑定交易所 API Key", desc: "在「个人中心 → API 密钥管理」绑定。仅授予「读取 + 合约交易」，严禁提现权限；OKX / Bitget 需填写创建 API 时设置的 Passphrase。" },
  { title: "开通订阅", desc: "在「订阅套餐」选择试用 / 月付 / 季度 / 年度套餐。平台零抽成，只收订阅费，不参与任何盈利分成。" },
  { title: "在策略广场选择信号源", desc: "可按风格（趋势 / 震荡 / 动量）、最大回撤、评分筛选，查看历史表现后一键跟单。" },
  { title: "配置跟单参数", desc: "选择跟单比例（固定金额 / 按比例 / 按仓位比例）、杠杆模式（固定 / 跟随交易员 / 该币种最大）、保证金模式与单笔风控上限。" },
  { title: "选择加入时的仓位策略", desc: "「仅跟新单」不处理历史持仓；「同步当前已开仓位」只把交易所现有仓位归属到机器人，不下单、不做反向开仓。" },
  { title: "监控执行", desc: "在「我的跟单」查看实时持仓、订单时间线（信号 → 任务 → 委托 → 成交 / 失败原因）、资金费流水；可随时暂停 / 恢复 / 修改配置。" },
  { title: "复盘与调整", desc: "关注已实现 / 未实现盈亏、最大回撤与失败原因分布；必要时降低比例或更换信号源，并可为策略评分。" },
];

const EXCHANGE_GUIDES: Array<{ name: string; points: string[] }> = [
  { name: "Gate", points: ["API 管理创建 Key，勾选「读取 + 合约交易」", "建议配置服务器 IP 白名单", "USDT 本位永续合约"] },
  { name: "Binance", points: ["开通 USDT 本位合约账户", "仅勾选「允许读取」与「允许合约」，关闭提现与划转", "建议绑定 IP 白名单"] },
  { name: "OKX", points: ["创建 API 时必须设置 Passphrase 并在平台填写", "权限仅「读取 + 交易」", "自动识别单向 / 双向持仓"] },
  { name: "Bybit", points: ["统一交易账户，权限选择合约交易", "关闭提现，建议绑定 IP 白名单"] },
  { name: "Bitget", points: ["创建 API 时设置 Passphrase 并在平台填写", "权限仅「读取 + 合约交易」", "支持单向 / 双向持仓"] },
  { name: "HTX", points: ["选择 USDT 本位永续合约权限", "仅「读取 + 交易」，关闭提现", "HTX 不提供权限位查询，请自行确认未开提现"] },
];

const FAQ: Array<{ q: string; a: string }> = [
  { q: "平台会抽成我的盈利吗？", a: "不会。平台零抽成，只收订阅费；你的资金始终在自己的交易所账户内，平台没有提现权限。" },
  { q: "为什么必须拒绝提现权限？", a: "提现权限会导致资金可被转走。绑定校验会直接拒绝带提现权限的 Key，这是平台合规红线。" },
  { q: "可以绑定多个交易所 / 多个账户吗？", a: "可以。同一交易所支持绑定多个 API Key（子账户 / 多账户），每个跟单机器人可指定使用哪个账户。" },
  { q: "「同步已开仓位」会帮我开仓吗？", a: "不会。同步只读取交易所现有持仓并归属到机器人用于展示与风控统计，绝不下单、不做反向开仓。" },
  { q: "订单显示失败怎么办？", a: "在订单时间线查看具体失败原因（余额 / 权限 / 杠杆 / 最小下单量 / 滑点等）。多数可通过补充余额或调整比例解决，仍有疑问请提交工单。" },
  { q: "订阅到期后持仓会被平掉吗？", a: "不会。到期后暂停新开仓与加仓，已有持仓与配置保留；续费后立即恢复。" },
  { q: "杠杆「跟随交易员」取不到怎么办？", a: "信号未携带杠杆时会回退到你设置的兜底杠杆；「该币种最大」会按交易所合约上限自动取值。" },
];

export default function HelpPage() {
  const cfg = usePlatformConfig();
  const [form, setForm] = useState({ category: "api", subject: "", content: "" });
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [openFaq, setOpenFaq] = useState<number | null>(0);

  async function loadTickets() {
    if (!tokenStore.access) return;
    try {
      const r = await apiFetch<{ items: Ticket[] }>("/v1/support/tickets", {}, tokenStore.access);
      setTickets(r.items);
    } catch {
      /* 未登录或接口异常时静默 */
    }
  }

  useEffect(() => {
    loadTickets();
  }, []);

  async function submitTicket(e: React.FormEvent) {
    e.preventDefault();
    setErr(""); setMsg("");
    if (!tokenStore.access) {
      setErr("请先登录后提交工单");
      return;
    }
    setLoading(true);
    try {
      const r = await apiFetch<{ message: string }>(
        "/v1/support/tickets",
        { method: "POST", body: JSON.stringify(form) },
        tokenStore.access
      );
      setMsg(r.message);
      setForm({ category: "api", subject: "", content: "" });
      loadTickets();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "提交失败");
    } finally {
      setLoading(false);
    }
  }

  const tg = cfg.support.telegram.trim();
  const tgHref = tg ? (tg.startsWith("http") ? tg : `https://t.me/${tg.replace(/^@/, "")}`) : "";

  return (
    <main style={{ minHeight: "100vh", position: "relative" }}>
      <div className="aurora" />
      <div className="grid-bg" />
      <div className="page-wrap">
        <div className="page-hdr">
          <div>
            <div className="page-eyebrow">HELP CENTER · 帮助中心</div>
            <h1 className="page-title">跟单教程与支持<small>8 步上手 · 交易所指南 · FAQ · 工单</small></h1>
          </div>
          <div className="page-actions">
            <Link href="/strategies" className="btn btn-primary">去策略广场</Link>
          </div>
        </div>

        <div className="panel" style={{ marginBottom: 20 }}>
          <div className="panel-hdr">
            <div className="panel-title"><span className="sec-dot"></span>8 步开启跟单</div>
            <span className="panel-sub">零抽成 · 资金留在自己账户</span>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 12 }}>
            {STEPS.map((s, i) => (
              <div key={s.title} style={{ border: "1px solid var(--rule)", borderRadius: 8, padding: 14, background: "var(--bg-2)" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                  <span style={{ width: 22, height: 22, borderRadius: "50%", display: "grid", placeItems: "center", fontSize: 11, fontWeight: 700, background: "rgba(255,77,28,0.12)", color: "var(--accent)" }}>{i + 1}</span>
                  <span style={{ fontWeight: 600, fontSize: 13 }}>{s.title}</span>
                </div>
                <div style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.7 }}>{s.desc}</div>
              </div>
            ))}
          </div>
        </div>

        <div className="panel" style={{ marginBottom: 20 }}>
          <div className="panel-hdr">
            <div className="panel-title"><span className="sec-dot"></span>各交易所绑定指南</div>
            <span className="panel-sub">Gate / Binance / OKX / Bybit / Bitget / HTX</span>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 12 }}>
            {EXCHANGE_GUIDES.map((g) => (
              <div key={g.name} style={{ border: "1px solid var(--rule)", borderRadius: 8, padding: 14 }}>
                <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>{g.name}</div>
                {g.points.map((p) => (
                  <div key={p} style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.7 }}>· {p}</div>
                ))}
              </div>
            ))}
          </div>
        </div>

        <div className="panel" style={{ marginBottom: 20 }}>
          <div className="panel-hdr">
            <div className="panel-title"><span className="sec-dot"></span>常见问题</div>
          </div>
          {FAQ.map((f, i) => (
            <div key={f.q} style={{ borderBottom: "1px solid var(--rule)" }}>
              <button
                type="button"
                onClick={() => setOpenFaq(openFaq === i ? null : i)}
                style={{ width: "100%", textAlign: "left", background: "none", border: "none", color: "var(--fg)", cursor: "pointer", padding: "12px 0", fontSize: 13, fontWeight: 600 }}
              >
                {openFaq === i ? "−" : "+"} {f.q}
              </button>
              {openFaq === i && (
                <div style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.8, paddingBottom: 12 }}>{f.a}</div>
              )}
            </div>
          ))}
        </div>

        <div className="panel">
          <div className="panel-hdr">
            <div className="panel-title"><span className="sec-dot"></span>联系客服 / 提交工单</div>
            <span className="panel-sub">工作日 24h 内回复</span>
          </div>
          <div style={{ display: "flex", gap: 16, flexWrap: "wrap", fontSize: 12.5, marginBottom: 14 }}>
            {cfg.support.email && (
              <span>客服邮箱：<a href={`mailto:${cfg.support.email}`} style={{ color: "var(--accent)" }}>{cfg.support.email}</a></span>
            )}
            {tg && (
              <span>Telegram：<a href={tgHref} target="_blank" rel="noreferrer" style={{ color: "var(--accent)" }}>{tg}</a></span>
            )}
            {!cfg.support.email && !tg && <span style={{ color: "var(--muted)" }}>客服渠道暂未配置，请直接提交下方工单。</span>}
          </div>
          <form onSubmit={submitTicket} style={{ display: "grid", gap: 12, maxWidth: 640 }}>
            <div>
              <label className="label">问题类型</label>
              <select className="input" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                {Object.entries(CATEGORY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </div>
            <div>
              <label className="label">标题</label>
              <input className="input" maxLength={120} value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} placeholder="简述问题，如「OKX 绑定提示 Passphrase 错误」" />
            </div>
            <div>
              <label className="label">详细描述</label>
              <textarea className="input" rows={5} maxLength={5000} value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value })} placeholder="请附上机器人编号 / 订单时间 / 报错信息，便于快速定位" />
            </div>
            {msg && <div style={{ fontSize: 12, color: "var(--success)" }}>{msg}</div>}
            {err && <div className="error-box">{err}</div>}
            <button className="btn btn-primary" type="submit" disabled={loading || !form.subject || !form.content}>
              {loading ? "提交中…" : "提交工单"}
            </button>
          </form>

          {tickets.length > 0 && (
            <div style={{ marginTop: 20 }}>
              <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 8 }}>我的工单</div>
              {tickets.map((t) => (
                <div key={t.id} style={{ border: "1px solid var(--rule)", borderRadius: 8, padding: 12, marginBottom: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, gap: 8, flexWrap: "wrap" }}>
                    <span>#{t.id} {t.subject}</span>
                    <span className={`badge ${t.status === "closed" ? "badge-muted" : t.status === "processing" ? "badge-warn" : "badge-ok"}`}>
                      {t.status === "closed" ? "已关闭" : t.status === "processing" ? "处理中" : "待处理"}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 6, lineHeight: 1.7 }}>{t.content}</div>
                  {t.reply && (
                    <div style={{ fontSize: 12, color: "var(--accent)", marginTop: 6, padding: 8, borderRadius: 6, background: "rgba(255,77,28,0.06)" }}>
                      客服回复：{t.reply}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
