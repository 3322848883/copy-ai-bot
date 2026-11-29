"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import QRCode from "qrcode";
import { apiFetch, tokenStore } from "@/lib/api";

type Channel = {
  id: number;
  channel: string;
  endpoint: string;
  label: string | null;
  enabled: boolean;
  has_secret: boolean;
  verified_at: string | null;
  created_at: string | null;
  /** 仅微信：是否已完成激活（用户给机器人发过消息，已有 context_token） */
  wechat_ready?: boolean;
};
type Entitlement = {
  plan_id: string | null;
  plan_name: string;
  max_bots: number | null;
  max_exchange_accounts: number | null;
  push_channels: string[];
  exempt: boolean;
  bots_used: number;
  exchange_accounts_used: number;
};
type ChannelsResp = {
  sse: { channel: string; available: boolean; note: string };
  channels: Channel[];
  entitlement: Entitlement;
};
type LogItem = {
  id: number;
  channel: string;
  type: string;
  title: string;
  status: string;
  last_error: string | null;
  created_at: string | null;
  sent_at: string | null;
};
type ChannelMeta = {
  label: string;
  hint: string;
  secretLabel?: string;
  secretRequired?: boolean;
  help?: string;
  helpUrl?: string;
};
type TelegramChat = { chat_id: string; name: string; type: string };

const CHANNEL_META: Record<string, ChannelMeta> = {
  FEISHU: {
    label: "飞书机器人",
    hint: "https://open.feishu.cn/open-apis/bot/v2/hook/...",
    secretLabel: "签名校验密钥（可选）",
    help: "群设置 → 群机器人 → 添加自定义机器人，复制 webhook；若机器人开启了签名校验，再填密钥",
    helpUrl: "https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot",
  },
  WECOM: {
    label: "企微机器人",
    hint: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...",
    help: "企业微信群 → 添加群机器人 → 复制 Webhook 地址",
    helpUrl: "https://developer.work.weixin.qq.com/document/path/91770",
  },
  TELEGRAM: {
    label: "Telegram",
    hint: "获取后自动填入，也可手动填 chat_id",
    secretLabel: "Bot Token",
    secretRequired: true,
    help: "找 @BotFather 创建机器人拿到 Token；先在 Telegram 给机器人发一条消息，再点「获取 chat_id」",
    helpUrl: "https://core.telegram.org/bots#how-do-i-create-a-bot",
  },
  EMAIL: {
    label: "邮箱",
    hint: "接收通知的邮箱地址",
    help: "邮件通过平台 SMTP 发送，可在后台「系统设置 → 邮件」配置发件服务",
  },
  QQBOT: {
    label: "QQ 机器人",
    hint: "目标 OpenID（单聊用户 / 群 / 频道）",
    secretLabel: "AppID:AppSecret",
    secretRequired: true,
    help: "到 q.qq.com 创建机器人，获取 AppID 与 AppSecret；机器人需已上线并对目标用户/群开放主动消息。OpenID 可在机器人后台或消息事件中查看",
    helpUrl: "https://q.qq.com/",
  },
  WECHAT_ILINK: {
    label: "微信",
    hint: "扫码绑定自己的微信，无需手动添加",
  },
};

function fmtTime(iso?: string | null) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  });
}

