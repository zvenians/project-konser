import { ReservationCountdown } from "@/components/reservation-countdown";
import { Reorder, PaymentHelp } from "@/components/payment-help";
import { expireReservations } from "@/lib/orders";
import { productionReadiness } from "@/lib/production-readiness";
import {
  ticketAvailability,
  type TicketCatalogRow,
} from "@/lib/ticket-availability";
import Link from "next/link";
import { notFound, redirect, RedirectType } from "next/navigation";
import { z } from "zod";
import { StatusRefresh } from "@/components/status-refresh";
import { OrganizerSupport } from "@/components/organizer-support";
import { schedule } from "@/lib/schedule";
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
import { guestOrderTokenHash, setGuestOrderToken } from "@/lib/guest";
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
  const snapshot =
    () => db()`SELECT id,user_id,status,total,reservation_version,expires_at,clock_timestamp() AS server_now,
 (SELECT json_build_object('id',p.id,'status',p.status,'stock_failed_at',p.stock_failed_at,'refund_review_at',p.refund_review_at,'reopened_at',p.reopened_at)
 FROM payment_exceptions p LEFT JOIN payment_help_requests h ON h.case_id=p.id
 WHERE p.source_type='ORDER' AND p.source_id=orders.id AND (p.status='OPEN' AND (p.reopened_at IS NOT NULL OR p.refund_review_at IS NOT NULL OR p.stock_failed_at IS NOT NULL) OR h.reservation_version=orders.reservation_version)
 ORDER BY (p.status='OPEN') DESC,p.created_at DESC LIMIT 1) AS help,
 order_proof_limit_reached(orders.id) AS at_limit,
 EXISTS(SELECT FROM payment_exceptions WHERE source_type='ORDER' AND source_id=orders.id AND reopened_at IS NOT NULL) AS restored,
 expires_at<=now() AS expired,buyer_name,buyer_phone,buyer_email,guest_token_hash,
      (guest_access_expires_at>now() AND guest_access_revoked_at IS NULL) AS guest_access_active
    FROM orders WHERE id=${id} AND is_demo=${demo}
    AND (((guest_token_hash=${accessHash} OR guest_token_hash=${cookieHash})
      AND guest_access_expires_at>now() AND guest_access_revoked_at IS NULL)
      OR user_id=${user?.id ?? null})`;
  let [order] = await snapshot();
  if (
    order &&
    (order.status === "EXPIRED" ||
      (order.expired && ["PENDING", "PAYMENT_REJECTED"].includes(order.status)))
  ) {
    await expireReservations(id);
    [order] = await snapshot();
  }
  if (!order)
    return (
      <main className="order-confirmation event-container">
        <h1>
          {en ? "Order link unavailable" : "Tautan pesanan tidak tersedia"}
        </h1>
        <p>
          {en
            ? "Sign in or contact the committee from your original purchase contact to verify ownership. Do not pay again."
            : "Masuk atau hubungi panitia melalui kontak pembelian untuk verifikasi kepemilikan. Jangan bayar lagi."}
        </p>
        <OrganizerSupport locale={locale} />
      </main>
    );
  const expired = order.status === "EXPIRED";
  if ((await searchParams).access !== undefined) {
    const path = "/orders/" + id;
    if (
      !accessToken ||
      !guestAccessMatches(order, accessHash) ||
      cookieHash === accessHash ||
      user?.id === order.user_id
    )
      redirect(path, RedirectType.replace);
    async function openPrivateOrder() {
      "use server";
      if (!accessToken) notFound();
      const [valid] =
        await db()`SELECT id FROM orders WHERE id=${id} AND is_demo=${demoModeEnabled()} AND guest_token_hash=${orderAccessHash(accessToken)} AND guest_access_revoked_at IS NULL AND guest_access_expires_at>clock_timestamp()`;
      if (valid) await setGuestOrderToken(accessToken);
      redirect(path, RedirectType.replace);
    }
    return (
      <main className="order-confirmation event-container">
        <form action={openPrivateOrder}>
          <button>{en ? "Open private order" : "Buka pesanan pribadi"}</button>
        </form>
      </main>
    );
  }
  const capped = order.status === "PAYMENT_REJECTED" && order.at_limit;
  const help = order.help;
  if (isUatMode()) await reconcileUatDeliveries().catch(() => undefined);

  const [items, deliveries, tickets, submissions] = await Promise.all([
    db()`SELECT i.class_id,i.purchased_event,i.purchased_name AS name,i.purchased_mode AS mode,i.reserved_units::numeric/i.quantity AS pdf_units_per_unit,i.email_only,i.quantity,i.unit_price FROM order_items i JOIN ticket_classes c ON c.id=i.class_id WHERE i.order_id=${id} ORDER BY c.mode,c.name`,
    db()`SELECT DISTINCT ON (channel) channel,status FROM delivery_jobs
      WHERE order_id=${id} AND kind IN ('ORDER_FULFILLMENT','STREAM_ACCESS')
      ORDER BY channel,created_at DESC,id DESC`,
    db()`SELECT t.id,i.purchased_name AS name FROM ticket_inventory t JOIN ticket_allocations a ON a.ticket_id=t.id JOIN order_items i ON i.id=a.item_id JOIN ticket_classes c ON c.id=i.class_id
      WHERE i.order_id=${id} AND t.status='SOLD' AND t.is_demo=${demo} AND NOT i.email_only AND (i.reserved_pool IS NULL OR i.reserved_pool=t.class_id) ORDER BY c.name,t.id`,
    db()`SELECT status,CASE
 WHEN rejection_reason ~* '(buram|tidak terbaca|blurry|unreadable)' THEN 'BLUR'
 WHEN rejection_reason ~* '(nominal|amount)' THEN 'AMOUNT'
 WHEN rejection_reason ~* '(duplikat|duplicate|sudah digunakan)' THEN 'DUPLICATE' END AS reason,submitted_at,reviewed_at FROM payment_submissions WHERE source_type='ORDER' AND source_id=${id} ORDER BY submitted_at DESC,id DESC LIMIT 1`,
  ]);

  const canReorder = expired && !order.restored && help?.status !== "OPEN";
  const version = Number(order.reservation_version);
  async function checkReorder() {
    "use server";
    const [owner, guest] = await Promise.all([
      currentUser(),
      guestOrderTokenHash(),
    ]);
    const [eligible] =
      await db()`SELECT id FROM orders o WHERE id=${id} AND is_demo=${demoModeEnabled()} AND status='EXPIRED' AND reservation_version=${version}
    AND (user_id=${owner?.id ?? null} OR (guest_token_hash=${guest} AND guest_access_expires_at>clock_timestamp() AND guest_access_revoked_at IS NULL))
    AND NOT EXISTS(SELECT FROM payment_exceptions WHERE source_type='ORDER' AND source_id=o.id AND (status='OPEN' OR reopened_at IS NOT NULL))`;
    return !!eligible;
  }
  const cart: Record<string, number> = {};
  const changes: string[] = [];
  let unavailable = false;
  if (canReorder) {
    const catalog = await db()<
      (TicketCatalogRow & { event_id: string; max_per_order: number })[]
    >`
 SELECT c.*,(SELECT count(*) FROM ticket_inventory WHERE class_id=c.pdf_class_id AND is_demo=${demo} AND status='AVAILABLE') AS inventory_available,
 (SELECT coalesce(sum(i.quantity),0) FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.class_id=c.id AND o.is_demo=${demo} AND o.status IN ('PENDING','PAYMENT_REVIEW','PAYMENT_REJECTED','CONFIRMED')) AS stream_reserved
 FROM ticket_classes c WHERE c.id IN (SELECT class_id FROM order_items WHERE order_id=${id})`;
    const ready = new Map<string, boolean>();
    const pools = new Map<string, number>();
    for (const item of items) {
      const row = catalog.find((r) => r.id === item.class_id);
      if (
        !row ||
        row.mode !== item.mode ||
        row.event_id !== item.purchased_event
      ) {
        unavailable = true;
        continue;
      }
      if (!ready.has(row.mode))
        ready.set(
          row.mode,
          demo ||
            (await productionReadiness(row.mode as "VENUE" | "LIVESTREAM"))
              .ready,
        );
      const pool = row.pdf_class_id;
      if (pool)
        row.inventory_available = pools.get(pool) ?? row.inventory_available;
      const stock = ticketAvailability(row, !!ready.get(row.mode));
      const qty = stock.active
        ? Math.min(item.quantity, stock.available, row.max_per_order, 10)
        : 0;
      if (qty !== item.quantity) unavailable = true;
      if (!qty) continue;
      cart[row.id] = qty;
      if (pool && !row.email_only)
        pools.set(
          pool,
          Number(row.inventory_available) -
            qty * Number(row.pdf_units_per_unit),
        );
      changes.push(
        qty +
          " × " +
          row.name +
          " · " +
          (Number(row.price) !== Number(item.unit_price)
            ? formatRupiah(Number(item.unit_price)) + " → "
            : "") +
          formatRupiah(Number(row.price)),
      );
    }
  }
  const submission = submissions[0];
  const confirmed = order.status === "CONFIRMED";
  const reviewing = order.status === "PAYMENT_REVIEW";
  const rejected = order.status === "PAYMENT_REJECTED";
  const closed =
    !confirmed &&
    !reviewing &&
    (order.expired || !["PENDING", "PAYMENT_REJECTED"].includes(order.status));
  const livestream = items.some((item) => item.mode === "LIVESTREAM");
  const preparing =
    tickets.length <
    items
      .filter((item) => !item.email_only && item.pdf_units_per_unit)
      .reduce(
        (sum, item) =>
          sum + Number(item.quantity) * Number(item.pdf_units_per_unit),
        0,
      );
  const watchDelivery =
    confirmed &&
    (preparing ||
      deliveries.length === 0 ||
      deliveries.some((entry) =>
        ["PENDING", "PROCESSING", "SENT"].includes(entry.status),
      ));
  const reference = id.slice(0, 8).toUpperCase();
  const buyerTickets: BuyerTicket[] = tickets.map((ticket) => ({
    id: String(ticket.id),
    name: String(ticket.name),
    url: `/api/tickets/${ticket.id}`,
  }));
  const archiveUrl =
    tickets.length > 1 && tickets.length <= 100
      ? `/api/tickets/order/${id}`
      : undefined;
  const wib = (value: string | Date) =>
    new Intl.DateTimeFormat(en ? "en-US" : "id-ID", {
      timeZone: "Asia/Jakarta",
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(value)) + " WIB";
  const title = expired
    ? en
      ? "Payment time has expired."
      : "Waktu bayar sudah habis."
    : order.restored && order.status === "PENDING"
      ? en
        ? "Reservation restored"
        : "Reservasi dipulihkan"
      : confirmed
        ? en
          ? preparing
            ? "Payment successful. Your tickets are being prepared."
            : "Payment successful. Your tickets are ready."
          : preparing
            ? "Pembayaran berhasil. Tiket sedang disiapkan."
            : "Pembayaran berhasil. Tiketmu sudah siap."
        : order.status === "REFUNDED"
          ? en
            ? "Payment refunded"
            : "Pembayaran dikembalikan"
          : order.status === "CANCELLED"
            ? en
              ? "Order cancelled"
              : "Pesanan dibatalkan"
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
                    ? "We couldn’t verify your payment proof."
                    : "Bukti pembayaran belum bisa kami konfirmasi."
                  : en
                    ? "Your order was created!"
                    : "Pesananmu berhasil dibuat!";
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
      {!closed && !reviewing && !confirmed && !capped && (
        <>
          {!rejected && !order.restored && (
            <p>
              {en
                ? "Pay and upload your receipt within 24 hours of placing your order."
                : "Silakan bayar dalam 24 jam sejak pesanan dibuat dan unggah bukti pembayarannya, ya."}
            </p>
          )}
          <ReservationCountdown
            expiresAt={new Date(order.expires_at).toISOString()}
            serverNow={new Date(order.server_now).getTime()}
            locale={locale}
          />
        </>
      )}
      <div className="order-status-tools">
        {reviewing && (
          <>
            <p className="payment-status waiting" role="status">
              {en
                ? "We received your receipt. The committee is checking it. Do not pay again."
                : "Bukti pembayaranmu sudah kami terima. Panitia sedang mengeceknya. Tidak perlu bayar lagi."}
            </p>
          </>
        )}
        {!confirmed && !closed && !reviewing && !capped && (
          <p>
            {en ? "Payment deadline" : "Batas bayar"}: {wib(order.expires_at)}
          </p>
        )}
        {submission?.submitted_at && reviewing && (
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
          <p>
            <strong>
              {schedule.date[locale]}, {schedule.time}.
            </strong>{" "}
            {en
              ? "The concert has been rescheduled. If your ticket shows the earlier date, keep it and use the same QR code."
              : "Jadwal konser berubah. Jika tiket masih mencantumkan tanggal lama, simpan tiket dan gunakan kode QR yang sama."}
          </p>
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
      ) : expired || capped ? (
        <section>
          {proofError && <p role="alert">{proofError}</p>}
          {canReorder && (
            <>
              {unavailable && (
                <p>
                  {en
                    ? "Some tickets are no longer available. Please adjust your selection."
                    : "Sebagian tiket yang kamu pilih sudah tidak tersedia. Yuk, sesuaikan pilihanmu."}
                </p>
              )}
              {changes.length > 0 && (
                <>
                  <h2>
                    {en
                      ? "Current prices per ticket"
                      : "Harga terbaru per tiket"}
                  </h2>
                  {changes.map((line, i) => (
                    <p key={i}>{line}</p>
                  ))}
                  <Reorder en={en} cart={cart} check={checkReorder} />
                </>
              )}
              {unavailable && (
                <Link href="/#tickets">
                  {en ? "Choose tickets" : "Pilih tiket"}
                </Link>
              )}
            </>
          )}
          {capped && (
            <p>
              {en
                ? "Proof upload limit reached."
                : "Batas unggah bukti sudah tercapai."}
            </p>
          )}
          <p>
            {en
              ? "If you paid, do not pay again."
              : "Jika sudah bayar, jangan bayar lagi."}
          </p>
          {help && (
            <p>
              {en ? "Case" : "Kasus"} {help.id}
            </p>
          )}
          {help?.status === "RESOLVED" ? (
            <p>
              {en
                ? "The committee has completed its review. Contact the committee if you need further assistance."
                : "Panitia sudah menyelesaikan pemeriksaan. Hubungi panitia jika masih memerlukan bantuan."}
            </p>
          ) : help?.refund_review_at ? (
            <p>
              {en ? "Refund under review" : "Pengembalian dana sedang ditinjau"}
            </p>
          ) : help?.stock_failed_at && !help.reopened_at ? (
            <p>
              {en
                ? "Your payment is under review, but your ticket category is unavailable. The committee will help resolve this."
                : "Pembayaranmu sedang diperiksa, tetapi kategori tiket yang sebelumnya kamu pilih sudah tidak tersedia. Panitia akan membantu mencari penyelesaian."}
            </p>
          ) : (
            <PaymentHelp
              en={en}
              id={id}

              received={help?.status === "OPEN"}
            />
          )}
        </section>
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
          {order.restored || rejected ? (
            <p>
              {en
                ? "Do not pay again. Upload the correct receipt."
                : "Jangan bayar lagi. Unggah bukti yang benar."}
            </p>
          ) : (
            <QrisPayment
              amount={Number(order.total)}
              locale={locale}
              testMode={isUatMode()}
            />
          )}
          <section className="proof-upload-panel">
            {rejected && submission?.reason && (
              <p role="alert">
                {submission.reason === "BLUR"
                  ? en
                    ? "The image is unreadable."
                    : "Gambar tidak terbaca."
                  : submission.reason === "AMOUNT"
                    ? en
                      ? "The amount does not match."
                      : "Nominal tidak sesuai."
                    : en
                      ? "This receipt was already used."
                      : "Bukti sudah digunakan."}
              </p>
            )}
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
    </main>
  );
}
