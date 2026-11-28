import { redirect } from "next/navigation";

/** 旧地址兼容：/billing → /subscriptions（订阅/计费页）。 */
export default function BillingPage() {
  redirect("/subscriptions");
}