/** 通知设置：外部推送渠道 CRUD + 测试 + 微信扫码绑定 + 最近发送日志。 */
export default function NotificationSettingsPage() {
  const router = useRouter();
  const [data, setData] = useState<ChannelsResp | null>(null);
  const [logs, setLogs] = useState<LogItem[]>([]);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ channel: "FEISHU", endpoint: "", secret: "", label: "" });
  const [qrImg, setQrImg] = useState("");
  const [qrToken, setQrToken] = useState("");
  const [loginMsg, setLoginMsg] = useState("");
  const [tgChats, setTgChats] = useState<TelegramChat[]>([]);
  const [tgBot, setTgBot] = useState("");
  // QQ 机器人：AppID / AppSecret / 目标 OpenID 分开填写，提交时拼成后端约定格式
  const [qqAppId, setQqAppId] = useState("");
  const [qqSecret, setQqSecret] = useState("");
  const [qqTarget, setQqTarget] = useState("");

  const load = useCallback(async () => {
    try {
      const [channels, logResp] = await Promise.all([
        apiFetch<ChannelsResp>("/v1/notify/channels", {}, tokenStore.access),
        apiFetch<{ items: LogItem[] }>("/v1/notify/logs?limit=20", {}, tokenStore.access),
      ]);
      setData(channels);
      setLogs(logResp.items);
      // 套餐不允许的渠道不能作为默认选项（如试用套餐仅邮箱）；微信只能扫码绑定
      const allowed = (channels.entitlement?.push_channels ?? []).filter((c) => c !== "WECHAT_ILINK");
      setForm((f) => (allowed.length > 0 && !allowed.includes(f.channel) ? { ...f, channel: allowed[0] } : f));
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
  }, [load, router]);

  // 微信扫码状态轮询：confirmed → 保存渠道并刷新；expired/error → 停止并提示
  useEffect(() => {
    if (!qrToken) return;
    let stop = false;
    (async () => {
      while (!stop) {
        try {
          const r = await apiFetch<{ status: string; bot_id?: string | null; message?: string }>(
            `/v1/notify/wechat/qr-login/status?qrcode=${encodeURIComponent(qrToken)}`,
            {},
            tokenStore.access,
          );
          if (stop) return;
          if (r.status === "confirmed") {
            setQrImg("");
            setQrToken("");
            setLoginMsg("");
            setMsg("微信已绑定，请在微信里给机器人发一条消息完成激活");
            load();
            return;
          }
          if (r.status === "expired") {
            setQrToken("");
            setQrImg("");
            setLoginMsg("二维码已过期，请重新获取");
            return;
          }
          if (r.status === "error") {
            setQrToken("");
            setQrImg("");
            setLoginMsg(`绑定失败：${r.message ?? "请重新扫码"}`);
            return;
          }
          setLoginMsg(r.status === "scaned" ? "已扫码，请在手机上点「确认登录」" : "等待扫码…");
        } catch {
          /* 瞬时网络错误继续轮询 */
        }
        await new Promise((res) => setTimeout(res, 1500));
      }
    })();
    return () => {
      stop = true;
    };
  }, [qrToken, load]);

  const meta = CHANNEL_META[form.channel] ?? CHANNEL_META.FEISHU;
  const wechatChannel = (data?.channels ?? []).find((c) => c.channel === "WECHAT_ILINK");
  const wechatBound = !!wechatChannel;
  const wechatReady = !!wechatChannel?.wechat_ready;
  const wechatAllowed = !data?.entitlement || data.entitlement.push_channels.includes("WECHAT_ILINK");

  async function onAdd(e: React.FormEvent) {
    e.preventDefault();
    setErr(""); setMsg("");
    const isQQ = form.channel === "QQBOT";
    if (isQQ && (!qqAppId.trim() || !qqSecret.trim() || !qqTarget.trim())) {
      setErr("QQ 机器人请完整填写 AppID、AppSecret 和目标 OpenID");
      return;
    }
    setBusy(true);
    try {
      await apiFetch("/v1/notify/channels", {
        method: "POST",
        body: JSON.stringify({
          channel: form.channel,
          endpoint: isQQ ? qqTarget.trim() : form.endpoint.trim(),
          secret: isQQ ? `${qqAppId.trim()}:${qqSecret.trim()}` : (form.secret.trim() || undefined),
          label: form.label.trim() || undefined,
        }),
      }, tokenStore.access);
      setMsg("渠道已保存");
      setForm({ ...form, endpoint: "", secret: "", label: "" });
      setTgChats([]); setTgBot("");
      load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "保存失败");
    } finally {
      setBusy(false);
    }
  }

  async function onDelete(id: number) {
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

  async function activateWechat() {
    setErr(""); setMsg(""); setBusy(true);
    try {
      const r = await apiFetch<{ activated: boolean; message?: string; peer?: string }>(
        "/v1/notify/wechat/activate", { method: "POST" }, tokenStore.access,
      );
      if (r.activated) {
        setMsg("微信通知已激活，可以点「发测试」验证了");
        load();
      } else {
        setErr(r.message ?? "还没有收到你的消息，请在微信里给机器人发一条消息后重试");
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : "激活失败");
    } finally {
      setBusy(false);
    }
  }

  async function onToggle(id: number, enabled: boolean) {
    setErr(""); setMsg(""); setBusy(true);
    try {
      await apiFetch(
        `/v1/notify/channels/${id}/enabled`,
        { method: "POST", body: JSON.stringify({ enabled }) },
        tokenStore.access,
      );
      setMsg(enabled ? "渠道已启用" : "渠道已停用");
      load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }

  function changeChannel(channel: string) {
    setForm((f) => ({ ...f, channel, endpoint: "", secret: "", label: "" }));
    setTgChats([]); setTgBot("");
    setErr(""); setMsg("");
  }

  async function fetchTelegramChats() {
    setErr(""); setMsg(""); setTgChats([]); setTgBot("");
    const token = form.secret.trim();
    if (!token) {
      setErr("请先填写 Bot Token");
      return;
    }
    setBusy(true);
    try {
      const r = await apiFetch<{ bot: { username: string; name: string }; chats: TelegramChat[] }>(
        "/v1/notify/telegram/chats",
        { method: "POST", body: JSON.stringify({ token }) },
        tokenStore.access,
      );
      setTgChats(r.chats);
      setTgBot(r.bot.username ? `@${r.bot.username}` : r.bot.name);
      if (r.chats.length === 0) {
        setErr("还没找到会话：请先在 Telegram 里给机器人发一条消息，再点一次「获取 chat_id」");
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : "获取失败");
    } finally {
      setBusy(false);
    }
  }

  function pickTelegramChat(chat: TelegramChat) {
    setForm((f) => ({ ...f, endpoint: chat.chat_id, label: f.label || chat.name }));
  }

  async function onTest(id: number) {
    setErr(""); setMsg(""); setBusy(true);
    try {
      const r = await apiFetch<{ ok: boolean; error: string | null }>(
        `/v1/notify/channels/${id}/test`, { method: "POST" }, tokenStore.access,
      );
      if (r.ok) setMsg("测试消息已发送，请到对应客户端查收");
      else setErr(`发送失败：${r.error ?? "未知原因"}`);
      load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "发送失败");
    } finally {
      setBusy(false);
    }
  }

  async function startWechatLogin() {
    setErr(""); setMsg(""); setBusy(true);
    try {
      const r = await apiFetch<{ qrcode: string; qr_content: string; expire_seconds: number }>(
        "/v1/notify/wechat/qr-login", { method: "POST" }, tokenStore.access,
      );
      setQrImg(await QRCode.toDataURL(r.qr_content, {
        width: 220,
        margin: 1,
        color: { dark: "#0b1220", light: "#ffffff" },
      }));
      setQrToken(r.qrcode);
      setLoginMsg("等待扫码…");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "生成二维码失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main style={{ minHeight: "100vh", position: "relative" }}>
      <div className="aurora" />
      <div className="grid-bg" />
      <div className="page-wrap">
        <div className="page-hdr">
          <div>
            <div className="page-eyebrow">NOTIFICATIONS · 通知设置</div>
            <h1 className="page-title">通知与推送<small>信号 · 订阅到期 · 提现状态 · 邀请码审核 · 奖励解冻</small></h1>
          </div>
          <div className="page-actions">
            <button className="btn btn-secondary" onClick={load}>刷新</button>
          </div>
        </div>

        {msg && (
          <div className="alert-ok">
            {msg}
          </div>
        )}
        {err && <div className="error-box">{err}</div>}

        {/* 订阅权益：不同套餐可用不同数量的监控与推送渠道 */}
        {data?.entitlement && (
          <div className="panel" style={{ marginBottom: 16, padding: "12px 16px" }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 20, alignItems: "center", fontSize: 13 }}>
              <span>
                当前套餐：<strong>{data.entitlement.plan_name}</strong>
                {data.entitlement.exempt && <span className="badge badge-ok" style={{ marginLeft: 8 }}>免订阅</span>}
              </span>
              <span style={{ color: "var(--muted)" }}>
                可监控交易员：
                <strong style={{ color: "inherit" }}>
                  {data.entitlement.max_bots == null
                    ? "不限"
                    : `${data.entitlement.bots_used} / ${data.entitlement.max_bots}`}
                </strong>
              </span>
              <span style={{ color: "var(--muted)" }}>
                可连接交易所账户：
                <strong style={{ color: "inherit" }}>
                  {data.entitlement.max_exchange_accounts == null
                    ? "不限"
                    : `${data.entitlement.exchange_accounts_used} / ${data.entitlement.max_exchange_accounts}`}
                </strong>
              </span>
              <span style={{ color: "var(--muted)" }}>
                可用推送渠道：
                <strong style={{ color: "inherit" }}>
                  {data.entitlement.push_channels.length === 0
                    ? "无（升级套餐解锁）"
                    : data.entitlement.push_channels.map((c) => CHANNEL_META[c]?.label ?? c).join("、")}
                </strong>
              </span>
              <a href="/subscriptions" style={{ color: "var(--accent)", fontSize: 12 }}>升级套餐 →</a>
            </div>
          </div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 20, alignItems: "start" }}>
          {/* 微信通知：每个用户扫码登录自己的微信机器人 */}
          <div className="panel">
            <div className="panel-hdr">
              <div className="panel-title"><span className="sec-dot" />微信通知</div>
              <span className="panel-sub">扫码绑定你自己的微信</span>
            </div>
            <div style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.8, marginBottom: 14 }}>
              用你自己的微信扫码登录，系统会用你的专属机器人把信号与账户通知推送到你的微信。每个用户独立绑定，互不影响。
            </div>
            {qrImg ? (
              <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={qrImg} alt="微信绑定二维码" width={220} height={220} style={{ borderRadius: 10, background: "#fff" }} />
                <div style={{ fontSize: 12, color: "var(--muted)" }}>{loginMsg || "等待扫码…"}</div>
              </div>
            ) : wechatBound ? (
              <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 10 }}>
                {wechatReady ? (
                  <>
                    <span className="badge badge-ok">已绑定并激活</span>
                    <button className="btn btn-secondary" onClick={startWechatLogin} disabled={busy}>
                      {busy ? "生成中…" : "重新绑定"}
                    </button>
                  </>
                ) : (
                  <>
                    <span className="badge badge-warn">待激活</span>
                    <div style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.8 }}>
                      最后一步：在微信里找到这个机器人，给它发送任意一条消息（如「你好」），然后点下面的按钮。
                    </div>
                    <button className="btn btn-primary" onClick={activateWechat} disabled={busy}>
                      {busy ? "检测中…" : "我已发送，完成验证"}
                    </button>
                    <button className="btn btn-secondary" onClick={startWechatLogin} disabled={busy}>
                      重新扫码绑定
                    </button>
                  </>
                )}
              </div>
            ) : (
              <button className="btn btn-primary" onClick={startWechatLogin} disabled={busy || !wechatAllowed}>
                {busy ? "生成中…" : "扫码开启微信通知"}
              </button>
            )}
            {loginMsg && !qrImg && (
              <div style={{ fontSize: 12, color: "var(--warning)", marginTop: 10 }}>{loginMsg}</div>
            )}
            {!wechatAllowed && (
              <div style={{ fontSize: 12, color: "var(--warning)", marginTop: 10 }}>
                当前套餐不包含微信通知，请先升级套餐。
              </div>
            )}
            <div style={{ fontSize: 11, color: "var(--tertiary)", lineHeight: 1.8, marginTop: 12 }}>
              手机微信扫码后点「确认登录」即可，二维码约 2 分钟有效；绑定后需在微信里给机器人发一条消息完成激活。
              微信对机器人下行消息有频率/额度限制，短时间内连续「发测试」可能不展示，属微信侧限制。
            </div>
          </div>

          {/* 站内推送说明 */}
          <div className="panel">
            <div className="panel-hdr">
              <div className="panel-title"><span className="sec-dot" />站内实时推送</div>
              <span className="panel-sub">WebSocket · 默认开启</span>
            </div>
            <div style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.8 }}>
              平台会通过 WebSocket 将信号命中、订单执行、提现状态、邀请码审核、奖励解冻等消息实时推送到站内通知中心，无需配置。
              下方外部渠道会同步接收这些通知，失败不会影响跟单与下单。
            </div>
            <div style={{ marginTop: 12 }}>
              <span className="badge badge-ok">站内消息已启用</span>
            </div>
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
                  {c.enabled ? (
                    c.channel === "WECHAT_ILINK" && !c.wechat_ready ? (
                      <span className="badge badge-warn">待激活</span>
                    ) : (
                      <span className={`badge ${c.verified_at ? "badge-ok" : "badge-muted"}`}>{c.verified_at ? "已验证" : "未验证"}</span>
                    )
                  ) : (
                    <span className="badge badge-warn">已停用</span>
                  )}
                </div>
                <div style={{ fontSize: 12, fontFamily: "var(--font-geist-mono), monospace", color: "var(--muted)", wordBreak: "break-all" }}>{c.endpoint}</div>
                <div style={{ fontSize: 12, color: "var(--tertiary)" }}>
                  {c.label || "—"}{c.has_secret ? " · 已配置密钥" : ""}
                </div>
                <div style={{ fontSize: 11, color: "var(--tertiary)" }}>创建于 {fmtTime(c.created_at)}</div>
                <div style={{ display: "flex", gap: 8, marginTop: 4, flexWrap: "wrap" }}>
                  <button className="btn btn-secondary" style={{ flex: 1, minWidth: 64, padding: "6px 10px", fontSize: 12 }} disabled={busy} onClick={() => onToggle(c.id, !c.enabled)}>
                    {c.enabled ? "停用" : "启用"}
                  </button>
                  <button className="btn btn-secondary" style={{ flex: 1, minWidth: 64, padding: "6px 10px", fontSize: 12 }} disabled={busy} onClick={() => onTest(c.id)}>发测试</button>
                  <button
                    className="btn btn-secondary"
                    style={{ flex: 1, minWidth: 64, padding: "6px 10px", fontSize: 12, color: "var(--danger)", borderColor: "rgba(255,106,77,0.4)" }}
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
                <select className="input" value={form.channel} onChange={(e) => changeChannel(e.target.value)}>
                  {Object.entries(CHANNEL_META).filter(([k]) => k !== "WECHAT_ILINK").map(([k, v]) => {
                    const allowed = !data?.entitlement || data.entitlement.push_channels.includes(k);
                    return (
                      <option key={k} value={k} disabled={!allowed}>
                        {v.label}
                        {allowed ? "" : "（当前套餐不可用）"}
                      </option>
                    );
                  })}
                </select>
                {form.channel === "TELEGRAM" ? (
                  <>
                    <input
                      className="input"
                      type="password"
                      value={form.secret}
                      onChange={(e) => setForm({ ...form, secret: e.target.value })}
                      placeholder="Bot Token（123456789:AA...）"
                      required
                    />
                    <div style={{ display: "flex", gap: 8 }}>
                      <input
                        className="input"
                        value={form.endpoint}
                        onChange={(e) => setForm({ ...form, endpoint: e.target.value })}
                        placeholder="chat_id（点右侧获取，也可手填）"
                        required
                      />
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ whiteSpace: "nowrap", padding: "8px 12px", fontSize: 12 }}
                        onClick={fetchTelegramChats}
                        disabled={busy || !form.secret.trim()}
                      >
                        获取 chat_id
                      </button>
                    </div>
                    {tgBot && <div style={{ fontSize: 12, color: "var(--muted)" }}>机器人：{tgBot}</div>}
                    {tgChats.length > 0 && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        {tgChats.map((c) => (
                          <button
                            type="button"
                            key={c.chat_id}
                            className="btn btn-secondary"
                            style={{ textAlign: "left", padding: "6px 10px", fontSize: 12 }}
                            onClick={() => pickTelegramChat(c)}
                          >
                            {c.name} · {c.chat_id}
                            {form.endpoint === c.chat_id ? " ✓" : ""}
                          </button>
                        ))}
                      </div>
                    )}
                  </>
                ) : form.channel === "QQBOT" ? (
                  <>
                    <input
                      className="input"
                      value={qqAppId}
                      onChange={(e) => setQqAppId(e.target.value)}
                      placeholder="机器人 AppID（纯数字，如 1906561845）"
                      required
                    />
                    <input
                      className="input"
                      type="password"
                      value={qqSecret}
                      onChange={(e) => setQqSecret(e.target.value)}
                      placeholder="机器人 AppSecret"
                      required
                    />
                    <input
                      className="input"
                      value={qqTarget}
                      onChange={(e) => setQqTarget(e.target.value)}
                      placeholder="目标 OpenID（群 / 单聊 / 频道）"
                      required
                    />
                    <div style={{ fontSize: 11, color: "var(--tertiary)", lineHeight: 1.7 }}>
                      OpenID 不是 AppID：把机器人加入 QQ 群或让用户添加机器人后，在 QQ 开放平台的消息事件里获取
                      group_openid / user_openid。
                    </div>
                  </>
                ) : (
                  <>
                    <input
                      className="input"
                      value={form.endpoint}
                      onChange={(e) => setForm({ ...form, endpoint: e.target.value })}
                      placeholder={meta.hint}
                      required
                    />
                    {meta.secretLabel && (
                      <input
                        className="input"
                        type="password"
                        value={form.secret}
                        onChange={(e) => setForm({ ...form, secret: e.target.value })}
                        placeholder={meta.secretLabel}
                        required={meta.secretRequired}
                      />
                    )}
                  </>
                )}
                <input className="input" value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder="备注名（可选）" />
                {meta.help && (
                  <div style={{ fontSize: 11, color: "var(--tertiary)", lineHeight: 1.7 }}>
                    {meta.help}
                    {meta.helpUrl && (
                      <>
                        {" · "}
                        <a href={meta.helpUrl} target="_blank" rel="noreferrer" style={{ color: "var(--accent)" }}>查看文档</a>
                      </>
                    )}
                  </div>
                )}
                <button
                  className="btn btn-primary"
                  type="submit"
                  disabled={
                    busy ||
                    (form.channel === "QQBOT"
                      ? !qqAppId.trim() || !qqSecret.trim() || !qqTarget.trim()
                      : !form.endpoint.trim())
                  }
                >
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
                    <td style={{ padding: "8px 10px", borderBottom: "1px solid var(--rule)", color: "var(--muted)", whiteSpace: "nowrap" }}>{fmtTime(l.created_at)}</td>
                    <td style={{ padding: "8px 10px", borderBottom: "1px solid var(--rule)" }}>{CHANNEL_META[l.channel]?.label ?? l.channel}</td>
                    <td style={{ padding: "8px 10px", borderBottom: "1px solid var(--rule)" }}>{l.title}</td>
                    <td
                      style={{ padding: "8px 10px", borderBottom: "1px solid var(--rule)", color: l.status === "SENT" ? "var(--success)" : l.status === "FAILED" ? "var(--danger)" : "var(--muted)" }}
                      title={l.last_error ?? ""}
                    >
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
