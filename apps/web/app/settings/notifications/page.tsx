"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { apiFetch, tokenStore } from "@/lib/api";
import { useWsChannel, useWsConnected } from "@/components/WsProvider";

type Channel = {
  id: string;
  channel: string;
  endpoint: string;
  label: string | null;
  enabled: boolean;
  hasSecret: boolean;
  verifiedAt: string | null;
  createdAt: string;
};
type ChannelsResp = { sse: { channel: string; available: boolean; note: string }; channels: Channel[] };
type LogItem = { id: string; channel: string; type: string; title: string; status: string; lastError: string | null; createdAt: string; sentAt: string | null };
type BindCode = { code: string; expiresAt: string; expireSeconds: number };
type SignalItem = { type: string; title: string; lines: string[]; ts: number };

const CHANNEL_META: Record<string, { label: string; hint: string; needSecret: boolean }> = {
  FEISHU: { label: "飞书机器人", hint: "open.feishu.cn 的群机器人 webhook", needSecret: false },
  WECOM: { label: "企微机器人", hint: "qyapi.weixin.qq.com 的群机器人 webhook", needSecret: false },
  TELEGRAM: { label: "Telegram", hint: "endpoint 填 chat_id，secret 填 bot token", needSecret: true },
  EMAIL: { label: "邮箱", hint: "接收通知的邮箱地址", needSecret: false },
  WECHAT_ILINK: { label: "微信", hint: "填写微信网关分配的 user_id（先扫码绑定获取）", needSecret: false },
};

