import Link from "next/link";
import { redirect } from "next/navigation";
import { staffPage } from "@/lib/admin-access";
import { staffHome, visibleAdminSections } from "@/lib/admin-routes";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { getLocale } from "@/lib/i18n";
import { adminMoney } from "@/lib/admin-view";

export default async function Overview() {
  const staff = await staffPage();
  if (staff.role !== "ADMIN") redirect(staffHome(staff.role) ?? "/admin/login");
  const demo = demoModeEnabled();
  const locale = await getLocale();
  const en = locale === "en";
  const [totals] = await db()`SELECT
    (SELECT count(*)::integer FROM orders WHERE is_demo=${demo} AND status='CONFIRMED') AS confirmed,
    (SELECT count(*)::integer FROM orders WHERE is_demo=${demo} AND status='PAYMENT_REVIEW')
     + (SELECT count(*)::integer FROM payment_submissions p JOIN donations d ON d.id=p.source_id
         WHERE d.is_demo=${demo} AND d.status='PENDING' AND p.source_type='DONATION' AND p.status='SUBMITTED') AS reviews,
    (SELECT coalesce(sum(amount),0) FROM donations WHERE is_demo=${demo} AND status='VERIFIED') AS donations,
    (SELECT count(*)::integer FROM ticket_checkins c JOIN ticket_inventory t ON t.id=c.ticket_id WHERE t.is_demo=${demo}) AS checked_in`;
  const cards = [
    ["/admin/transactions", en ? "Awaiting review" : "Menunggu verifikasi", totals.reviews],
    ["/admin/transactions", en ? "Confirmed orders" : "Pesanan terverifikasi", totals.confirmed],
    ["/admin/donations", en ? "Verified donations" : "Donasi terverifikasi", adminMoney(totals.donations, locale)],
    ["/admin/check-in", en ? "Checked in" : "Sudah check-in", totals.checked_in],
  ];
  return <main className="ops-page">
    <h1>{en ? "Operations overview" : "Ringkasan operasional"}</h1>
    <div className="metric-grid">{cards.map(([route, label, amount]) => <div key={label}><Link href={route}><span>{label}</span><strong>{amount}</strong></Link></div>)}</div>
    <section className="dashboard-section">
      <h2>{en ? "Staff tools" : "Alat panitia"}</h2>
      <div className="ops-links">{visibleAdminSections(staff.role).slice(1).map((entry) => <Link key={entry.path} href={entry.path}>{entry[locale]}</Link>)}</div>
    </section>
  </main>;
}
