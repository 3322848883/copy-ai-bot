import Link from "next/link";

export default function CompareBar({
  current,
  sub,
}: {
  current: "A" | "B" | "C" | "D" | "E" | "F";
  sub?: "strategies";
}) {
  const suffix = sub ? `/${sub}` : "";
  return (
    <nav className="pv-compare" aria-label="设计版本切换">
      <span className="pv-compare-label">VERSION</span>
      <Link href={`/preview${suffix}`} data-on={current === "A"}>A · BONE</Link>
      <Link href="/preview/paper" data-on={current === "B"}>B · PAPER</Link>
      <Link href={`/preview/signal${suffix}`} data-on={current === "C"}>C · SIGNAL</Link>
      <Link href="/preview/d" data-on={current === "D"}>D · HYBRID</Link>
      <Link href="/preview/e" data-on={current === "E"}>E · COBALT</Link>
      <Link href={`/preview/f${suffix}`} data-on={current === "F"}>F · DRAFT</Link>
    </nav>
  );
}
