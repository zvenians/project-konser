import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { StatusRefresh } from "@/components/status-refresh";
import { OrganizerSupport } from "@/components/organizer-support";
import { PaymentSuccess, type BuyerTicket } from "@/components/payment-success";
import { QrisPayment } from "@/components/qris-payment";
import { isUatMode } from "@/lib/uat-policy";
import { reconcileUatDeliveries } from "@/lib/uat-delivery-reconciliation";
import {
  simulateDemoPayment,
  submitPaymentProofWithFeedback,
} from "@/app/actions";
import { paymentProofError } from "@/lib/buyer-access";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { guestOrderTokenHash } from "@/lib/guest";
import {
  guestAccessMatches,
  orderAccessHash,
  orderAccessToken,
} from "@/lib/buyer-order";
import { formatRupiah } from "@/lib/locale-format";
import { getLocale } from "@/lib/i18n";
import { deliveryStatus } from "@/lib/delivery-labels";
import "./order.css";

export const dynamic = "force-dynamic";
export const metadata = {
  referrer: "same-origin",
  robots: { index: false, follow: false },
};

export default async function OrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    access?: string | string[];
    proofError?: string | string[];
  }>;
}) {
  const parsed = z.uuid().safeParse((await params).id);
  if (!parsed.success) notFound();
  const id = parsed.data;
  const accessToken = orderAccessToken((await searchParams).access);
  const accessHash = orderAccessHash(accessToken);
  const [user, locale, cookieHash] = await Promise.all([
    currentUser(),
    getLocale(),
    guestOrderTokenHash(),
  ]);
  const en = locale === "en";
  const proofError = paymentProofError((await searchParams).proofError, en);
  const demo = demoModeEnabled();
  const [order] =
    await db()`SELECT id,status,total,expires_at,expires_at<=now() AS expired,buyer_name,buyer_phone,buyer_email,guest_token_hash,
      (guest_access_expires_at>now() AND guest_access_revoked_at IS NULL) AS guest_access_active
    FROM orders WHERE id=${id} AND is_demo=${demo}
    AND (((guest_token_hash=${accessHash} OR guest_token_hash=${cookieHash})
      AND guest_access_expires_at>now() AND guest_access_revoked_at IS NULL)
      OR user_id=${user?.id ?? null})`;
  if (!order) notFound();
  if (isUatMode()) await reconcileUatDeliveries().catch(() => undefined);

  const trackedToken = guestAccessMatches(order, accessHash)
    ? accessToken
    : undefined;
  const accessQuery = trackedToken
    ? `?access=${encodeURIComponent(trackedToken)}`
    : "";
  const [items, deliveries, tickets, submissions] = await Promise.all([
    db()`SELECT i.purchased_name AS name,i.purchased_mode AS mode,i.reserved_units::numeric/i.quantity AS pdf_units_per_unit,i.email_only,i.quantity,i.unit_price FROM order_items i JOIN ticket_classes c ON c.id=i.class_id WHERE i.order_id=${id} ORDER BY c.mode,c.name`,
    db()`SELECT DISTINCT ON (channel) channel,status FROM delivery_jobs
      WHERE order_id=${id} AND kind IN ('ORDER_FULFILLMENT','STREAM_ACCESS')
      ORDER BY channel,created_at DESC,id DESC`,
    db()`SELECT t.id,i.purchased_name AS name FROM ticket_inventory t JOIN ticket_allocations a ON a.ticket_id=t.id JOIN order_items i ON i.id=a.item_id JOIN ticket_classes c ON c.id=i.class_id
      WHERE i.order_id=${id} AND t.status='SOLD' AND t.is_demo=${demo} AND NOT i.email_only AND (i.reserved_pool IS NULL OR i.reserved_pool=t.class_id) ORDER BY c.name,t.id`,
    db()`SELECT status,rejection_reason,submitted_at,reviewed_at FROM payment_submissions WHERE source_type='ORDER' AND source_id=${id} ORDER BY submitted_at DESC,id DESC LIMIT 1`,
  ]);

  const submission = submissions[0];
  const confirmed = order.status === "CONFIRMED";
  const reviewing = order.status === "PAYMENT_REVIEW";
  const rejected = order.status === "PAYMENT_REJECTED";
  const closed =
    !confirmed &&
    !reviewing &&
    (order.expired || !["PENDING", "PAYMENT_REJECTED"].includes(order.status));
  const livestream = items.some((item) => item.mode === "LIVESTREAM");
  const watchDelivery =
    confirmed &&
    (deliveries.length === 0 ||
      tickets.length <
        items
          .filter((item) => !item.email_only && item.pdf_units_per_unit)
          .reduce(
            (sum, item) =>
              sum + Number(item.quantity) * Number(item.pdf_units_per_unit),
            0,
          ) ||
      deliveries.some((entry) =>
        ["PENDING", "PROCESSING", "SENT"].includes(entry.status),
      ));
  const reference = id.slice(0, 8).toUpperCase();
  const buyerTickets: BuyerTicket[] = tickets.map((ticket) => ({
    id: String(ticket.id),
    name: String(ticket.name),
    url: `/api/tickets/${ticket.id}${accessQuery}`,
  }));
  const archiveUrl =
    tickets.length > 1 && tickets.length <= 100
      ? `/api/tickets/order/${id}${accessQuery}`
      : undefined;
  const wib = (value: string | Date) =>
    new Intl.DateTimeFormat(en ? "en-US" : "id-ID", {
      timeZone: "Asia/Jakarta",
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(value)) + " WIB";
  const title = confirmed
    ? en
      ? "Payment verified"
      : "Pembayaran terverifikasi"
    : order.status === "REFUNDED"
      ? en
        ? "Payment refunded"
        : "Pembayaran dikembalikan"
      : closed
        ? en
          ? "Reservation closed"
          : "Reservasi ditutup"
        : reviewing
          ? en
            ? "Payment under review"
            : "Pembayaran sedang diverifikasi"
          : rejected
            ? en
              ? "Payment proof rejected"
              : "Bukti pembayaran ditolak"
            : en
              ? "Pay with QRIS"
              : "Bayar dengan QRIS";
  const maskedPhone = String(order.buyer_phone ?? "").replace(
    /(^\+\d{3})\d+(\d{3})$/,
    "$1••••$2",
  );
  const maskedEmail = String(order.buyer_email ?? "").replace(
    /(^.).*(@.*$)/,
    "$1•••$2",
  );

  return (
    <main className="order-confirmation event-container">
      {(reviewing || confirmed) && (
        <StatusRefresh
          locale={locale}
          key={`${id}:${order.status}:${watchDelivery}`}
          settled={confirmed && !watchDelivery}
        />
      )}
      <Link className="back-link" href="/">
        {en ? "Home" : "Beranda"}
      </Link>
      <p className="eyebrow">
        {en ? "ORDER" : "PESANAN"} {reference}
      </p>
      <h1>{title}</h1>
      <div className="order-status-tools">
        {reviewing && (
          <>
            <p className="payment-status waiting" role="status">
              {en
                ? "The committee is matching your proof against the QRIS record. Your tickets remain reserved."
                : "Panitia sedang mencocokkan bukti dengan riwayat QRIS. Tiket tetap direservasi."}
            </p>
          </>
        )}
        {!confirmed && !closed && !reviewing && (
          <p>
            {en ? "Payment deadline" : "Batas pembayaran"}:{" "}
            {wib(order.expires_at)}
          </p>
        )}
        {submission?.submitted_at && !confirmed && (
          <p>
            {en ? "Proof received" : "Bukti diterima"}:{" "}
            {wib(submission.submitted_at)}
          </p>
        )}
        {confirmed && submission?.reviewed_at && (
          <p>
            {en ? "Verified on" : "Diverifikasi pada"}:{" "}
            {wib(submission.reviewed_at)}
          </p>
        )}
      </div>
      <section
        className="order-sheet"
        aria-label={en ? "Order summary" : "Ringkasan pesanan"}
      >
        <div>
          <span>{en ? "Buyer" : "Pembeli"}</span>
          <strong>{order.buyer_name}</strong>
          <small>
            {[maskedPhone, maskedEmail].filter(Boolean).join(" · ")}
          </small>
        </div>
        {items.map((item) => (
          <div key={`${item.mode}-${item.name}`}>
            <span>
              {item.mode === "LIVESTREAM"
                ? "Livestream"
                : en
                  ? "Venue"
                  : "Hadir langsung"}
            </span>
            <strong>
              {item.quantity} × {item.name}
            </strong>
            <small>
              {formatRupiah(Number(item.unit_price) * Number(item.quantity))}
            </small>
          </div>
        ))}
        <div className="order-total">
          <span>Total</span>
          <strong>{formatRupiah(Number(order.total))}</strong>
        </div>
      </section>
      {confirmed ? (
        <>
          <PaymentSuccess
            orderId={id}
            locale={locale}
            buyer={String(order.buyer_name ?? "")}
            reference={reference}
            total={formatRupiah(Number(order.total))}
            tickets={buyerTickets}
            deliveries={deliveries.map((item) => ({
              channel: String(item.channel),
              status: String(item.status),
            }))}
            livestream={livestream}
            archiveUrl={archiveUrl}
          />
          <div className="order-actions">
            {buyerTickets.map((ticket, index) => (
              <a key={ticket.id} href={ticket.url}>
                {en ? "Download" : "Unduh"} {ticket.name} ·{" "}
                {en ? "Ticket" : "Tiket"} {index + 1}
              </a>
            ))}
            {archiveUrl && (
              <a href={archiveUrl}>
                {en ? "Download all (ZIP)" : "Unduh semua (ZIP)"}
              </a>
            )}
            {buyerTickets.length > 0 && (
              <Link href="/claim-ticket">
                {en ? "Claim tickets" : "Klaim tiket"}
              </Link>
            )}
            {livestream && (
              <Link href="/livestream">
                {en ? "Open livestream" : "Buka livestream"}
              </Link>
            )}
          </div>
          {deliveries.length > 0 && (
            <section>
              <h2>{en ? "Delivery status" : "Status pengiriman"}</h2>
              <ul className="order-delivery-list">
                {deliveries.map((item) => (
                  <li key={item.channel}>
                    {item.channel === "EMAIL" ? "Email" : "WhatsApp"}:{" "}
                    {deliveryStatus(item.status, locale)}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      ) : closed ? (
        <Link href="/#tickets">{en ? "View tickets" : "Lihat tiket"}</Link>
      ) : reviewing ? null : demo ? (
        <div className="demo-payment-actions">
          <form action={simulateDemoPayment}>
            <input type="hidden" name="orderId" value={id} />
            <button name="outcome" value="SUCCESS">
              {en
                ? "Simulate successful payment"
                : "Simulasikan pembayaran berhasil"}
            </button>
          </form>
        </div>
      ) : (
        <>
          <QrisPayment
            amount={Number(order.total)}
            locale={locale}
            testMode={isUatMode()}
          />
          <section className="proof-upload-panel">
            {rejected && submission?.rejection_reason && (
              <p className="payment-status rejected" role="alert">
                {submission.rejection_reason}
              </p>
            )}
            <h2>
              {rejected
                ? en
                  ? "Upload new proof"
                  : "Unggah ulang bukti"
                : en
                  ? "Submit payment proof"
                  : "Ajukan bukti pembayaran"}
            </h2>
            <p>
              {en
                ? "JPG, PNG, or WebP · Up to 4 MB"
                : "JPG, PNG, atau WebP · Maksimal 4 MB"}
            </p>
            {proofError && (
              <p className="payment-status rejected" role="alert">
                {proofError}
              </p>
            )}
            <form action={submitPaymentProofWithFeedback}>
              <input type="hidden" name="orderId" value={id} />
              {trackedToken && (
                <input type="hidden" name="accessToken" value={trackedToken} />
              )}
              <label>
                {en ? "Payment proof" : "Bukti pembayaran"}
                <input
                  type="file"
                  name="proof"
                  accept="image/jpeg,image/png,image/webp"
                  required
                />
              </label>
              <button type="submit">
                {en ? "Submit for verification" : "Ajukan verifikasi"}
              </button>
            </form>
          </section>
        </>
      )}
      <OrganizerSupport locale={locale} />
      <p>
        {en
          ? "Save this private order link to check your status later. Do not share it."
          : "Simpan tautan pribadi ini untuk cek status pesanan. Jangan bagikan tautannya."}
      </p>
    </main>
  );
}