function fmtTime(iso?: string | null) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/** 通知设置：SSE 实时信号流 + 外部推送渠道 CRUD + 微信自助绑定码。 */
export default function NotificationSettingsPage() {
  const router = useRouter();
  const [data, setData] = useState<ChannelsResp | null>(null);
  const [logs, setLogs] = useState<LogItem[]>([]);
  const [signals, setSignals] = useState<SignalItem[]>([]);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ channel: "FEISHU", endpoint: "", secret: "", label: "" });
  const [bind, setBind] = useState<BindCode | null>(null);
  const [now, setNow] = useState(Date.now());
  const connected = useWsConnected();

  const load = useCallback(async () => {
    try {
      const [c, l] = await Promise.all([
        apiFetch<ChannelsResp>("/v1/notify/channels", {}, tokenStore.access),
        apiFetch<{ items: LogItem[] }>("/v1/notify/logs?limit=20", {}, tokenStore.access),
      ]);
      setData(c);
      setLogs(l.items);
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
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [load, router]);

  // 实时信号流（SSE → lib/ws.ts 映射的 signal.notify 频道）
  useWsChannel("signal.notify", (raw) => {
    const s = raw as SignalItem;
    if (!s || typeof s.title !== "string") return;
    setSignals((prev) => [s, ...prev].slice(0, 20));
  });

  const meta = CHANNEL_META[form.channel] ?? CHANNEL_META.FEISHU;

  async function onAdd(e: React.FormEvent) {
    e.preventDefault();
    setErr(""); setMsg(""); setBusy(true);
    try {
      await apiFetch("/v1/notify/channels", {
        method: "POST",
        body: JSON.stringify({
          channel: form.channel,
          endpoint: form.endpoint.trim(),
          secret: form.secret.trim() || undefined,
          label: form.label.trim() || undefined,
        }),
      }, tokenStore.access);
      setMsg("渠道已保存");
      setForm({ ...form, endpoint: "", secret: "", label: "" });
      load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "保存失败");
    } finally {
      setBusy(false);
    }
  }

  async function onDelete(id: string) {
    setErr(""); setMsg(""); setBusy(true);
    try {
      await apiFetch(`/v1/notify/channels/${id}`, { method: "DELETE" }, tokenStore.access);
      setMsg("渠道已删除");
      load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "删除失败");
    } finally {
      setBusy(false);
    }
  }

  async function onTest(id: string) {
    setErr(""); setMsg(""); setBusy(true);
    try {
      const r = await apiFetch<{ ok: boolean; error: string | null }>(`/v1/notify/channels/${id}/test`, { method: "POST" }, tokenStore.access);
      if (r.ok) setMsg("测试消息已发送，请到对应客户端查收");
      else setErr(`发送失败：${r.error ?? "未知原因"}`);
      load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "发送失败");
    } finally {
      setBusy(false);
    }
  }

  async function onCreateBindCode() {
    setErr(""); setMsg(""); setBusy(true);
    try {
      setBind(await apiFetch<BindCode>("/v1/notify/wechat/bind-code", { method: "POST" }, tokenStore.access));
    } catch (e) {
      setErr(e instanceof Error ? e.message : "生成失败");
    } finally {
      setBusy(false);
    }
  }

  const bindLeft = bind ? Math.max(0, Math.floor((new Date(bind.expiresAt).getTime() - now) / 1000)) : 0;

  return (
    <main style={{ minHeight: "100vh", position: "relative" }}>
      <div className="aurora" />
      <div className="grid-bg" />
      <div className="page-wrap">
        <div className="page-hdr">
          <div>
            <div className="page-eyebrow">NOTIFICATIONS · 通知设置</div>
            <h1 className="page-title">通知与推送<small>站内实时 · 飞书/企微/TG/邮箱 · 微信绑定</small></h1>
          </div>
          <div className="page-actions">
            <span className={`badge ${connected ? "badge-ok" : "badge-muted"}`}>{connected ? "实时通道已连接" : "实时通道未连接"}</span>
            <button className="btn btn-secondary" onClick={load}>刷新</button>
          </div>
        </div>

        {msg && <div style={{ background: "rgba(22,163,74,0.1)", border: "1px solid rgba(22,163,74,0.4)", color: "#4ade80", borderRadius: 6, padding: "10px 14px", fontSize: 13, marginBottom: 16 }}>{msg}</div>}
        {err && <div className="error-box">{err}</div>}

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 20, alignItems: "start" }}>
          {/* 微信自助绑定 */}
          <div className="panel">
            <div className="panel-hdr">
              <div className="panel-title"><span className="sec-dot" />微信自助绑定</div>
              <span className="panel-sub">6 位码 · 10 分钟有效</span>
            </div>
            <div style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.8, marginBottom: 14 }}>
              生成绑定码后，在微信里把它发给平台机器人，即可把你的微信与账号绑定，信号会实时推到微信。
            </div>
            {bind && bindLeft > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ fontFamily: "var(--font-geist-mono), monospace", fontSize: 34, letterSpacing: "0.3em", color: "var(--accent)", fontWeight: 700 }}>
                  {bind.code}
                </div>
                <div style={{ fontSize: 12, color: "var(--muted)" }}>
                  剩余有效时间 {Math.floor(bindLeft / 60)} 分 {String(bindLeft % 60).padStart(2, "0")} 秒
                </div>
              </div>
            ) : (
              <button className="btn btn-primary" onClick={onCreateBindCode} disabled={busy}>
                {busy ? "生成中…" : "生成绑定码"}
              </button>
            )}
          </div>

          {/* 实时信号流 */}
          <div className="panel">
            <div className="panel-hdr">
              <div className="panel-title"><span className="sec-dot" />实时信号流</div>
              <span className="panel-sub">SSE · 打开页面即生效</span>
            </div>
            {signals.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--muted)", padding: "12px 0" }}>
                {connected ? "已连接，等待新信号…" : "实时通道未连接（未登录或推送服务不可用）"}
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {signals.map((s, i) => (
                  <div key={`${s.ts}-${i}`} style={{ border: "1px solid var(--rule)", borderRadius: 8, padding: 12 }}>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{s.title}</div>
                    <div style={{ fontSize: 11, color: "var(--muted)", whiteSpace: "pre-wrap", marginTop: 4 }}>
                      {s.lines.join("\n")}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* 渠道列表 */}
        <div className="panel" style={{ marginTop: 20 }}>
          <div className="panel-hdr">
            <div className="panel-title"><span className="sec-dot" />我的推送渠道</div>
            <span className="panel-sub">每渠道最多 3 个</span>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))", gap: 14, marginBottom: 18 }}>
            {(data?.channels ?? []).map((c) => (
              <div key={c.id} style={{ border: "1px solid var(--rule)", borderRadius: 10, padding: 14, display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ fontWeight: 600, fontSize: 14 }}>{CHANNEL_META[c.channel]?.label ?? c.channel}</span>
                  <span className={`badge ${c.verifiedAt ? "badge-ok" : "badge-muted"}`}>{c.verifiedAt ? "已验证" : "未验证"}</span>
                </div>
                <div style={{ fontSize: 12, fontFamily: "var(--font-geist-mono), monospace", color: "var(--muted)", wordBreak: "break-all" }}>{c.endpoint}</div>
                {c.label && <div style={{ fontSize: 12, color: "var(--tertiary)" }}>{c.label}</div>}
                <div style={{ fontSize: 11, color: "var(--tertiary)" }}>创建于 {fmtTime(c.createdAt)}</div>
                <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
                  <button className="btn btn-secondary" style={{ flex: 1, padding: "6px 12px", fontSize: 12 }} disabled={busy} onClick={() => onTest(c.id)}>发测试</button>
                  <button
                    className="btn btn-secondary"
                    style={{ flex: 1, padding: "6px 12px", fontSize: 12, color: "var(--danger)", borderColor: "rgba(239,68,68,0.4)" }}
                    disabled={busy}
                    onClick={() => onDelete(c.id)}
                  >
                    删除
                  </button>
                </div>
              </div>
            ))}
            <div style={{ border: "1px dashed var(--rule)", borderRadius: 10, padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
              <span style={{ fontSize: 13, fontWeight: 600 }}>新增渠道</span>
              <form onSubmit={onAdd} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <select className="input" value={form.channel} onChange={(e) => setForm({ ...form, channel: e.target.value })}>
                  {Object.entries(CHANNEL_META).map(([k, v]) => (
                    <option key={k} value={k}>{v.label}</option>
                  ))}
                </select>
                <input
                  className="input"
                  value={form.endpoint}
                  onChange={(e) => setForm({ ...form, endpoint: e.target.value })}
                  placeholder={meta.hint}
                  required
                />
                {meta.needSecret && (
                  <input
                    className="input"
                    type="password"
                    value={form.secret}
                    onChange={(e) => setForm({ ...form, secret: e.target.value })}
                    placeholder="bot token"
                    required
                  />
                )}
                <input className="input" value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder="备注名（可选）" />
                <button className="btn btn-primary" type="submit" disabled={busy || !form.endpoint.trim()}>
                  {busy ? "保存中…" : "保存渠道"}
                </button>
              </form>
            </div>
          </div>
        </div>

        {/* 发送记录 */}
        <div className="panel" style={{ marginTop: 20 }}>
          <div className="panel-hdr">
            <div className="panel-title"><span className="sec-dot" />最近发送记录</div>
            <span className="panel-sub">排查投递失败</span>
          </div>
          {logs.length === 0 ? (
            <div style={{ fontSize: 12, color: "var(--muted)", padding: "12px 0" }}>暂无记录</div>
          ) : (
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
              <thead>
                <tr>
                  {["时间", "渠道", "标题", "状态"].map((h) => (
                    <th key={h} style={{ textAlign: "left", fontWeight: 600, color: "var(--muted)", padding: "8px 10px", borderBottom: "1px solid var(--rule)" }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {logs.map((l) => (
                  <tr key={l.id}>
                    <td style={{ padding: "8px 10px", borderBottom: "1px solid var(--rule)", color: "var(--muted)", whiteSpace: "nowrap" }}>{fmtTime(l.createdAt)}</td>
                    <td style={{ padding: "8px 10px", borderBottom: "1px solid var(--rule)" }}>{CHANNEL_META[l.channel]?.label ?? l.channel}</td>
                    <td style={{ padding: "8px 10px", borderBottom: "1px solid var(--rule)" }}>{l.title}</td>
                    <td style={{ padding: "8px 10px", borderBottom: "1px solid var(--rule)", color: l.status === "SENT" ? "var(--success)" : l.status === "FAILED" ? "var(--danger)" : "var(--muted)" }} title={l.lastError ?? ""}>
                      {l.status}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </main>
  );
}
