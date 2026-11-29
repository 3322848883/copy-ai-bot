"use client";

import { useEffect, useState } from "react";

type Theme = "bone" | "draft";

const KEY = "oa-theme";

/** A / F 双主题切换：写入 html[data-theme]，localStorage 与前台共享 oa-theme。 */
export default function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>("bone");

  useEffect(() => {
    const saved: Theme = localStorage.getItem(KEY) === "draft" ? "draft" : "bone";
    setTheme(saved);
    document.documentElement.setAttribute("data-theme", saved);
  }, []);

  function pick(next: Theme) {
    setTheme(next);
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem(KEY, next);
  }

  return (
    <div className="theme-switch" role="group" aria-label="界面主题">
      <button
        type="button"
        data-on={theme === "bone"}
        aria-pressed={theme === "bone"}
        title="A · Bone & Ember"
        onClick={() => pick("bone")}
      >
        A
      </button>
      <button
        type="button"
        data-on={theme === "draft"}
        aria-pressed={theme === "draft"}
        title="F · Drafting Room"
        onClick={() => pick("draft")}
      >
        F
      </button>
    </div>
  );
}
