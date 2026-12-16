import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import Link from "next/link";
import { formatRupiah } from "@/lib/locale-format";
export function wib(value: Date, en: boolean) {
  return (
    new Date(value).toLocaleString(en ? "en-GB" : "id-ID", {
      timeZone: "Asia/Jakarta",
    }) + " WIB"
  );
}

export async function Reservations({ en }: { en: boolean }) {
  const demo = demoModeEnabled();
  const [stats] = await db()`SELECT
 count(*) FILTER(WHERE status IN ('PENDING','PAYMENT_REJECTED') AND expires_at>now()) AS active,
 count(*) FILTER(WHERE status IN ('PENDING','PAYMENT_REJECTED') AND expires_at>now() AND expires_at<=now()+interval '1 hour') AS soon,
 count(*) FILTER(WHERE status='EXPIRED') AS expired,
 coalesce(sum(released_units),0) AS released,
 count(*) FILTER(WHERE status='PAYMENT_REVIEW') AS review,
 (SELECT count(*) FROM payment_help_requests h JOIN orders o ON o.id=h.order_id JOIN payment_exceptions p ON p.id=h.case_id WHERE o.is_demo=${demo} AND p.status='OPEN') AS requests,
 (SELECT count(*) FROM payment_exceptions p JOIN orders o ON o.id=p.source_id WHERE p.source_type='ORDER' AND o.is_demo=${demo} AND p.reopened_at IS NOT NULL) AS recovered,
 (SELECT count(*) FROM payment_exceptions p JOIN orders o ON o.id=p.source_id WHERE p.source_type='ORDER' AND o.is_demo=${demo} AND p.status='OPEN' AND (p.refund_review_at IS NOT NULL OR p.kind='REFUND')) AS refunds
 FROM orders WHERE is_demo=${demo}`;
  const labels = en
    ? [
        "Active",
        "Due within 1 hour",
        "Expired",
        "PDF units released since migration",
        "Payment review",
        "Open requests",
        "Restored",
        "Refund review",
      ]
    : [
        "Aktif",
        "Sisa ≤ 1 jam",
        "Kedaluwarsa",
        "Unit PDF dilepas sejak migrasi",
        "Pemeriksaan pembayaran",
        "Permintaan terbuka",
        "Dipulihkan",
        "Peninjauan refund",
      ];
  return (
    <section className="panel">
      <h2>{en ? "Reservations · 24 hours" : "Reservasi · 24 jam"}</h2>
      <dl
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit,minmax(10rem,1fr))",
          gap: "1rem",
        }}
      >
        {[
          "active",
          "soon",
          "expired",
          "released",
          "review",
          "requests",
          "recovered",
          "refunds",
        ].map((key, i) => (
          <div key={key}>
            <dt>{labels[i]}</dt>
            <dd>{stats[key]}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
export async function OrderSnapshot({ id, en }: { id: string; en: boolean }) {
  const demo = demoModeEnabled();
  const items =
    await db()`SELECT i.*,o.buyer_name,o.buyer_phone,o.buyer_email,o.original_deadline,o.expires_at,
 (SELECT count(*) FROM ticket_inventory WHERE class_id=i.reserved_pool AND status='AVAILABLE' AND is_demo=${demo}) AS available,
 (SELECT string_agg(to_status||' · '||to_char(created_at AT TIME ZONE 'Asia/Jakarta','YYYY-MM-DD HH24:MI'),' → ' ORDER BY id) FROM order_status_history WHERE order_id=o.id) AS history,
 (SELECT count(*) FROM payment_submissions WHERE source_id=o.id AND source_type='ORDER' AND status='REJECTED') AS rejected
 FROM order_items i JOIN orders o ON o.id=i.order_id WHERE o.id=${id} AND o.is_demo=${demo}`;
  const order = items[0];
  if (!order) return null;
  return (
    <>
      <Link href={"/admin/transactions/" + id}>
        {order.buyer_name} · {order.buyer_phone} · {order.buyer_email}
      </Link>
      <p>
        {en ? "Original / current deadline" : "Batas awal / saat ini"} ·{" "}
        {wib(order.original_deadline, en)} / {wib(order.expires_at, en)}
      </p>
      {items.map((i) => (
        <p key={i.id}>
          {i.purchased_mode} · {i.quantity} × {i.purchased_name} ·{" "}
          {formatRupiah(Number(i.unit_price))} ·{" "}
          {i.email_only
            ? "Email"
            : (i.reserved_units ?? "?") +
              " PDF · " +
              (en ? "Available" : "Tersedia") +
              " " +
              i.available}{" "}
          · {en ? "Venue admission" : "Akses lokasi"}{" "}
          {i.admits_venue == null
            ? "?"
            : i.admits_venue
              ? en
                ? "Yes"
                : "Ya"
              : en
                ? "No"
                : "Tidak"}
        </p>
      ))}
      <p>
        {en ? "Rejections" : "Penolakan"} · {order.rejected} · {order.history}{" "}
        WIB
      </p>
    </>
  );
}
