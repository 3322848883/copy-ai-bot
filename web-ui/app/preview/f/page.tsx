import CompareBar from "../CompareBar";
import DraftDashboard from "../_variants/draft";

export default function DraftPreviewPage() {
  return (
    <>
      <DraftDashboard />
      <CompareBar current="F" />
    </>
  );
}
