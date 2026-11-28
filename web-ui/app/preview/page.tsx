import CompareBar from "./CompareBar";
import BoneDashboard from "./_variants/bone";

export default function PreviewPage() {
  return (
    <>
      <BoneDashboard />
      <CompareBar current="A" />
    </>
  );
}
