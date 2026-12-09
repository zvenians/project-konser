import { randomUUID } from "node:crypto";
import Link from "next/link";
import { CheckoutCart } from "@/components/checkout-cart";
import { OrganizerSupport } from "@/components/organizer-support";
import { db } from "@/lib/db";
import { getLocale } from "@/lib/i18n";
import { demoModeEnabled } from "@/lib/demo-config";
import { expireReservations } from "@/lib/orders";
import { productionReadiness } from "@/lib/production-readiness";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false } };
export default async function CheckoutPage() {
  const demo = demoModeEnabled();
  await expireReservations();
  const ready = demo
    ? { VENUE: true, LIVESTREAM: true }
    : {
        VENUE: (await productionReadiness("VENUE")).ready,
        LIVESTREAM: (await productionReadiness("LIVESTREAM")).ready,
      };
  const locale = await getLocale();
  const classes =
    await db()`SELECT c.id,c.name,c.mode,c.price,c.capacity,c.pdf_class_id,c.pdf_units_per_unit,c.venue_admission,c.purchase_limit,c.sale_enabled,e.streaming_ready,
      count(t.id) FILTER (WHERE t.status='AVAILABLE' AND t.is_demo=${demo})::integer AS venue_available,
      coalesce((SELECT sum(i.quantity)::integer FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.class_id=c.id AND o.is_demo=${demo} AND o.status IN ('PENDING','PAYMENT_REVIEW','PAYMENT_REJECTED','CONFIRMED')),0) AS stream_reserved
      FROM ticket_classes c JOIN events e ON e.id=c.event_id LEFT JOIN ticket_inventory t ON t.class_id=c.pdf_class_id GROUP BY c.id,e.streaming_ready`;
  const options = classes.map((row) => ({
    id: String(row.id),
    name: String(row.name),
    mode: String(row.mode) as "VENUE" | "LIVESTREAM",
    price: Number(row.price),
    available: Math.min(
      Math.floor(
        Number(row.venue_available) / Number(row.pdf_units_per_unit || 1),
      ),
      row.mode === "LIVESTREAM" && row.purchase_limit !== null
        ? Math.max(0, Number(row.purchase_limit) - Number(row.stream_reserved))
        : 2147483647,
    ),
    active:
      ready[row.mode as "VENUE" | "LIVESTREAM"] &&
      Boolean(row.sale_enabled) &&
      (row.mode === "VENUE"
        ? Number(row.venue_available) > 0
        : Boolean(row.streaming_ready) &&
          Boolean(row.pdf_class_id) &&
          Boolean(row.pdf_units_per_unit) &&
          row.venue_admission !== null &&
          Number(row.venue_available) >= Number(row.pdf_units_per_unit) &&
          (row.purchase_limit === null ||
            Number(row.purchase_limit) > Number(row.stream_reserved))),
  }));
  return (
    <>
      <main className="checkout-page event-container">
        <Link className="back-link" href="/#tickets">
          ← {locale === "id" ? "Kembali ke tiket" : "Back to tickets"}
        </Link>
        <h1>Checkout</h1>
        <p>
          {locale === "id"
            ? "Periksa pilihan sebelum membuat reservasi."
            : "Review your selection before reserving."}
        </p>
        <CheckoutCart
          options={options}
          locale={locale}
          idempotencyKey={randomUUID()}
        />
        <OrganizerSupport locale={locale} />
      </main>
    </>
  );
}
