import {
  channel,
  donationDetails,
  financialSummary,
} from "@/app/admin/reports/ledger";
import { NextResponse } from "next/server";
import { requireFinance } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";

const field = (value: unknown) => {
  const raw =
    value instanceof Date
      ? new Intl.DateTimeFormat("sv-SE", {
          timeZone: "Asia/Jakarta",
          dateStyle: "short",
          timeStyle: "medium",
        }).format(value) + " WIB"
      : String(value ?? "");
  const safe = /^\s*[=+@\-\t\r\n]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replaceAll('"', '""')}"`;
};
export async function GET(request: Request) {
  try {
    await requireFinance();
    const demo = demoModeEnabled();
    const params = new URL(request.url).searchParams;
    const kind = params.get("kind");
    let headers: string[];
    let rows: Record<string, unknown>[];
    if (kind === "summary") {
      headers = [
        "channel",
        "actual",
        "pending",
        "refunded",
        "excluded",
        "unmatched",
        "anonymous",
        "donors",
      ];
      rows = await financialSummary(demo);
    } else if (kind === "orders") {
      headers = [
        "id",
        "created_at",
        "buyer",
        "email",
        "whatsapp",
        "status",
        "total",
        "payment_reference",
        "qris_reference",
        "merchant_paid_at",
      ];
      rows =
        await db()`SELECT o.id,o.created_at,coalesce(u.name,o.buyer_name) AS buyer,coalesce(u.email,o.buyer_email) AS email,o.buyer_phone AS whatsapp,o.status,o.total,o.payment_reference,br.bank_reference AS qris_reference,br.merchant_paid_at FROM orders o LEFT JOIN users u ON u.id=o.user_id LEFT JOIN bank_receipts br ON br.source_type='ORDER' AND br.source_id=o.id WHERE o.is_demo=${demo} ORDER BY o.created_at DESC`;
    } else if (kind === "venue" || kind === "livestream") {
      headers = [
        "order_id",
        "created_at",
        "buyer",
        "email",
        "whatsapp",
        "category",
        "quantity",
        "unit_price",
        "line_total",
        "ticket_type",
        "status",
      ];
      const mode = kind === "venue" ? "VENUE" : "LIVESTREAM";
      rows =
        await db()`SELECT o.id AS order_id,o.created_at,coalesce(u.name,o.buyer_name) AS buyer,coalesce(u.email,o.buyer_email) AS email,o.buyer_phone AS whatsapp,i.purchased_name AS category,i.quantity,i.unit_price,(i.quantity*i.unit_price) AS line_total,CASE WHEN i.purchased_mode='VENUE' THEN 'Venue' WHEN i.email_only THEN 'Digital' ELSE 'Livestream + PDF' END AS ticket_type,o.status
        FROM order_items i JOIN orders o ON o.id=i.order_id LEFT JOIN users u ON u.id=o.user_id JOIN ticket_classes c ON c.id=i.class_id
        WHERE o.is_demo=${demo} AND i.purchased_mode=${mode} ORDER BY o.created_at DESC`;
    } else if (kind === "venue-capacity") {
      headers = [
        "category",
        "capacity",
        "available",
        "reserved",
        "sold",
        "voided",
      ];
      rows = await db()`SELECT c.name AS category,c.capacity,
        count(t.id) FILTER (WHERE t.status='AVAILABLE') AS available,
        count(t.id) FILTER (WHERE t.status='RESERVED') AS reserved,
        count(t.id) FILTER (WHERE t.status='SOLD') AS sold,
        count(t.id) FILTER (WHERE t.status='VOIDED') AS voided
        FROM ticket_classes c LEFT JOIN ticket_inventory t ON t.class_id=c.id AND t.is_demo=${demo}
        WHERE c.mode='VENUE' GROUP BY c.id ORDER BY c.price DESC`;
    } else if (kind === "donations" || kind === "contributions") {
      headers = [
        "id",
        "created_at",
        "donor_name",
        "donor_phone",
        "donor_email",
        "anonymous",
        "status",
        "amount",
        "contribution_tier",
        "payment_reference",
        "qris_reference",
        "merchant_paid_at",
        "source",
        "channel",
        "price_mode",
        "program_slug",
        "event_id",
        "event_title",
        "received",
        "reconciled",
        "verified_at",
        "submission_status",
        "submitted_at",
        "reviewed_at",
        "reviewer",
        "publish",
        "moderated",
        "excluded_at",
        "audit_history",
      ];
      rows = await donationDetails(
        demo,
        channel(params.get("source")),
        (params.get("q") ?? "").slice(0, 120).trim(),
        (params.get("history") ?? "").slice(0, 36),
      );
    } else
      return NextResponse.json(
        { error: "Jenis laporan tidak dikenal." },
        { status: 400 },
      );
    const csv =
      "\uFEFF" +
      [
        headers.join(","),
        ...rows.map((row) => headers.map((key) => field(row[key])).join(",")),
      ].join("\r\n");
    return new Response(csv, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="sof-${kind}.csv"`,
        "cache-control": "private, no-store",
      },
    });
  } catch {
    return NextResponse.json({ error: "Akses ditolak." }, { status: 403 });
  }
}
