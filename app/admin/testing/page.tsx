import { notFound } from "next/navigation";
import { staffPage } from "@/lib/admin-access";
import { isUatMode } from "@/lib/uat-policy";
import { getLocale } from "@/lib/i18n";
import { UatTestingCenter } from "@/components/uat-testing-center";
import { getUatTestingSnapshot } from "./actions";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const metadata = {
  title: "UAT Testing Center | Symphony of Faith",
  robots: { index: false, follow: false },
};

export const maxDuration = 60;

export default async function TestingPage() {
  if (!isUatMode()) notFound();
  const actor = await staffPage("settings");
  if (actor.role !== "ADMIN" || actor.is_demo) notFound();
  const [snapshot, locale] = await Promise.all([
    getUatTestingSnapshot(),
    getLocale(),
  ]);
  return <UatTestingCenter snapshot={snapshot} locale={locale} />;
}
