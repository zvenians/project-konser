import Link from "next/link";
import { staffPage } from "@/lib/admin-access";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { getLocale } from "@/lib/i18n";
import { dateWib, pageNumber } from "@/lib/admin-view";
import { deliveryStatus } from "@/lib/delivery-labels";
import { resend } from "./actions";
import { BREVO_DAILY_LIMIT, BREVO_OTP_RESERVE, brevoSendQuota } from "@/lib/brevo-quota";

const kinds: Record<string, [string, string]> = {
  ORDER_FULFILLMENT: ["Pesanan tiket", "Ticket order"],
  TICKET_RESEND: ["Klaim tiket", "Ticket claim"],
  TICKET_OTP: ["Kode verifikasi tiket", "Ticket verification code"],
  LIVESTREAM_OTP: ["Kode verifikasi livestream", "Livestream verification code"],
  DONATION_FULFILLMENT: ["Donasi", "Donation"],
  LIVESTREAM_DELIVERY: ["Livestream", "Livestream"],
};

export default async function Deliveries({ searchParams }: { searchParams: Promise<{ q?: string; channel?: string; page?: string; result?: string }> }) {
  await staffPage("finance");
  const [locale, params] = await Promise.all([getLocale(), searchParams]);
  const en = locale === "en";
  const demo = demoModeEnabled();
  const quotaUsed = !demo && (process.env.EMAIL_PROVIDER?.trim().toLowerCase() || "brevo") === "brevo" ? await brevoSendQuota() : null;
  const q = (params.q ?? "").slice(0, 100).trim();
  const channel = params.channel === "WHATSAPP" || params.channel === "EMAIL" ? params.channel : "";
  const page = pageNumber(params.page);
  const rows = await db()`SELECT j.id, j.order_id, j.donation_id, j.channel, j.kind, j.status, j.attempts, j.updated_at, j.dispatch_key,
      coalesce(u.name,o.buyer_name,d.donor_name) AS name
    FROM delivery_jobs j LEFT JOIN orders o ON o.id=j.order_id LEFT JOIN users u ON u.id=o.user_id
    LEFT JOIN donations d ON d.id=j.donation_id
    WHERE coalesce(o.is_demo,d.is_demo)=${demo} AND (${!channel} OR j.channel=${channel})
      AND (${!q} OR coalesce(u.name,o.buyer_name,d.donor_name,'') ILIKE ${"%" + q + "%"} OR coalesce(o.id,d.id)::text ILIKE ${q + "%"})
    ORDER BY j.updated_at DESC,j.id DESC LIMIT 26 OFFSET ${(page - 1) * 25}`;
  const pageLink = (value: number) => "/admin/deliveries?" + new URLSearchParams({ q, channel, page: String(value) });
  return <main className="ops-page">
    <h1>{en ? "Deliveries" : "Pengiriman"}</h1>
    {quotaUsed !== null && <p className="ops-status-note">
      {en ? "Brevo attempts in the last 24 hours" : "Percobaan Brevo dalam 24 jam terakhir"} <strong>{quotaUsed}/{BREVO_DAILY_LIMIT}</strong>.
      {" "}{en ? `${BREVO_OTP_RESERVE} slots reserved for OTP.` : `${BREVO_OTP_RESERVE} slot dicadangkan untuk OTP.`}
      {quotaUsed >= 240 && <strong> {quotaUsed >= BREVO_DAILY_LIMIT - BREVO_OTP_RESERVE
        ? (en ? "Regular email waits for capacity." : "Email reguler menunggu kuota.")
        : (en ? "Email quota is nearly full." : "Kuota email hampir habis.")}</strong>}
    </p>}
    {params.result === "queued" && <p role="status">{en ? "Queued for resend." : "Pengiriman ulang masuk antrean."}</p>}
    {params.result === "unavailable" && <p role="status">{en ? "This job cannot be resent in its current state." : "Pesan ini belum bisa dikirim ulang."}</p>}
    <form className="order-filter" method="get">
      <label>{en ? "Name or reference" : "Nama atau referensi"}<input name="q" defaultValue={q} maxLength={100} /></label>
      <label>{en ? "Channel" : "Kanal"}<select name="channel" defaultValue={channel}><option value="">{en ? "All" : "Semua"}</option><option value="WHATSAPP">WhatsApp</option><option value="EMAIL">Email</option></select></label>
      <button>{en ? "Search" : "Cari"}</button>
    </form>
    {!rows.length ? <p className="empty">{en ? "No deliveries found." : "Tidak ada pengiriman yang cocok."}</p> : <div className="table-scroll"><table>
      <thead><tr><th scope="col">{en ? "Transaction" : "Transaksi"}</th><th scope="col">{en ? "Message" : "Pesan"}</th><th scope="col">Status</th><th scope="col">{en ? "Updated" : "Diperbarui"}</th><th scope="col">{en ? "Actions" : "Tindakan"}</th></tr></thead>
      <tbody>{rows.slice(0, 25).map((row) => <tr key={row.id}>
        <th scope="row"><Link href={"/admin/transactions/" + (row.order_id ?? row.donation_id)}>{row.name ?? "—"} <small>#{String(row.order_id ?? row.donation_id).slice(0, 8).toUpperCase()}</small></Link></th>
        <td>{row.channel === "WHATSAPP" ? "WhatsApp" : "Email"}<br />{kinds[row.kind]?.[en ? 1 : 0] ?? row.kind}</td>
        <td>{deliveryStatus(row.status, locale)}{row.status === "UNKNOWN" && <small className="ops-status-note">{en ? "Check the provider before retrying." : "Periksa status di penyedia sebelum mengirim lagi."}<br /><code>{row.dispatch_key}</code></small>}</td>
        <td>{dateWib(row.updated_at, locale)}<br /><small>{row.attempts} {en ? "attempts" : "percobaan"}</small></td>
        <td>{!demo && !String(row.kind).includes("OTP") && ["FAILED", "SENT", "DELIVERED"].includes(row.status) && <form action={resend}>
          <input type="hidden" name="id" value={row.id} /><input type="hidden" name="q" value={q} /><input type="hidden" name="channel" value={channel} /><input type="hidden" name="page" value={page} />
          <button className="secondary-button" type="submit">{en ? "Resend" : "Kirim ulang"}</button>
        </form>}</td>
      </tr>)}</tbody>
    </table></div>}
    <nav className="pagination" aria-label={en ? "Pages" : "Halaman"}>
      {page > 1 && <Link href={pageLink(page - 1)}>{en ? "Previous" : "Sebelumnya"}</Link>}<span>{en ? "Page" : "Halaman"} {page}</span>
      {rows.length > 25 && <Link href={pageLink(page + 1)}>{en ? "Next" : "Berikutnya"}</Link>}
    </nav>
  </main>;
}
