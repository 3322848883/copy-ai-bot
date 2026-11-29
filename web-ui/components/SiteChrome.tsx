"use client";

import type { CSSProperties, ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import Nav from "@/components/Nav";
import ThemeToggle from "@/components/ThemeToggle";
import AnnouncementBanner from "@/components/AnnouncementBanner";
import AnnouncementPopup from "@/components/AnnouncementPopup";
import Footer from "@/components/Footer";

/** 全站外壳：设计样板路由使用独立画布，不渲染旧导航、背景与页脚。 */
export default function SiteChrome({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  if (pathname?.startsWith("/preview")) {
    return <>{children}</>;
  }
  const bare = pathname === "/login" || pathname === "/register";
  return (
    <>
      <div className="aurora" />
      <div className="grid-bg" />
      <div className="bg-dots" />
      <div className="bg-sweep" />
      <div className="bg-noise" />
      <div className="bg-particles">
        <i style={{ left: "6%", "--dur": "17s", "--delay": "0s", "--drift": "14px" } as CSSProperties}></i>
        <i style={{ left: "14%", "--dur": "23s", "--delay": "4s", "--drift": "-12px" } as CSSProperties}></i>
        <i style={{ left: "23%", "--dur": "19s", "--delay": "8s", "--drift": "10px" } as CSSProperties}></i>
        <i style={{ left: "32%", "--dur": "25s", "--delay": "1s", "--drift": "-16px" } as CSSProperties}></i>
        <i style={{ left: "41%", "--dur": "16s", "--delay": "6s", "--drift": "12px" } as CSSProperties}></i>
        <i style={{ left: "52%", "--dur": "21s", "--delay": "11s", "--drift": "-10px" } as CSSProperties}></i>
        <i style={{ left: "61%", "--dur": "18s", "--delay": "2s", "--drift": "16px" } as CSSProperties}></i>
        <i style={{ left: "70%", "--dur": "24s", "--delay": "9s", "--drift": "-14px" } as CSSProperties}></i>
        <i style={{ left: "79%", "--dur": "20s", "--delay": "5s", "--drift": "10px" } as CSSProperties}></i>
        <i style={{ left: "88%", "--dur": "22s", "--delay": "12s", "--drift": "-12px" } as CSSProperties}></i>
        <i style={{ left: "94%", "--dur": "17s", "--delay": "7s", "--drift": "8px" } as CSSProperties}></i>
        <i style={{ left: "10%", "--dur": "26s", "--delay": "14s", "--drift": "-8px" } as CSSProperties}></i>
      </div>
      <Nav />
      {bare && (
        <>
          <Link href="/" className="auth-home">← 返回首页</Link>
          <div className="auth-theme"><ThemeToggle /></div>
        </>
      )}
      <AnnouncementBanner />
      <AnnouncementPopup />
      <div className={bare ? "site-main site-main-auth" : "site-main"}>{children}</div>
      <Footer />
    </>
  );
}
