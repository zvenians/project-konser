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
    (SELECT count(*)::integer FROM ticket_checkins c JOIN ticket_inventory t ON t.id=c.ticket_id WHERE t.is_demo=${demo} AND t.status='SOLD') AS checked_in,
    (SELECT sum(capacity)::int FROM ticket_classes WHERE mode='VENUE') AS capacity,
    (SELECT count(*)::int FROM ticket_inventory WHERE is_demo=${demo} AND status='AVAILABLE') AS available,
    (SELECT count(*)::int FROM ticket_inventory WHERE is_demo=${demo} AND status='RESERVED') AS reserved,
    (SELECT count(*)::int FROM ticket_inventory WHERE is_demo=${demo} AND status='SOLD') AS sold,
    (SELECT count(*)::int FROM delivery_jobs j WHERE status IN ('FAILED','UNKNOWN') AND (EXISTS(SELECT 1 FROM orders o WHERE o.id=j.order_id AND o.is_demo=${demo}) OR EXISTS(SELECT 1 FROM donations d WHERE d.id=j.donation_id AND d.is_demo=${demo}))) AS delivery_attention`;
  const cards = [
    [
      "/admin/inventory",
      en ? "Shared capacity" : "Kapasitas gabungan",
      totals.capacity,
    ],
    [
      "/admin/inventory",
      en ? "Available PDFs" : "PDF tersedia",
      totals.available,
    ],
    [
      "/admin/inventory",
      en ? "Reserved PDFs" : "PDF direservasi",
      totals.reserved,
    ],
    ["/admin/inventory", en ? "Sold PDFs" : "PDF terjual", totals.sold],
    [
      "/admin/deliveries?status=FAILED",
      en ? "Deliveries to review" : "Pengiriman perlu diperiksa",
      totals.delivery_attention,
    ],
    [
      "/admin/transactions",
      en ? "Awaiting review" : "Menunggu verifikasi",
      totals.reviews,
    ],
    [
      "/admin/transactions?status=CONFIRMED",
      en ? "Confirmed orders" : "Pesanan terverifikasi",
      totals.confirmed,
    ],
    [
      "/admin/donations",
      en ? "Verified donations" : "Donasi terverifikasi",
      adminMoney(totals.donations, locale),
    ],
    [
      "/admin/check-in",
      en ? "Checked in" : "Sudah check-in",
      totals.checked_in,
    ],
  ];
  return (
    <main className="ops-page">
      <h1>{en ? "Operations overview" : "Ringkasan operasional"}</h1>
      <p className="ops-page-description">
        {en
          ? "Payments, entry, and concert operations in one workspace."
          : "Pembayaran, akses masuk, dan operasional konser dalam satu ruang kerja."}
      </p>
      <div className="metric-grid">
        {cards.map(([route, label, amount]) => (
          <div key={label}>
            <Link href={route}>
              <span>{label}</span>
              <strong>{amount}</strong>
            </Link>
          </div>
        ))}
      </div>
      <section className="dashboard-section">
        <h2>{en ? "Staff tools" : "Alat panitia"}</h2>
        <div className="ops-tool-list">
          {visibleAdminSections(staff.role)
            .slice(1)
            .map((entry) => (
              <Link key={entry.path} href={entry.path}>
                {entry[locale]}
                <span aria-hidden="true">›</span>
              </Link>
            ))}
        </div>
      </section>
    </main>
  );
}
