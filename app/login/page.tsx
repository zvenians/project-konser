import Link from "next/link";
import { redirect } from "next/navigation";
import { demoLogin } from "@/app/actions";
import { demoModeEnabled } from "@/lib/demo-config";
import { getLocale } from "@/lib/i18n";

export const metadata = { robots: { index: false, follow: false } };

export default async function LegacyLoginPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  if (!demoModeEnabled()) redirect("/admin/login");
  const [locale, params] = await Promise.all([getLocale(), searchParams]);
  const en = locale === "en";
  return <main className="auth-page event-container">
    <div className="auth-heading"><h1>{en ? "Testing access" : "Akses pengujian"}</h1></div>
    <form action={demoLogin} className="panel">
      <input type="hidden" name="role" value="customer" />
      <input type="hidden" name="next" value={params.next === "checkout" ? "/checkout" : "/account"} />
      <button type="submit">{en ? "Sign in as Demo Customer" : "Masuk sebagai Demo Customer"}</button>
    </form>
    <Link href="/admin/login">{en ? "Staff sign-in" : "Masuk panitia"}</Link>
  </main>;
}
