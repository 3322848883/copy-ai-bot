"use client";

import { useId, type CSSProperties } from "react";

type Motif = "rings" | "grid" | "waves" | "arc" | "stripes" | "orbit" | "prism" | "blocks" | "bars" | "cut";

export type AvatarDef = {
  key: string;
  label: string;
  bg: [string, string];
  ink: string;
  accent: string;
  motif: Motif;
};

/** 10 套内置头像（与后端 AVATAR_KEYS 对应：av_1..av_10），几何图形而非表情。 */
export const AVATARS: AvatarDef[] = [
  { key: "av_1", label: "余烬", bg: ["#1a0f0a", "#3a1508"], ink: "#ff8a5c", accent: "#ff4d1c", motif: "rings" },
  { key: "av_2", label: "蓝图", bg: ["#0b1830", "#122a4a"], ink: "#6ea8ff", accent: "#ff4d1c", motif: "grid" },
  { key: "av_3", label: "薄荷", bg: ["#07130f", "#0e2a20"], ink: "#86e3b5", accent: "#d8fff0", motif: "waves" },
  { key: "av_4", label: "日弧", bg: ["#1b1408", "#33240c"], ink: "#e8b45a", accent: "#ffe1a3", motif: "arc" },
  { key: "av_5", label: "沙丘", bg: ["#14100c", "#2a1f14"], ink: "#d9a066", accent: "#f3d4ac", motif: "stripes" },
  { key: "av_6", label: "轨道", bg: ["#0b0f1a", "#1a2440"], ink: "#8fa8ff", accent: "#e6ebff", motif: "orbit" },
  { key: "av_7", label: "棱镜", bg: ["#120b1c", "#2a1140"], ink: "#c084fc", accent: "#ff4d1c", motif: "prism" },
  { key: "av_8", label: "垒块", bg: ["#10130d", "#1e2a18"], ink: "#9fbf7a", accent: "#e5f5cf", motif: "blocks" },
  { key: "av_9", label: "信号", bg: ["#0a1218", "#102a33"], ink: "#67d5e8", accent: "#c8f7ff", motif: "bars" },
  { key: "av_10", label: "纸刻", bg: ["#f2ede3", "#dcd2c2"], ink: "#0e2136", accent: "#ff4d1c", motif: "cut" },
];

export function avatarDef(key?: string | null): AvatarDef | null {
  return AVATARS.find((a) => a.key === key) ?? null;
}

