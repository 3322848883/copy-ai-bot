"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { apiFetch, tokenStore } from "@/lib/api";
import UserAvatar from "@/components/UserAvatar";

type ApiKey = { id: number; exchange: string; label?: string | null; bound_at?: string; last_checked_at?: string };
type SubStatus = {
  active: boolean;
  plan_id?: string;
  expires_at?: string;
  days_left?: number | null;
  exempt?: boolean;
  exempt_reason?: string | null;
  bots_used?: number;
  max_bots?: number | null;
  max_exchange_accounts?: number | null;
  exchange_accounts_used?: number;
};
type MeInfo = {
  email?: string | null;
  user_id?: number;
  public_uid?: string | null;
  nickname?: string | null;
  avatar?: string | null;
  role?: string;
  registered_at?: string | null;
  invite_code?: string | null;
  exchange?: string | null;
  identity_type?: string;
  exchange_invite_bound?: boolean;
  exchange_invite_code?: string | null;
  exchange_invite_status?: string | null;
};
type BalanceRow = {
  id: number;
  exchange: string;
  label?: string | null;
  total_usdt: number | null;
  available_usdt: number | null;
  error: string | null;
};
type Balances = {
  items: BalanceRow[];
  total_usdt: number;
  available_usdt: number;
  account_count: number;
  ok_count: number;
  unit: string;
};

const EXCHANGE_LABEL: Record<string, string> = { gate: "Gate", binance: "Binance", okx: "OKX", bybit: "Bybit", bitget: "Bitget", htx: "HTX" };

// ★ 各交易所绑定提示（Passphrase / 账户模式 / IP 白名单）
const EXCHANGE_HINTS: Record<string, string[]> = {
  gate: ["在 Gate「API 管理」创建 Key，仅勾选「读取 + 合约交易」，不要勾选提现。", "建议为本平台服务器 IP 配置 IP 白名单。"],
  binance: ["币安合约账户需先开通 USDT 本位合约；建议使用统一账户。", "仅勾选「允许读取」与「允许合约」，关闭提现与划转；建议绑定 IP 白名单。"],
  okx: ["创建 API 时设置 Passphrase（口令），绑定必填。", "权限仅勾选「读取 + 交易」；账户模式支持单向/双向持仓，平台会自动识别。"],
  bybit: ["API 权限选择「统一交易账户 · 合约交易」，关闭提现。", "建议绑定 IP 白名单；统一账户与经典账户均可使用。"],
  bitget: ["创建 API 时设置 Passphrase（口令），绑定必填。", "权限仅勾选「读取 + 合约交易」；支持单向/双向持仓模式。"],
  htx: ["选择 USDT 本位永续合约权限；仅勾选「读取 + 交易」，关闭提现。", "建议绑定 IP 白名单；HTX 不提供权限位查询，请务必自行确认未开提现。"],
};

function fmtTime(iso?: string | null) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function fmtDate(iso?: string | null) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
}

