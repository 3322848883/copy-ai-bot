"use client";

import { useEffect, useState } from "react";
import CompareBar from "../CompareBar";
import BoneDashboard from "../_variants/bone";
import DraftDashboard from "../_variants/draft";
import "../preview.css";
import "./theme.css";

type Theme = "A" | "F";

export default function ThemeStage() {
  const [theme, setTheme] = useState<Theme>("A");

  useEffect(() => {
    const saved = window.localStorage.getItem("oa-preview-theme");
    if (saved === "A" || saved === "F") setTheme(saved);
  }, []);

  const pick = (next: Theme) => {
    setTheme(next);
    window.localStorage.setItem("oa-preview-theme", next);
  };

  return (
    <div className="th-stage" data-theme={theme}>
      <div className="th-switch" role="group" aria-label="主题切换">
        <span>THEME</span>
        <button type="button" data-on={theme === "A"} onClick={() => pick("A")}>
          A · BONE
        </button>
        <button type="button" data-on={theme === "F"} onClick={() => pick("F")}>
          F · DRAFT
        </button>
      </div>
      <div hidden={theme !== "A"}>
        <BoneDashboard />
      </div>
      <div hidden={theme !== "F"}>
        <DraftDashboard />
      </div>
      <CompareBar current={theme} />
    </div>
  );
}
