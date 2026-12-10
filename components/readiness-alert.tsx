import Link from "next/link";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { readinessChecks, readinessReviewState, requiredReadiness } from "@/lib/readiness-policy";

export async function ReadinessAlert({ locale, role }: { locale: "id"|"en"; role: string }) {
  if (demoModeEnabled() || !["ADMIN", "FINANCE"].includes(role)) return null;
  const rows = await db()`SELECT key,verified,expires_at FROM production_readiness WHERE (key IN ${db()(requiredReadiness("VENUE"))} OR (key IN ${db()(requiredReadiness("LIVESTREAM"))} AND EXISTS(SELECT 1 FROM ticket_classes WHERE mode='LIVESTREAM' AND sale_enabled))) ORDER BY expires_at NULLS FIRST`;
  const attention = rows.filter(row => readinessReviewState({ verified: Boolean(row.verified), expires_at: row.expires_at }) !== "verified");
  if (!attention.length) return null;
  const en = locale === "en";
  const date = (value: Date) => new Intl.DateTimeFormat(en ? "en-GB":"id-ID", { timeZone:"Asia/Jakarta",dateStyle:"medium",timeStyle:"short" }).format(new Date(value));
  return <aside className="readiness-alert" aria-label={en ? "Readiness review reminders":"Pengingat verifikasi kesiapan"}>
    <strong>{en ? "Review readiness before sales are interrupted":"Periksa kesiapan sebelum penjualan terhenti"}</strong>
    <ul>{attention.map(row => <li key={row.key}>{readinessChecks[row.key as keyof typeof readinessChecks]?.[en ? 1:0] ?? row.key}: {row.verified && row.expires_at ? `${en ? "expires":"berakhir"} ${date(row.expires_at)} WIB` : en ? "verification required":"perlu diverifikasi"}</li>)}</ul>
    <p>{en ? "Expired checks block new purchases. Renew only after reviewing actual evidence.":"Verifikasi kedaluwarsa memblokir pembelian baru. Perpanjang setelah memeriksa bukti nyata."}</p>
    {role === "ADMIN" ? <Link href="/admin/settings#readiness">{en ? "Review and renew":"Periksa dan perpanjang"}</Link> : <p>{en ? "Ask an Administrator to complete the review.":"Minta Administrator menyelesaikan verifikasi."}</p>}
  </aside>;
}