/** 本地裁切压缩为 200×200 JPEG（约 10-30KB），无需对象存储。 */
async function fileToAvatar(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("请选择图片文件");
  if (file.size > 5 * 1024 * 1024) throw new Error("图片不能超过 5MB");
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("图片读取失败"));
      i.src = url;
    });
    const size = 200;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("浏览器不支持图片处理");
    const side = Math.min(img.width, img.height);
    ctx.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size);
    return canvas.toDataURL("image/jpeg", 0.82);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function fmtUsdt(v?: number | null) {
  if (v == null || Number.isNaN(v)) return "—";
  return v.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
const TABS: Array<[string, string]> = [
  ["overview", "账户概览"],
  ["apikeys", "API 密钥管理"],
  ["funding", "资金流水"],
  ["exchange", "所属交易所"],
  ["security", "安全设置"],
];

/** T1.8 个人中心：账户概览 + API 卡片 + 绑定弹窗 + 选所 + 好友码 + 改密 + 风控提示。 */
export default function AccountPage() {
  const router = useRouter();
  // ★ hydration 安全：localStorage 只能在 useEffect 读取，不能用于 useState 初始化（否则 SSR/CSR 文本不一致 → React #418）
  const [exchange, setExchange] = useState("");
  const [identityType, setIdentityType] = useState("");
  const [exchangeInvite, setExchangeInvite] = useState("");
  const [exchangeInviteStatus, setExchangeInviteStatus] = useState(""); // pending / approved / rejected
  const [email, setEmail] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);
  // ★ API 密钥列表 + 好友邀请码绑定
  const [apiKeys, setApiKeys] = useState<ApiKey[]>([]);
  const [friendCode, setFriendCode] = useState("");
  const [friendMsg, setFriendMsg] = useState("");
  const [unbinding, setUnbinding] = useState<string | null>(null);
  // ★ 订阅状态 / 用户资料 / 账户余额
  const [sub, setSub] = useState<SubStatus | null>(null);
  const [me, setMe] = useState<MeInfo | null>(null);
  const [balances, setBalances] = useState<Balances | null>(null);
  const [balLoading, setBalLoading] = useState(false);
  const [balErr, setBalErr] = useState("");
  // ★ 昵称 / 头像编辑
  const [profileOpen, setProfileOpen] = useState(false);
  const [nickDraft, setNickDraft] = useState("");
  const [avatarDraft, setAvatarDraft] = useState("av_1");
  // ★ 修改密码
  const [pwdForm, setPwdForm] = useState({ old_password: "", new_password: "", confirm: "" });
  const [pwdMsg, setPwdMsg] = useState("");
  const [pwdErr, setPwdErr] = useState("");
  // ★ Tab + 绑定弹窗 + Toast
  const [tab, setTab] = useState("overview");
  const [bindOpen, setBindOpen] = useState(false);
  const [bindExchange, setBindExchange] = useState("gate");
  const [apiKey, setApiKey] = useState("");
  const [apiSecret, setApiSecret] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [keyLabel, setKeyLabel] = useState("");
  // ★ P1 资金流水（订阅支付 / 奖励 / 提现）
  const [payments, setPayments] = useState<Array<{ order_id: number; plan_id: string; amount_usdt: number; network: string; status: string; created_at?: string }>>([]);
  const [rewards, setRewards] = useState<Array<{ id: number; amount_usdt: number; status: string; created_at?: string | null }>>([]);
  const [withdrawals, setWithdrawals] = useState<Array<{ id: number; amount_usdt: number; fee_usdt: number; network: string; status: string; created_at?: string | null }>>([]);
  const [fundingLoading, setFundingLoading] = useState(false);

  const loadKeys = useCallback(async () => {
    try {
      const r = await apiFetch<{ items: ApiKey[] }>("/v1/apikeys", {}, tokenStore.access);
      setApiKeys(r.items);
    } catch {
      /* ignore */
    }
  }, []);

  const loadBalances = useCallback(async () => {
    if (!tokenStore.access) return;
    setBalLoading(true);
    setBalErr("");
    try {
      const r = await apiFetch<Balances>("/v1/apikeys/balances", {}, tokenStore.access);
      setBalances(r);
    } catch (e) {
      setBalErr(e instanceof Error ? e.message : "余额查询失败");
    } finally {
      setBalLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!tokenStore.access) {
      router.push("/login");
      return;
    }
    // hydration 后从 localStorage 恢复概览字段（首帧兜底）
    setExchange(localStorage.getItem("ss_exchange") || "");
    setIdentityType(localStorage.getItem("ss_identity_type") || "");
    setExchangeInvite(localStorage.getItem("ss_exchange_invite") || "");
    setEmail(localStorage.getItem("ss_email") || "");
    loadKeys();
    loadBalances();
    apiFetch<SubStatus>("/v1/subscriptions/me", {}, tokenStore.access)
      .then(setSub)
      .catch(() => setSub(null));
    // ★ 以后端为准校准身份/绑定状态（localStorage 可能过期：其他设备绑定、后台复核状态变更）
    apiFetch<MeInfo>("/v1/identity/me", {}, tokenStore.access)
      .then((info) => {
        setMe(info);
        setNickDraft(info.nickname || "");
        setAvatarDraft(info.avatar || "av_1");
        if (info.email) {
          setEmail(info.email);
          localStorage.setItem("ss_email", info.email);
        }
        if (info.exchange) {
          setExchange(info.exchange);
          localStorage.setItem("ss_exchange", info.exchange);
        }
        if (info.identity_type) {
          setIdentityType(info.identity_type);
          localStorage.setItem("ss_identity_type", info.identity_type);
        }
        setExchangeInvite(info.exchange_invite_code || "");
        setExchangeInviteStatus(info.exchange_invite_status || "");
        if (info.exchange_invite_bound && info.exchange_invite_code) {
          localStorage.setItem("ss_exchange_invite", info.exchange_invite_code);
        } else {
          localStorage.removeItem("ss_exchange_invite");
        }
      })
      .catch(() => { /* 接口失败保留 localStorage 兜底显示 */ });
  }, [loadKeys, loadBalances, router]);

  useEffect(() => {
    if (tab !== "funding" || !tokenStore.access) return;
    setFundingLoading(true);
    Promise.all([
      apiFetch<{ orders: typeof payments }>("/v1/payments/orders?limit=30", {}, tokenStore.access).catch(() => ({ orders: [] })),
      apiFetch<{ items: typeof rewards }>("/v1/rewards/ledger?limit=30", {}, tokenStore.access).catch(() => ({ items: [] })),
      apiFetch<{ items: typeof withdrawals }>("/v1/withdrawals", {}, tokenStore.access).catch(() => ({ items: [] })),
    ])
      .then(([p, r, w]) => {
        setPayments(p.orders || []);
        setRewards(r.items || []);
        setWithdrawals(w.items || []);
      })
      .finally(() => setFundingLoading(false));
  }, [tab]);

  async function onBindFriendInvite(e: React.FormEvent) {
    e.preventDefault();
    setErr(""); setFriendMsg(""); setLoading(true);
    try {
      const res = await apiFetch<{ invite_code: string; identity_type: string }>("/v1/identity/bind-invite", { method: "POST", body: JSON.stringify({ code: friendCode }) }, tokenStore.access);
      setFriendMsg("好友邀请码绑定成功");
      setFriendCode("");
      if (res.identity_type) {
        setIdentityType(res.identity_type);
        localStorage.setItem("ss_identity_type", res.identity_type);
      }
    } catch (ex) {
      setFriendMsg(ex instanceof Error ? ex.message : "绑定失败");
    } finally {
      setLoading(false);
    }
  }

  async function onUnbindApi(id: number, label: string) {
    setErr(""); setUnbinding(String(id));
    try {
      const r = await apiFetch<{ message: string }>(`/v1/apikeys/${id}`, { method: "DELETE" }, tokenStore.access);
      setMsg(r.message || `已解绑 ${label} API`);
      loadKeys();
      loadBalances();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "解绑失败");
    } finally {
      setUnbinding(null);
    }
  }

  async function onPickAvatar(e: React.ChangeEvent<HTMLInputElement>) {
    const input = e.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    setErr("");
    try {
      const data = await fileToAvatar(file);
      setAvatarDraft(data);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "头像处理失败");
    } finally {
      input.value = "";
    }
  }

  async function onSaveProfile(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    setMsg("");
    const nickname = nickDraft.trim();
    if (nickname.length < 2 || nickname.length > 20) {
      setErr("昵称需 2-20 个字符");
      return;
    }
    setLoading(true);
    try {
      const res = await apiFetch<{ message: string; public_uid: string; nickname: string; avatar: string }>(
        "/v1/identity/profile",
        { method: "PATCH", body: JSON.stringify({ nickname, avatar: avatarDraft }) },
        tokenStore.access,
      );
      setMe((prev) => ({ ...(prev || {}), ...res }));
      setMsg(res.message || "资料已更新");
      setProfileOpen(false);
      localStorage.setItem("ss_nickname", res.nickname);
      localStorage.setItem("ss_avatar", res.avatar);
      window.dispatchEvent(new Event("ss-profile-updated"));
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "保存失败");
    } finally {
      setLoading(false);
    }
  }

  async function onChooseExchange(e: React.FormEvent) {
    e.preventDefault();
    setErr(""); setMsg(""); setLoading(true);
    try {
      const res = await apiFetch<{ exchange: string; identity_type: string }>("/v1/identity/choose-exchange", { method: "POST", body: JSON.stringify({ exchange }) }, tokenStore.access);
      setMsg(`所属交易所已设为 ${res.exchange}`);
      setExchange(res.exchange);
      localStorage.setItem("ss_exchange", res.exchange);
      if (res.identity_type) {
        setIdentityType(res.identity_type);
        localStorage.setItem("ss_identity_type", res.identity_type);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : "设置失败");
    } finally {
      setLoading(false);
    }
  }

  async function onBindExchangeInvite(e: React.FormEvent) {
    e.preventDefault();
    setErr(""); setMsg(""); setLoading(true);
    try {
      const res = await apiFetch<{ message: string; exchange: string; status?: string }>("/v1/identity/bind-exchange-invite", { method: "POST", body: JSON.stringify({ exchange, code: inviteCode }) }, tokenStore.access);
      setMsg(res.message);
      setExchangeInvite(inviteCode);
      setExchangeInviteStatus(res.status || "pending");
      setInviteCode("");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "绑定失败");
    } finally {
      setLoading(false);
    }
  }

  async function onBindApi(e: React.FormEvent) {
    e.preventDefault();
    setErr(""); setMsg(""); setLoading(true);
    try {
      const res = await apiFetch<{ message: string }>("/v1/apikeys", { method: "POST", body: JSON.stringify({ exchange: bindExchange, api_key: apiKey, api_secret: apiSecret, passphrase: passphrase || undefined, label: keyLabel || undefined }) }, tokenStore.access);
      setMsg(res.message);
      setApiKey(""); setApiSecret(""); setPassphrase(""); setKeyLabel("");
      setBindOpen(false);
      loadKeys();
      loadBalances();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "绑定失败");
    } finally {
      setLoading(false);
    }
  }

  function onLogout() {
    void tokenStore.logout(); // 清后端 cookie + 本地 token + 跳登录
  }

  async function onChangePassword(e: React.FormEvent) {
    e.preventDefault();
    setPwdErr(""); setPwdMsg(""); setLoading(true);
    if (pwdForm.new_password.length < 8) { setPwdErr("新密码至少 8 位"); setLoading(false); return; }
    if (pwdForm.new_password !== pwdForm.confirm) { setPwdErr("两次输入的新密码不一致"); setLoading(false); return; }
    try {
      const res = await apiFetch<{ message: string }>("/v1/auth/change-password", {
        method: "POST",
        body: JSON.stringify({ old_password: pwdForm.old_password, new_password: pwdForm.new_password }),
      }, tokenStore.access);
      setPwdMsg(res.message);
      setPwdForm({ old_password: "", new_password: "", confirm: "" });
      // ★ H3 修复：改密后真正登出（吊销 refresh + 清 cookie + 跳登录），旧 access 失效
      setTimeout(() => { void tokenStore.logout(); }, 1200);
    } catch (ex) {
      setPwdErr(ex instanceof Error ? ex.message : "修改失败");
    } finally {
      setLoading(false);
    }
  }

  // ★ 跟单接入引导状态
  const totalBind = apiKeys.length;
  const NEXT_SOURCE =
    ["binance", "okx", "bybit", "bitget", "gate", "htx"].find((e) => !apiKeys.some((k) => k.exchange === e)) ?? "gate";

  function openBind(ex: string) {
    setBindExchange(ex);
    setBindOpen(true);
  }

  const boundLabel = (ex: string) => EXCHANGE_LABEL[ex] || ex;
  const boundLabels = () => apiKeys.map((k) => boundLabel(k.exchange));

  return (
    <main style={{ minHeight: "100vh", position: "relative" }}>
      <div className="aurora" />
      <div className="grid-bg" />
      <div className="page-wrap">
        {/* 页头 + 退出登录 */}
        <div className="page-hdr">
          <div>
            <div className="page-eyebrow">ACCOUNT CENTER · 个人中心</div>
            <h1 className="page-title">个人中心<small>API 管理 · 账户设置 · 所属所</small></h1>
          </div>
          <div className="page-actions">
            <button className="btn btn-secondary" onClick={onLogout}>退出登录</button>
          </div>
        </div>

        {msg && <div style={{ borderLeft: "2px solid var(--success)", padding: "8px 0 8px 14px", fontSize: 12.5, color: "var(--success)", marginBottom: 18 }}>{msg}</div>}
        {err && <div className="error-box">{err}</div>}

        {/* 侧栏 + 主内容 */}
        <div className="acct-shell">
          <aside className="acct-nav">
            {TABS.map(([key, label], i) => (
              <button key={key} data-active={tab === key} onClick={() => setTab(key)}>
                <em>{String(i + 1).padStart(2, "0")}</em>
                {label}
              </button>
            ))}
          </aside>

          <div style={{ display: "flex", flexDirection: "column", gap: 24, minWidth: 0 }}>
            {/* ── 账户概览 ── */}
            {tab === "overview" && (
              <>
                {/* ★ 资料卡：昵称 / 头像 / 8 位 ID */}
                <div className="panel acct-profile">
                  <UserAvatar avatar={me?.avatar} nickname={me?.nickname || email} size={56} radius={4} />
                  <div className="acct-profile-info">
                    <b>{me?.nickname || email?.split("@")[0] || "未设置昵称"}</b>
                    <span>ID {me?.public_uid ?? "—"} · {email || "—"}</span>
                  </div>
                  <button
                    className="btn btn-secondary"
                    style={{ padding: "6px 14px", fontSize: 12, flexShrink: 0 }}
                    onClick={() => setProfileOpen((v) => !v)}
                  >
                    {profileOpen ? "收起" : "编辑资料"}
                  </button>
                </div>

                {profileOpen && (
                  <div className="panel">
                    <div className="panel-hdr">
                      <div className="panel-title"><span className="sec-dot"></span>编辑资料</div>
                      <span className="panel-sub">昵称 2-20 字 · 10 套内置头像</span>
                    </div>
                    <form onSubmit={onSaveProfile}>
                      <div className="field">
                        <label className="field-label">昵称</label>
                        <input
                          className="input"
                          maxLength={20}
                          value={nickDraft}
                          onChange={(e) => setNickDraft(e.target.value)}
                          placeholder="2-20 个字符"
                        />
                      </div>
                      <div className="field" style={{ marginTop: 16 }}>
                        <label className="field-label">头像</label>
                        <div className="avatar-current">
                          <UserAvatar avatar={avatarDraft} nickname={nickDraft} size={64} radius={4} />
                          <div className="avatar-current-meta">
                            <b>系统头像 · 注册时随机分配</b>
                            <span>内置头像不支持自选，可上传自己的图片替换（自动裁切压缩为 200×200，≤5MB）。</span>
                          </div>
                          <label className="btn btn-secondary avatar-upload-btn">
                            上传图片
                            <input
                              type="file"
                              accept="image/png,image/jpeg,image/webp"
                              onChange={onPickAvatar}
                              hidden
                            />
                          </label>
                        </div>
                      </div>
                      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 }}>
                        <button type="button" className="btn btn-secondary" onClick={() => setProfileOpen(false)}>取消</button>
                        <button type="submit" className="btn btn-primary" disabled={loading}>{loading ? "保存中…" : "保存资料"}</button>
                      </div>
                    </form>
                  </div>
                )}

                {/* ★ 接入指引：跟单接入（解决"登录后怎么添加数据源/第二个第三个"，对齐跨所·不限·用户端不显露所） */}
                <div className="panel">
                  <div className="panel-hdr">
                    <div className="panel-title"><span className="sec-dot"></span>接入指引 · 跟单接入</div>
                    <span className="panel-sub">已绑定 <strong style={{ color: "var(--accent)" }}>{totalBind}</strong> 个 API Key</span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.7, marginBottom: 18 }}>
                    开启跟单前，需在平台授权你的交易所 API Key（即你的「数据源」）。支持 Gate / Binance / OKX / Bybit / Bitget，
                    数量按套餐额度、可随时添加；绑定任意交易所后即可在「策略广场」<strong>跨所</strong>跟单任意信号源。
                    交易所归属仅用于后台管理，策略广场向您隐藏该信息。
                  </div>

                  {/* 步骤 ① 绑定 API Key（任意所 · 按套餐额度） */}
                  <div className="acct-step" data-active={totalBind === 0} data-done={totalBind > 0}>
                    <span className="acct-step-no">
                      {totalBind > 0 ? "✓" : "01"}
                    </span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8, fontWeight: 600, fontSize: 14 }}>
                        绑定交易所 API Key
                        {totalBind > 0 ? boundLabels().map((l) => (
                          <span key={l} className="badge badge-ok" style={{ fontSize: 10 }}>{l}</span>
                        )) : <span className="badge badge-warn" style={{ fontSize: 10 }}>未绑定 · 任意交易所均可</span>}
                      </div>
                      <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
                        授权「读取 + 合约交易」权限（严禁提现）。可绑定多个不同交易所，数量按套餐额度，跨所跟单任意信号源。
                      </div>
                    </div>
                    <button className="btn btn-primary" style={{ padding: "6px 14px", fontSize: 12, flexShrink: 0 }} onClick={() => openBind(NEXT_SOURCE)}>
                      {totalBind > 0 ? "再添加" : "绑定 API Key"}
                    </button>
                  </div>

                  {/* 步骤 ② 前往策略广场开启跟单 */}
                  <div className="acct-step" data-active={totalBind > 0}>
                    <span className="acct-step-no">02</span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8, fontWeight: 600, fontSize: 14 }}>
                        前往策略广场开启跟单
                      </div>
                      <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
                        挑选带单员一键跟单（跨所，无需与信号源同所），机器人运行状态在「我的跟单」查看。
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
                      <Link href="/bots" className="btn btn-secondary" style={{ padding: "6px 14px", fontSize: 12 }}>我的跟单</Link>
                      <Link href="/strategies" className="btn btn-primary" style={{ padding: "6px 14px", fontSize: 12 }}>去跟单 →</Link>
                    </div>
                  </div>

                  <div className="note danger" style={{ marginTop: 14 }}>
                    <strong>安全要求</strong>：仅授权「读取 + 合约交易」，严禁绑定带提现权限的 Key，密钥将以 AES-256-GCM 加密存储。
                  </div>
                </div>

                <div className="panel">
                <div className="panel-hdr">
                  <div className="panel-title"><span className="sec-dot"></span>账户概览</div>
                  <span className="panel-sub">/v1/subscriptions/me</span>
                </div>
                <div className="acct-spec">
                  <div>
                    <span>Email · 邮箱</span>
                    <b>{email || "—"}</b>
                  </div>
                  <div>
                    <span>ID · 用户 ID（8 位）</span>
                    <b>{me?.public_uid ?? "—"}</b>
                  </div>
                  <div>
                    <span>Exchange · 所属所</span>
                    <b>{exchange ? EXCHANGE_LABEL[exchange] || exchange : "—"}</b>
                  </div>
                  <div>
                    <span>Identity · 身份类型</span>
                    <b>{identityType || "normal"}{me?.role === "admin" ? " · 管理员" : ""}</b>
                  </div>
                  <div>
                    <span>Invite · 交易所邀请码</span>
                    <b style={{ color: exchangeInviteStatus === "approved" ? "var(--accent)" : "var(--fg)" }}>
                      {!exchangeInvite ? "未绑定"
                        : exchangeInviteStatus === "approved" ? `${exchangeInvite}（已生效）`
                        : exchangeInviteStatus === "pending" ? `${exchangeInvite}（待复核）`
                        : exchangeInviteStatus === "rejected" ? `${exchangeInvite}（已驳回）`
                        : exchangeInvite}
                    </b>
                  </div>
                  <div>
                    <span>Friend Code · 我的好友码</span>
                    <b>{me?.invite_code || "—"}</b>
                  </div>
                  <div>
                    <span>Subscription · 订阅状态</span>
                    <b style={{ color: sub?.active || sub?.exempt ? "var(--success)" : "var(--warning)" }}>
                      {sub?.exempt ? "合作豁免 · 免订阅" : sub?.active ? (sub.plan_id === "trial_5u" ? "试用版" : "正式版") : "未开通"}
                    </b>
                  </div>
                  <div>
                    <span>Expires At · 订阅到期</span>
                    <b>{sub?.exempt ? "长期有效" : sub?.expires_at ? `${fmtDate(sub.expires_at)}${sub.days_left != null ? ` · 剩 ${sub.days_left} 天` : ""}` : "—"}</b>
                  </div>
                  <div>
                    <span>Registered · 注册时间</span>
                    <b>{fmtTime(me?.registered_at)}</b>
                  </div>
                  <div>
                    <span>Bots · 跟单中 / 额度</span>
                    <b>{sub?.bots_used ?? 0} <em style={{ fontStyle: "normal", fontSize: 9, color: "var(--tertiary)" }}>/ {sub?.max_bots == null ? "不限" : sub.max_bots}</em></b>
                  </div>
                  <div>
                    <span>API Keys · 已绑定 / 额度</span>
                    <b>{totalBind} <em style={{ fontStyle: "normal", fontSize: 9, color: "var(--tertiary)" }}>/ {sub?.max_exchange_accounts == null ? "不限" : sub.max_exchange_accounts} 个</em></b>
                  </div>
                </div>
              </div>

              {/* ── 账户余额（总余额 + 分账户，单位 U） ── */}
              <div className="panel">
                <div className="panel-hdr">
                  <div className="panel-title"><span className="sec-dot"></span>账户余额</div>
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <span className="panel-sub">USDT · 实时读取已绑定账户</span>
                    <button
                      className="btn btn-secondary"
                      style={{ padding: "4px 12px", fontSize: 11 }}
                      onClick={() => void loadBalances()}
                      disabled={balLoading || totalBind === 0}
                    >
                      {balLoading ? "查询中…" : "刷新"}
                    </button>
                  </div>
                </div>

                {totalBind === 0 ? (
                  <div className="bal-empty">尚未绑定交易所账户，绑定 API Key 后可在此查看余额。</div>
                ) : balErr ? (
                  <div className="note danger">余额查询失败：{balErr}</div>
                ) : (
                  <>
                    <div className="bal-total">
                      <div>
                        <span>总余额 · Total</span>
                        <strong>{balances ? fmtUsdt(balances.total_usdt) : "—"} <em>U</em></strong>
                      </div>
                      <div>
                        <span>可用 · Available</span>
                        <strong style={{ fontSize: 18 }}>{balances ? fmtUsdt(balances.available_usdt) : "—"} <em>U</em></strong>
                      </div>
                      <div>
                        <span>账户 · Accounts</span>
                        <strong style={{ fontSize: 18 }}>{balances?.ok_count ?? 0} / {balances?.account_count ?? totalBind}</strong>
                      </div>
                    </div>
                    <div className="bal-list">
                      {(balances?.items ?? []).map((b) => (
                        <div key={b.id} className="bal-row">
                          <div className="bal-acc">
                            <b>{EXCHANGE_LABEL[b.exchange] || b.exchange}{b.label ? ` · ${b.label}` : ""}</b>
                            <span>API #{b.id}</span>
                          </div>
                          <div className="bal-nums">
                            {b.error ? (
                              <span className="bal-err">{b.error}</span>
                            ) : (
                              <>
                                <b>{fmtUsdt(b.total_usdt)} U</b>
                                <span>可用 {fmtUsdt(b.available_usdt)} U</span>
                              </>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="bal-hint">余额为各交易所合约账户 USDT 权益（可用 + 占用），约 1 秒内实时返回；单账户异常不影响其它账户汇总。</div>
                  </>
                )}
              </div>
              </>
            )}

            {/* ── API 密钥管理 ── */}
            {tab === "apikeys" && (
              <div className="panel">
                <div className="panel-hdr">
                  <div className="panel-title"><span className="sec-dot"></span>已绑定 API</div>
                  <span className="panel-sub">仅授权读取与合约交易 · 拒绝提现权限</span>
                </div>

                <div className="key-list">
                  {apiKeys.map((k) => (
                    <div key={k.id} className="key-row">
                      <div style={{ minWidth: 0 }}>
                        <b>{EXCHANGE_LABEL[k.exchange] || k.exchange} · USDT 合约</b>
                        <small>{k.label || "主账户"} · 已绑定</small>
                      </div>
                      <div className="k-perm">
                        <small>Permission</small>
                        <span>读取 / 合约交易</span>
                      </div>
                      <div>
                        <small>Bound · 绑定时间</small>
                        <span>{fmtTime(k.bound_at)}</span>
                      </div>
                      <div className="k-check">
                        <small>Checked · 最近校验</small>
                        <span>{fmtTime(k.last_checked_at)}</span>
                      </div>
                      <button
                        className="btn btn-secondary"
                        style={{ padding: "5px 12px", fontSize: 11.5, color: "var(--danger)", borderColor: "rgba(255,106,77,0.4)" }}
                        disabled={unbinding === String(k.id)}
                        onClick={() => onUnbindApi(k.id, `${EXCHANGE_LABEL[k.exchange] || k.exchange}${k.label ? `·${k.label}` : ""}`)}
                      >
                        {unbinding === String(k.id) ? "解绑中…" : "解绑"}
                      </button>
                    </div>
                  ))}

                  <button type="button" className="key-add" onClick={() => openBind(NEXT_SOURCE)}>
                    ＋ 绑定其他交易所 API · Binance / OKX / Bybit / Bitget
                  </button>
                </div>

                {apiKeys.length === 0 ? (
                  <div className="note" style={{ marginTop: 16 }}>
                    <strong style={{ color: "var(--fg)" }}>你还没有绑定任何 API Key</strong>
                    <div style={{ marginTop: 4 }}>
                      绑定后即可在「策略广场」跨所跟单任意信号源。支持 Gate / Binance / OKX / Bybit / Bitget，数量按套餐额度，可绑定任意一个或多个交易所。
                    </div>
                  </div>
                ) : (
                  <div style={{ fontSize: 10.5, color: "var(--tertiary)", marginTop: 12, fontFamily: "var(--font-geist-mono), monospace", letterSpacing: "0.06em" }}>
                    已绑定 {totalBind} 个 API Key · 可继续添加（受套餐额度限制）
                  </div>
                )}
              </div>
            )}

            {/* ── 资金流水（订阅支付 / 奖励 / 提现）── */}
            {tab === "funding" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
                <div className="panel">
                  <div className="panel-hdr">
                    <div className="panel-title"><span className="sec-dot"></span>订阅支付</div>
                    <span className="panel-sub">{fundingLoading ? "加载中…" : `${payments.length} 条`}</span>
                  </div>
                  {payments.length === 0 ? (
                    <div style={{ fontSize: 11.5, color: "var(--muted)" }}>暂无支付记录</div>
                  ) : (
                    <div className="key-list" style={{ marginTop: -1 }}>
                      {payments.map((p) => (
                        <div key={p.order_id} className="ledger-row">
                          <span>#{p.order_id} · {p.plan_id}</span>
                          <span className="n">{p.amount_usdt} USDT · {p.network.toUpperCase()}</span>
                          <span className="n" style={{ fontSize: 9.5, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--tertiary)" }}>{p.status}</span>
                          <span className="t">{fmtTime(p.created_at)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div className="panel">
                  <div className="panel-hdr">
                    <div className="panel-title"><span className="sec-dot"></span>邀请奖励</div>
                    <span className="panel-sub">{rewards.length} 条</span>
                  </div>
                  {rewards.length === 0 ? (
                    <div style={{ fontSize: 11.5, color: "var(--muted)" }}>暂无奖励记录</div>
                  ) : (
                    <div className="key-list" style={{ marginTop: -1 }}>
                      {rewards.map((r) => (
                        <div key={r.id} className="ledger-row">
                          <span>#{r.id} 邀请奖励</span>
                          <span className="n" style={{ color: "var(--success)" }}>+{r.amount_usdt} USDT</span>
                          <span className="n" style={{ fontSize: 9.5, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--tertiary)" }}>{r.status}</span>
                          <span className="t">{fmtTime(r.created_at)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div className="panel">
                  <div className="panel-hdr">
                    <div className="panel-title"><span className="sec-dot"></span>提现记录</div>
                    <span className="panel-sub">{withdrawals.length} 条</span>
                  </div>
                  {withdrawals.length === 0 ? (
                    <div style={{ fontSize: 11.5, color: "var(--muted)" }}>暂无提现记录</div>
                  ) : (
                    <div className="key-list" style={{ marginTop: -1 }}>
                      {withdrawals.map((w) => (
                        <div key={w.id} className="ledger-row">
                          <span>#{w.id} · {w.network.toUpperCase()}</span>
                          <span className="n">{w.amount_usdt} USDT<span style={{ color: "var(--tertiary)", fontSize: 10 }}>（手续费 {w.fee_usdt}）</span></span>
                          <span className="n" style={{ fontSize: 9.5, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--tertiary)" }}>{w.status}</span>
                          <span className="t">{fmtTime(w.created_at)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div style={{ fontSize: 11, color: "var(--tertiary)" }}>
                  交易所资金费流水请在「我的跟单 → 展开机器人 → 资金费流水」查看。
                </div>
              </div>
            )}

            {/* ── 所属交易所 ── */}
            {tab === "exchange" && (
              <>
                <div className="panel">
                  <div className="panel-hdr">
                    <div className="panel-title"><span className="sec-dot"></span>所属交易所（可切换）</div>
                    <span className="panel-sub">/v1/identity/choose-exchange</span>
                  </div>
                  <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 16 }}>
                    {["gate", "binance", "okx", "bybit", "bitget", "htx"].map((ex) => (
                      <span key={ex} className={`badge ${exchange === ex ? "badge-ok" : "badge-muted"}`}>
                        {EXCHANGE_LABEL[ex]}{exchange === ex ? "（当前）" : ""}
                      </span>
                    ))}
                  </div>
                  <form onSubmit={onChooseExchange} style={{ display: "flex", gap: 12, alignItems: "flex-end" }}>
                    <div style={{ flex: 1 }}>
                      <label className="label">切换所属交易所</label>
                      <select className="input" value={exchange} onChange={(e) => setExchange(e.target.value)}>
                        <option value="">请选择</option>
                        <option value="gate">Gate</option>
                        <option value="binance">Binance</option>
                        <option value="okx">OKX</option>
                        <option value="bybit">Bybit</option>
                        <option value="bitget">Bitget</option>
                        <option value="htx">HTX</option>
                      </select>
                    </div>
                    <button className="btn btn-primary" type="submit" disabled={loading || !exchange}>确认</button>
                  </form>
                  <div className="note" style={{ marginTop: 16 }}>
                    切换所属交易所需重新绑定该所 API 与交易所邀请码，已有机器人不受影响。
                  </div>
                </div>

                <div className="panel">
                  <div className="panel-hdr">
                    <div className="panel-title"><span className="sec-dot"></span>交易所邀请码</div>
                    <span className="panel-sub">/v1/identity/bind-exchange-invite</span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 12 }}>
                    {exchangeInviteStatus === "approved" && exchangeInvite
                      ? <>已绑定：<span style={{ fontFamily: "var(--font-geist-mono), monospace", color: "var(--accent)" }}>{exchangeInvite}</span> · 管理员复核通过，邀请奖励已发放</>
                      : exchangeInviteStatus === "pending" && exchangeInvite
                        ? <>已提交：<span style={{ fontFamily: "var(--font-geist-mono), monospace", color: "var(--warning)" }}>{exchangeInvite}</span> · 等待管理员复核，通过后发放邀请奖励</>
                        : exchangeInviteStatus === "rejected" && exchangeInvite
                          ? <>提交的 <span style={{ fontFamily: "var(--font-geist-mono), monospace", color: "var(--danger)" }}>{exchangeInvite}</span> 未通过管理员复核，请重新绑定</>
                          : "绑定平台交易所邀请码完成合作归属核实，管理员复核通过后发放邀请奖励（注册后可随时补填，通过后不可更改）"}
                  </div>
                  {exchangeInviteStatus !== "approved" && exchangeInviteStatus !== "pending" && (
                    <form onSubmit={onBindExchangeInvite} style={{ display: "flex", gap: 12, alignItems: "flex-end" }}>
                      <div style={{ flex: 1 }}>
                        <label className="label">邀请码</label>
                        <input className="input" value={inviteCode} onChange={(e) => setInviteCode(e.target.value)} placeholder="如 8F3K2A" />
                      </div>
                      <button className="btn btn-primary" type="submit" disabled={loading || !inviteCode}>{exchangeInviteStatus === "rejected" ? "重新绑定" : "绑定"}</button>
                    </form>
                  )}
                </div>

                <div className="panel">
                  <div className="panel-hdr">
                    <div className="panel-title"><span className="sec-dot"></span>好友邀请码绑定</div>
                    <span className="panel-sub">/v1/identity/bind-invite</span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 12 }}>
                    填写邀请你的好友的邀请码，建立上级关系（仅限注册后 24 小时内绑定，绑定后无法更改）
                  </div>
                  <form onSubmit={onBindFriendInvite} style={{ display: "flex", gap: 12, alignItems: "flex-end" }}>
                    <div style={{ flex: 1 }}>
                      <input className="input" value={friendCode} onChange={(e) => { setFriendCode(e.target.value); setFriendMsg(""); }} placeholder="请输入好友邀请码" />
                    </div>
                    <button className="btn btn-primary" type="submit" disabled={loading || !friendCode}>绑定</button>
                  </form>
                  {friendMsg && (
                    <div style={{ fontSize: 13, marginTop: 10, color: friendMsg.includes("成功") ? "var(--success)" : "var(--danger)" }}>
                      {friendMsg}
                    </div>
                  )}
                </div>
              </>
            )}

            {/* ── 安全设置 ── */}
            {tab === "security" && (
              <div className="panel">
                <div className="panel-hdr">
                  <div className="panel-title"><span className="sec-dot"></span>安全设置</div>
                  <span className="panel-sub">/v1/auth/change-password</span>
                </div>
                {pwdMsg && <div style={{ color: "var(--success)", fontSize: 13, marginBottom: 10 }}>{pwdMsg}</div>}
                {pwdErr && <div className="error-box" style={{ marginBottom: 10 }}>{pwdErr}</div>}
                <form onSubmit={onChangePassword} style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <label className="label">原密码</label>
                    <input className="input" type="password" value={pwdForm.old_password} onChange={(e) => setPwdForm({ ...pwdForm, old_password: e.target.value })} placeholder="输入原密码" />
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <label className="label">新密码</label>
                    <input className="input" type="password" value={pwdForm.new_password} onChange={(e) => setPwdForm({ ...pwdForm, new_password: e.target.value })} placeholder="至少 8 位，含字母与数字" />
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <label className="label">确认新密码</label>
                    <input className="input" type="password" value={pwdForm.confirm} onChange={(e) => setPwdForm({ ...pwdForm, confirm: e.target.value })} placeholder="再次输入新密码" />
                  </div>
                  <div style={{ display: "flex", alignItems: "flex-end" }}>
                    <button className="btn btn-primary" type="submit" disabled={loading || !pwdForm.old_password || !pwdForm.new_password}>
                      确认修改
                    </button>
                  </div>
                </form>
                {/* 安全风控提示条 */}
                <div className="note warn" style={{ marginTop: 20 }}>
                  风控提示：若账号被标记高危，提现与奖励核实将延长至 48h。
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 绑定 API 弹窗 */}
      {bindOpen && (
        <div
          style={{ position: "fixed", inset: 0, background: "rgba(11,10,8,0.75)", backdropFilter: "blur(4px)", zIndex: 500, display: "flex", alignItems: "center", justifyContent: "center" }}
          onClick={() => setBindOpen(false)}
        >
          <div
            style={{ width: 520, maxWidth: "92vw", background: "var(--surface-overlay)", border: "1px solid var(--rule)", borderRadius: 0, boxShadow: "0 16px 48px rgba(0,0,0,0.45)", padding: 24, display: "flex", flexDirection: "column", gap: 12, animation: "toastIn .22s ease" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ fontSize: 16, fontWeight: 600 }}>绑定交易所 API</div>
              <button style={{ background: "none", border: "none", color: "var(--muted)", fontSize: 16, cursor: "pointer", padding: 4 }} onClick={() => setBindOpen(false)}>✕</button>
            </div>
            <form onSubmit={onBindApi} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <label className="label">交易所</label>
                <select className="input" value={bindExchange} onChange={(e) => setBindExchange(e.target.value)}>
                  <option value="gate">Gate（支持 USDT 合约）</option>
                  <option value="binance">Binance</option>
                  <option value="okx">OKX</option>
                  <option value="bybit">Bybit</option>
                  <option value="bitget">Bitget</option>
                  <option value="htx">HTX</option>
                </select>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <label className="label">账户备注（可选，便于区分同交易所多账户）</label>
                <input className="input" value={keyLabel} onChange={(e) => setKeyLabel(e.target.value)} placeholder="如：主账户 / 子账户 2" maxLength={64} />
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <label className="label">API Key</label>
                <input className="input" style={{ fontFamily: "var(--font-geist-mono), monospace" }} value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="粘贴 API Key" />
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <label className="label">API Secret（AES-256-GCM 加密存储）</label>
                <input className="input" style={{ fontFamily: "var(--font-geist-mono), monospace" }} type="password" value={apiSecret} onChange={(e) => setApiSecret(e.target.value)} placeholder="粘贴 Secret" />
              </div>
              {(bindExchange === "okx" || bindExchange === "bitget") && (
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <label className="label">API Passphrase（创建 API 时设置的口令）</label>
                  <input className="input" type="password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} placeholder="OKX / Bitget 必填" />
                </div>
              )}
              <div style={{ padding: 12, border: "1px solid var(--rule)", borderLeft: "2px solid var(--accent)", fontSize: 12, color: "var(--muted)", lineHeight: 1.7 }}>
                {(EXCHANGE_HINTS[bindExchange] || []).map((h) => (
                  <div key={h}>· {h}</div>
                ))}
              </div>
              <div style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: 12, border: "1px solid var(--rule)", borderLeft: "2px solid var(--danger)", fontSize: 12, color: "var(--danger)", lineHeight: 1.6 }}>
                <span>⚠</span>
                <span>仅授予「读取 + 合约交易」权限，<strong>严禁绑定带提现权限的 Key</strong>（将拒绝绑定并提示）</span>
              </div>
              <div style={{ display: "flex", gap: 12, marginTop: 4 }}>
                <button type="button" className="btn btn-secondary" style={{ flex: 1 }} onClick={() => setBindOpen(false)}>取消</button>
                <button type="submit" className="btn btn-primary" style={{ flex: 1 }} disabled={loading || !apiKey || !apiSecret || ((bindExchange === "okx" || bindExchange === "bitget") && !passphrase)}>
                  {loading ? "校验中…" : "校验并绑定"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </main>
  );
}