function Motif({ motif, ink, accent }: { motif: Motif; ink: string; accent: string }) {
  switch (motif) {
    case "rings":
      return (
        <>
          <circle cx="50" cy="50" r="34" fill="none" stroke={ink} strokeWidth="3" opacity=".45" />
          <circle cx="50" cy="50" r="23" fill="none" stroke={ink} strokeWidth="3" opacity=".75" />
          <circle cx="50" cy="50" r="12" fill={accent} />
        </>
      );
    case "grid":
      return (
        <>
          {[20, 40, 60, 80].map((p) => (
            <g key={p}>
              <line x1={p} y1="10" x2={p} y2="90" stroke={ink} strokeWidth="1.4" opacity=".35" />
              <line x1="10" y1={p} x2="90" y2={p} stroke={ink} strokeWidth="1.4" opacity=".35" />
            </g>
          ))}
          <rect x="38" y="38" width="24" height="24" fill={accent} />
        </>
      );
    case "waves":
      return (
        <>
          {[34, 50, 66].map((y, i) => (
            <path key={y} d={`M8 ${y} Q 29 ${y - 12 + i * 2}, 50 ${y} T 92 ${y}`} fill="none" stroke={ink} strokeWidth={i === 1 ? 4 : 2.4} opacity={i === 1 ? 1 : 0.55} strokeLinecap="round" />
          ))}
        </>
      );
    case "arc":
      return (
        <>
          <path d="M16 72 A 34 34 0 0 1 84 72" fill="none" stroke={ink} strokeWidth="5" strokeLinecap="round" opacity=".85" />
          <circle cx="50" cy="72" r="7" fill={accent} />
          <line x1="16" y1="72" x2="84" y2="72" stroke={ink} strokeWidth="2" opacity=".4" />
        </>
      );
    case "stripes":
      return (
        <g transform="rotate(-28 50 50)">
          {[30, 44, 58, 72].map((x, i) => (
            <rect key={x} x={x} y="14" width={i === 1 ? 9 : 5} height="72" rx="2.5" fill={i === 1 ? accent : ink} opacity={i === 1 ? 1 : 0.5} />
          ))}
        </g>
      );
    case "orbit":
      return (
        <>
          <ellipse cx="50" cy="50" rx="36" ry="15" fill="none" stroke={ink} strokeWidth="2.6" opacity=".65" transform="rotate(-24 50 50)" />
          <ellipse cx="50" cy="50" rx="36" ry="15" fill="none" stroke={ink} strokeWidth="2.6" opacity=".35" transform="rotate(38 50 50)" />
          <circle cx="50" cy="50" r="10" fill={accent} />
          <circle cx="78" cy="30" r="4.5" fill={ink} />
        </>
      );
    case "prism":
      return (
        <>
          <polygon points="50,16 84,80 16,80" fill="none" stroke={ink} strokeWidth="3.2" strokeLinejoin="round" opacity=".85" />
          <polygon points="50,40 66,72 34,72" fill={accent} opacity=".9" />
          <line x1="50" y1="16" x2="50" y2="40" stroke={ink} strokeWidth="2" opacity=".55" />
        </>
      );
    case "blocks":
      return (
        <>
          <rect x="20" y="52" width="26" height="26" fill={ink} opacity=".45" />
          <rect x="50" y="52" width="26" height="26" fill={ink} opacity=".75" />
          <rect x="35" y="24" width="26" height="26" fill={accent} />
        </>
      );
    case "bars":
      return (
        <>
          {[
            [24, 38],
            [38, 56],
            [52, 30],
            [66, 64],
          ].map(([x, h], i) => (
            <rect key={x} x={x} y={82 - h} width="8" height={h} rx="2" fill={i === 1 ? accent : ink} opacity={i === 1 ? 1 : 0.55} />
          ))}
          <line x1="18" y1="82" x2="82" y2="82" stroke={ink} strokeWidth="2" opacity=".6" />
        </>
      );
    case "cut":
      return (
        <>
          <circle cx="42" cy="50" r="24" fill={ink} />
          <rect x="52" y="26" width="26" height="48" fill={accent} />
          <circle cx="72" cy="62" r="9" fill="#f2ede3" />
        </>
      );
    default:
      return null;
  }
}

/** 用户头像：内置几何头像 / 用户上传图片 / 昵称首字符兜底。 */
export default function UserAvatar({
  avatar,
  nickname,
  size = 32,
  radius = 4,
}: {
  avatar?: string | null;
  nickname?: string | null;
  size?: number;
  radius?: number;
}) {
  const uid = useId().replace(/:/g, "");
  const def = avatarDef(avatar);
  const initial = (nickname || "U").trim().slice(0, 1).toUpperCase();
  const base: CSSProperties = {
    width: size,
    height: size,
    borderRadius: radius,
    borderColor: def ? "rgba(255,255,255,.08)" : "var(--rule)",
    color: def ? "#fff" : "var(--fg)",
  };

  if (avatar?.startsWith("data:image/")) {
    return (
      <img
        src={avatar}
        alt=""
        className="ua"
        style={{ ...base, objectFit: "cover", background: "var(--surface-overlay)" }}
      />
    );
  }

  if (!def) {
    return (
      <span className="ua" style={{ ...base, fontSize: Math.round(size * 0.42), background: "var(--surface-overlay)" }} aria-hidden="true">
        {initial}
      </span>
    );
  }

  const gid = `avg-${uid}-${def.key}`;
  return (
    <span className="ua" style={base} title={def.label} aria-hidden="true">
      <svg viewBox="0 0 100 100" width={size} height={size} style={{ display: "block" }}>
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor={def.bg[0]} />
            <stop offset="100%" stopColor={def.bg[1]} />
          </linearGradient>
        </defs>
        <rect width="100" height="100" fill={`url(#${gid})`} />
        <Motif motif={def.motif} ink={def.ink} accent={def.accent} />
      </svg>
    </span>
  );
}
