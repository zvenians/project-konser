import Link from "next/link";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import {
  readinessChecks,
  readinessReviewState,
  requiredReadiness,
} from "@/lib/readiness-policy";

export async function ReadinessAlert({
  locale,
  role,
}: {
  locale: "id" | "en";
  role: string;
}) {
  if (demoModeEnabled() || !["ADMIN", "FINANCE"].includes(role)) return null;
  const rows =
    await db()`SELECT key,verified,expires_at,expires_at <= NOW() AS expired FROM production_readiness WHERE (key IN ${db()(requiredReadiness("VENUE"))} OR (key IN ${db()([...requiredReadiness("LIVESTREAM"), ...(role === "ADMIN" ? requiredReadiness("LIVESTREAM", "playback") : [])])} AND EXISTS(SELECT 1 FROM ticket_classes WHERE mode='LIVESTREAM' AND sale_enabled))) ORDER BY expires_at NULLS FIRST`;
  const attention = rows.filter(
    (row) =>
      readinessReviewState({
        verified: Boolean(row.verified),
        expires_at: row.expires_at,
      }) !== "verified",
  );
  if (!attention.length) return null;
  const en = locale === "en";
  const date = (value: Date) =>
    new Intl.DateTimeFormat(en ? "en-GB" : "id-ID", {
      timeZone: "Asia/Jakarta",
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(value));
  return (
    <aside
      className="readiness-alert"
      aria-label={
        en ? "Readiness review reminders" : "Pengingat verifikasi kesiapan"
      }
    >
      <strong>
        {en
          ? "Check sales and broadcast readiness"
          : "Cek kesiapan penjualan dan siaran"}
      </strong>
      <ul>
        {attention.map((row) => (
          <li key={row.key}>
            {["livestream_capacity", "livestream_playback_3h"].includes(
              row.key,
            ) && (en ? "Broadcast only · " : "Khusus siaran · ")}
            {readinessChecks[row.key as keyof typeof readinessChecks]?.[
              en ? 1 : 0
            ] ?? row.key}
            :{" "}
            {row.verified && row.expires_at
              ? `${row.expired ? (en ? "expired" : "sudah berakhir") : en ? "expires" : "perlu diperbarui sebelum"} ${date(row.expires_at)} WIB`
              : en
                ? "verification required"
                : "perlu diverifikasi"}
          </li>
        ))}
      </ul>
      <p>
        {en
          ? "Expired checks pause new purchases for the affected service. Existing tickets remain valid. You can still review orders."
          : "Jika terlambat diperbarui, pembelian baru untuk layanan tersebut akan berhenti. Tiket yang sudah dibeli tetap berlaku. Pesanan yang masuk tetap bisa diperiksa."}
      </p>
      {role === "ADMIN" ? (
        <Link href="/admin/settings#readiness">
          {en
            ? "Review actual evidence and renew"
            : "Cek bukti nyata dan perpanjang"}
        </Link>
      ) : (
        <p>
          {en
            ? "Ask an Administrator to complete the review."
            : "Minta Administrator menyelesaikan verifikasi."}
        </p>
      )}
    </aside>
  );
}
