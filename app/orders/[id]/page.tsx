import { ReviewRefresh } from "@/components/review-refresh";
import Link from "next/link";
import { notFound } from "next/navigation";
import { simulateDemoPayment, submitPaymentProof } from "@/app/actions";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { guestOrderTokenHash, tokenDigest } from "@/lib/guest";
import { formatRupiah } from "@/lib/locale-format";
import { getLocale } from "@/lib/i18n";
import { PaymentSuccess } from "@/components/payment-success";
import { QrisPayment } from "@/components/qris-payment";
import { currentUser } from "@/lib/auth";

export const dynamic = "force-dynamic";
export default async function OrderPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ access?: string }> }) {
  const { id } = await params;
  const accessToken = (await searchParams).access;
  const tokenHash = accessToken && accessToken.length >= 32 ? tokenDigest(accessToken) : await guestOrderTokenHash();
  const user = await currentUser();
  const locale = await getLocale();
  const en = locale === "en";
  const [order] = await db()`SELECT id,status,total,expires_at,expires_at<=now() AS expired,buyer_name,buyer_phone,buyer_email FROM orders WHERE id=${id} AND (guest_token_hash=${tokenHash} OR (${user?.id ?? null}::uuid IS NOT NULL AND user_id=${user?.id ?? null}))`;
  if (!order) notFound();
  const [items, deliveries, tickets, submissions] = await Promise.all([
    db()`SELECT c.name,c.mode,i.quantity,i.unit_price FROM order_items i JOIN ticket_classes c ON c.id=i.class_id WHERE i.order_id=${id} ORDER BY c.mode,c.name`,
    db()`SELECT channel,status FROM delivery_jobs WHERE order_id=${id} ORDER BY channel`,
    db()`SELECT t.id,c.name FROM ticket_inventory t JOIN ticket_allocations a ON a.ticket_id=t.id JOIN order_items i ON i.id=a.item_id JOIN ticket_classes c ON c.id=i.class_id WHERE i.order_id=${id} AND t.status='SOLD' ORDER BY c.name,t.id`,
    db()`SELECT status,rejection_reason,submitted_at FROM payment_submissions WHERE source_type='ORDER' AND source_id=${id} ORDER BY submitted_at DESC LIMIT 1`,
  ]);
  const submission = submissions[0];
  const confirmed = order.status === "CONFIRMED";
  const reviewing = order.status === "PAYMENT_REVIEW";
  const rejected = order.status === "PAYMENT_REJECTED";
  if (!confirmed && !reviewing && (!["PENDING","PAYMENT_REJECTED"].includes(order.status) || order.expired)) return <main className="order-confirmation event-container"><h1>{en ? "Reservation closed" : "Reservasi telah ditutup"}</h1><Link href="/#tickets">{en ? "View tickets" : "Lihat tiket"}</Link></main>;
  const reference = String(order.id).slice(0, 8).toUpperCase();
  return <main className="order-confirmation event-container">
    {reviewing && <ReviewRefresh/>}
    <Link className="back-link" href="/">← {en ? "Home" : "Beranda"}</Link>
    <p className="eyebrow">ORDER {reference}</p>
    <h1>{confirmed ? (en ? "Payment verified" : "Pembayaran terverifikasi") : reviewing ? (en ? "Awaiting committee verification" : "Menunggu Verifikasi Panitia") : rejected ? (en ? "Payment proof rejected" : "Bukti pembayaran ditolak") : (en ? "Pay with QRIS" : "Bayar dengan QRIS")}</h1>
    <p>{confirmed ? (en ? "Tickets and digital access have been issued." : "Tiket dan akses digital telah diterbitkan.") : reviewing ? (en ? "The committee is matching your proof with the merchant transaction history. Keep this page address." : "Panitia sedang mencocokkan bukti dengan riwayat transaksi merchant. Simpan alamat halaman ini.") : `${en ? "Payment deadline" : "Batas pembayaran"}: ${new Date(order.expires_at).toLocaleString(en ? "en-US" : "id-ID", { timeZone: "Asia/Jakarta" })} WIB.`}</p>
    <section className="order-sheet">
      <div><span>{en ? "Buyer" : "Pembeli"}</span><strong>{order.buyer_name}</strong><small>{String(order.buyer_phone).replace(/(\+62\d{3})\d+(\d{3})/, "$1••••$2")}{order.buyer_email ? ` · ${String(order.buyer_email).replace(/(^.).*(@.*$)/, "$1•••$2")}` : ""}</small></div>
      {items.map((item) => <div key={`${item.mode}-${item.name}`}><span>{item.mode}</span><strong>{item.quantity} × {item.name}</strong><small>{formatRupiah(Number(item.unit_price) * Number(item.quantity))}</small></div>)}
      <div className="order-total"><span>Total</span><strong>{formatRupiah(Number(order.total))}</strong></div>
    </section>
    {confirmed && <PaymentSuccess buyer={order.buyer_name} reference={reference} total={formatRupiah(Number(order.total))} tickets={tickets.map((ticket) => ({ id: String(ticket.id), name: String(ticket.name), url: `/api/tickets/${ticket.id}${accessToken ? `?access=${encodeURIComponent(accessToken)}` : ""}` }))} deliveries={deliveries.map((item) => ({ channel: String(item.channel), status: String(item.status) }))} livestream={items.some((item) => item.mode === "LIVESTREAM")}/>}
    {confirmed ? <div className="order-actions"><Link href="/claim-ticket">{en ? "Claim tickets" : "Klaim tiket"}</Link>{tickets.map((ticket) => <a key={ticket.id} href={`/api/tickets/${ticket.id}${accessToken ? `?access=${encodeURIComponent(accessToken)}` : ""}`}>{en ? "Download" : "Unduh"} {ticket.name}</a>)}{items.some((item) => item.mode === "LIVESTREAM") && <Link href="/livestream">Livestream</Link>}<p>{deliveries.length ? deliveries.map((item) => `${item.channel}: ${item.status}`).join(" · ") : (en ? "Delivery is queued." : "Pengiriman sedang diantrikan.")}</p></div> : demoModeEnabled() ? <div className="demo-payment-actions"><form action={simulateDemoPayment}><input type="hidden" name="orderId" value={id}/><button name="outcome" value="SUCCESS">Simulasikan pembayaran berhasil</button></form></div> : <>
      {!reviewing && <QrisPayment amount={Number(order.total)} locale={locale}/>}
      {reviewing ? <div className="payment-status waiting" role="status"><strong>{en ? "Awaiting committee verification" : "Menunggu Verifikasi Panitia"}</strong><p>{en ? "Your tickets remain reserved while the proof is reviewed." : "Tiket tetap direservasi selama bukti diperiksa."}</p></div> : <section className="proof-upload-panel">
        {rejected && <div className="payment-status rejected" role="alert"><strong>{en ? "Proof rejected" : "Bukti ditolak"}</strong><p>{submission?.rejection_reason}</p></div>}
        <h2>{rejected ? (en ? "Upload a new proof" : "Unggah ulang bukti") : (en ? "Submit payment proof" : "Ajukan bukti pembayaran")}</h2>
        <p>{en ? "Accepted: JPG, PNG, or WebP, maximum 4 MB. A screenshot alone is not confirmation; the committee will verify the merchant record." : "Format JPG, PNG, atau WebP, maksimal 4 MB. Screenshot bukan satu-satunya dasar verifikasi; panitia akan mencocokkan riwayat merchant."}</p>
        <form action={submitPaymentProof}><input type="hidden" name="orderId" value={id}/>{accessToken && <input type="hidden" name="accessToken" value={accessToken}/>}<label>{en ? "Payment proof" : "Bukti pembayaran"}<input type="file" name="proof" accept="image/jpeg,image/png,image/webp" required/></label><button type="submit">{en ? "Submit for verification" : "Ajukan verifikasi"}</button></form>
      </section>}
    </>}
  </main>;
}
