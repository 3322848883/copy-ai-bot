"use client";

import { usePathname } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import type { CSSProperties } from "react";
import { apiFetch } from "@/lib/api";
import { useWsChannel } from "@/components/WsProvider";

type Announcement = {
  id: number;
  title: string;
  body: string | null;
  level: string;
  display_type?: string;
  pinned: boolean;
  published_at?: string | null;
};

const SEEN_KEY = "ss_ann_popup_seen";

const LEVEL_STYLE: Record<string, { color: string; icon: string; label: string }> = {
  info: { color: "var(--accent)", icon: "📣", label: "平台公告" },
  warning: { color: "var(--warning)", icon: "⚠", label: "重要提醒" },
  critical: { color: "var(--danger)", icon: "🚨", label: "紧急通知" },
};

function readSeen(): number[] {
  try {
    const raw = localStorage.getItem(SEEN_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((x) => typeof x === "number") : [];
  } catch {
    return [];
  }
}

function markSeen(id: number) {
  const seen = readSeen();
  if (!seen.includes(id)) seen.push(id);
  localStorage.setItem(SEEN_KEY, JSON.stringify(seen.slice(-100)));
}

/** 公告弹窗：仅展示 display_type=popup/both 的已发布公告，按公告 id 每个只弹一次。 */
export default function AnnouncementPopup() {
  const pathname = usePathname();
  const [ann, setAnn] = useState<Announcement | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await apiFetch<{ items: Announcement[] }>("/v1/announcements?limit=50");
      const seen = readSeen();
      const next =
        r.items.find(
          (a) =>
            ((a.display_type ?? "banner") === "popup" || a.display_type === "both") &&
            !seen.includes(a.id),
        ) ?? null;
      setAnn(next);
    } catch {
      /* 公告拉取失败不打扰用户 */
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useWsChannel("announcement.new", useCallback((data: unknown) => {
    const a = data as Announcement;
    if (!a || typeof a.id !== "number") return;
    if (a.display_type !== "popup" && a.display_type !== "both") return;
    if (readSeen().includes(a.id)) return;
    setAnn(a);
  }, []));

  const close = useCallback(() => {
    setAnn((cur) => {
      if (cur) markSeen(cur.id);
      return null;
    });
  }, []);

  useEffect(() => {
    if (!ann) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [ann, close]);

  if (!ann) return null;
  if (pathname === "/login" || pathname === "/register" || pathname?.startsWith("/preview")) return null;

  const s = LEVEL_STYLE[ann.level] ?? LEVEL_STYLE.info;

  return (
    <div
      className="ann-pop-overlay"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        className="ann-pop"
        role="dialog"
        aria-modal="true"
        aria-label={ann.title}
        style={{ "--ann-color": s.color } as CSSProperties}
      >
        <div className="ann-pop-hdr">
          <div>
            <div className="ann-pop-kicker">
              <span>{s.icon}</span>
              {s.label}
              {ann.pinned && <span className="ann-pop-pin">置顶</span>}
            </div>
            <div className="ann-pop-title">{ann.title}</div>
          </div>
          <button className="ann-pop-close" onClick={close} aria-label="关闭公告">✕</button>
        </div>
        {ann.body && <div className="ann-pop-body">{ann.body}</div>}
        <div className="ann-pop-foot">
          <span className="ann-pop-time">
            {ann.published_at ? new Date(ann.published_at).toLocaleString("zh-CN", { hour12: false }) : "刚刚发布"}
          </span>
          <button className="btn btn-primary ann-pop-ok" onClick={close}>我知道了</button>
        </div>
      </div>
    </div>
  );
}
