"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { apiFetch, tokenStore } from "@/lib/api";
import { useToast } from "@/components/Toast";

type Variable = { name: string; desc: string };
type NotifyType = {
  key: string;
  label: string;
  description: string;
  variables: Variable[];
  defaults: Record<string, string>;
  templates: Record<string, string>;
  overridden: string[];
  default_note?: string;
};

const FIELDS: { key: string; label: string; hint: string }[] = [
  { key: "title", label: "标题模板", hint: "各渠道共用；留空使用默认标题" },
  { key: "text", label: "通用文本", hint: "站内消息 / 飞书 / 微信 / QQ 默认内容" },
  { key: "markdown", label: "企业微信 Markdown", hint: "留空则用通用文本渲染" },
  { key: "telegram", label: "Telegram HTML", hint: "支持 <b> 等受限标签；留空自动排版" },
  { key: "email", label: "邮件 HTML", hint: "留空自动排版" },
  { key: "feishu", label: "飞书覆盖", hint: "留空使用通用文本" },
  { key: "wecom", label: "企微覆盖", hint: "留空使用 Markdown 模板" },
  { key: "qqbot", label: "QQ 覆盖", hint: "留空使用通用文本" },
  { key: "wechat", label: "微信覆盖", hint: "留空使用通用文本" },
];

/** 通知模板：按通知类型编辑标题与各渠道文案（空 = 使用默认）。 */
export default function NotifyTemplatesPage() {
  const router = useRouter();
  const toast = useToast();
  const [types, setTypes] = useState<NotifyType[]>([]);
  const [active, setActive] = useState<string>("");
  const [forms, setForms] = useState<Record<string, Record<string, string>>>({});
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await apiFetch<{ types: NotifyType[] }>("/admin/v1/settings/notify-templates", {}, tokenStore.adminAccess);
      setTypes(data.types);
      const next: Record<string, Record<string, string>> = {};
      for (const item of data.types) {
        const form: Record<string, string> = {};
        // 只回填「已覆盖」字段；默认值放 placeholder，避免保存时把默认值固化成覆盖
        for (const field of FIELDS) {
          form[field.key] = item.overridden.includes(field.key) ? item.templates[field.key] || "" : "";
        }
        next[item.key] = form;
      }
      setForms(next);
      setActive((prev) => prev || data.types[0]?.key || "");
    } catch (e) {
      toast("error", e instanceof Error ? e.message : "加载失败");
    }
  }, [toast]);

  useEffect(() => {
    if (!tokenStore.adminAccess) {
      router.push("/login");
      return;
    }
    load();
  }, [load, router]);

  const current = useMemo(() => types.find((t) => t.key === active), [types, active]);
  const form = forms[active] || {};

  function setField(key: string, value: string) {
    setForms((prev) => ({ ...prev, [active]: { ...(prev[active] || {}), [key]: value } }));
  }

  async function save() {
    if (!active) return;
    setSaving(true);
    try {
      const payload = { templates: { [active]: forms[active] || {} } };
      await apiFetch(
        "/admin/v1/settings/notify-templates",
        { method: "POST", body: JSON.stringify(payload) },
        tokenStore.adminAccess,
      );
      toast("success", `${current?.label || active} 模板已保存`);
      await load();
    } catch (e) {
      toast("error", e instanceof Error ? e.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }

  function resetDefaults() {
    const empty: Record<string, string> = {};
    for (const field of FIELDS) empty[field.key] = "";
    setForms((prev) => ({ ...prev, [active]: empty }));
    toast("success", "已清空覆盖项，保存后生效");
  }

  return (
    <div>
      <div className="page-eyebrow">NOTIFICATIONS · 通知模板</div>
      <h1 className="page-title">
        通知模板<small>按类型维护标题与各渠道文案，留空使用默认</small>
      </h1>

      <div className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-hdr">
          <div className="panel-title"><span className="sec-dot"></span>通知类型</div>
          <span className="panel-sub">/admin/v1/settings/notify-templates</span>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, padding: "4px 0 8px" }}>
          {types.map((item) => (
            <button
              key={item.key}
              className={`btn ${item.key === active ? "btn-primary" : "btn-secondary"}`}
              onClick={() => setActive(item.key)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {current && (
        <div className="panel">
          <div className="panel-hdr">
            <div className="panel-title">
              <span className="sec-dot"></span>
              {current.label}
              <span style={{ marginLeft: 8, fontSize: 12, color: "var(--text-muted)" }}>{current.key}</span>
            </div>
            <span className="panel-sub">{current.description}</span>
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "8px 0 14px" }}>
            {current.variables.map((v) => (
              <code
                key={v.name}
                style={{
                  fontSize: 12,
                  padding: "2px 8px",
                  borderRadius: 999,
                  background: "rgba(148,163,184,.12)",
                  color: "var(--text-muted)",
                }}
              >
                {"{" + v.name + "}"}
              </code>
            ))}
          </div>
          {current.default_note && (
            <p style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 0 }}>{current.default_note}</p>
          )}

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: 14 }}>
            {FIELDS.map((field) => (
              <div className="field" key={field.key}>
                <label className="field-label">
                  {field.label}
                  {current.overridden.includes(field.key) && (
                    <span style={{ marginLeft: 6, color: "var(--accent, #00d4aa)", fontSize: 11 }}>已覆盖</span>
                  )}
                </label>
                {field.key === "title" ? (
                  <input
                    className="input"
                    value={form[field.key] || ""}
                    placeholder={current.defaults[field.key] || "留空使用默认标题"}
                    onChange={(e) => setField(field.key, e.target.value)}
                  />
                ) : (
                  <textarea
                    className="input"
                    style={{ minHeight: 108, fontFamily: "var(--font-geist-mono), monospace", fontSize: 12 }}
                    value={form[field.key] || ""}
                    placeholder={current.defaults[field.key] || field.hint}
                    onChange={(e) => setField(field.key, e.target.value)}
                  />
                )}
                <span style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 4 }}>{field.hint}</span>
              </div>
            ))}
          </div>

          <div style={{ display: "flex", gap: 10, marginTop: 18 }}>
            <button className="btn btn-secondary" onClick={resetDefaults} disabled={saving}>
              恢复默认
            </button>
            <button className="btn btn-primary" onClick={save} disabled={saving}>
              {saving ? "保存中…" : "保存模板"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
