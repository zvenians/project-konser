"use server";
import { z } from "zod";
import { redirect } from "next/navigation";
import { referenceKey, validReference } from "@/lib/qris-review";
import { reservePdfPool } from "@/lib/shared-inventory";
import { requireFinance, requireAdmin } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";

export async function recordPaymentException(form: FormData) {
  const actor = await requireFinance();
  const input = z
    .object({
      sourceType: z.enum(["ORDER", "DONATION"]),
      sourceId: z.uuid(),
      kind: z.enum(["UNDERPAID", "OVERPAID", "LATE", "REFUND", "REVIEW_STALE"]),
      reason: z.string().trim().min(12).max(1000),
      receivedAmount: z.coerce.number().int().min(0).max(1000000000),
    })
    .parse(Object.fromEntries(form));
  await db().begin(async (tx) => {
    const [source] =
      input.sourceType === "ORDER"
        ? await tx`SELECT total AS amount FROM orders WHERE id=${input.sourceId} AND is_demo=${demoModeEnabled()} FOR UPDATE`
        : await tx`SELECT amount FROM donations WHERE id=${input.sourceId} AND is_demo=${demoModeEnabled()} FOR UPDATE`;
    if (!source) throw new Error("Transaksi tidak ditemukan.");
    const [record] =
      await tx`INSERT INTO payment_exceptions(source_type,source_id,kind,expected_amount,received_amount,reason,created_by)
      VALUES (${input.sourceType},${input.sourceId},${input.kind},${source.amount},${input.receivedAmount},${input.reason},${actor.id}) RETURNING id`;
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${actor.id},'OPEN_PAYMENT_EXCEPTION',${record.id},${tx.json({ sourceId: input.sourceId, kind: input.kind })})`;
  });
  redirect("/admin/reconciliation");
}

export async function resolvePaymentException(form: FormData) {
  const actor = await requireFinance();
  const id = z.uuid().parse(form.get("id"));
  const resolution = z
    .string()
    .trim()
    .min(20)
    .max(1000)
    .parse(form.get("resolution"));
  if (form.get("confirmed") !== "on")
    throw new Error("Konfirmasi rekonsiliasi diperlukan.");
  await db().begin(async (tx) => {
    const [row] =
      await tx`UPDATE payment_exceptions p SET status='RESOLVED',resolution=${resolution},resolved_by=${actor.id},resolved_at=now() WHERE p.id=${id} AND p.status='OPEN' AND (p.reopened_at IS NULL OR (p.source_type='ORDER' AND EXISTS(SELECT 1 FROM orders WHERE id=p.source_id AND status IN ('CONFIRMED','REFUNDED','CANCELLED'))) OR (p.source_type='DONATION' AND EXISTS(SELECT 1 FROM donations WHERE id=p.source_id AND status='VERIFIED')))
      AND ((p.source_type='ORDER' AND EXISTS(SELECT 1 FROM orders o WHERE o.id=p.source_id AND o.is_demo=${demoModeEnabled()})) OR (p.source_type='DONATION' AND EXISTS(SELECT 1 FROM donations d WHERE d.id=p.source_id AND d.is_demo=${demoModeEnabled()}))) RETURNING id`;
    if (!row) throw new Error("Kasus sudah berubah.");
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${actor.id},'RESOLVE_PAYMENT_EXCEPTION',${id},${tx.json({ resolution, noMoneyTransferred: true })})`;
  });
  redirect("/admin/reconciliation");
}

export async function checkReference(raw: string) {
  await requireFinance();
  if (typeof raw !== "string" || !validReference(raw)) return false;
  const [row] =
    await db()`SELECT 1 FROM qris_reference_claims WHERE reference_key=${referenceKey(raw)}`;
  return !!row;
}

export async function correctReceipt(form: FormData) {
  const admin = await requireAdmin();
  const input = z
    .object({
      id: z.uuid(),
      previous: z.string().min(1),
      reference: z.string().trim().refine(validReference),
      reason: z.string().trim().min(12).max(500),
      evidence: z.string().trim().min(12).max(500),
      confirmed: z.literal("on"),
    })
    .safeParse(Object.fromEntries(form));
  if (!input.success) redirect("/admin/reconciliation?result=invalid");
  const { id, previous, reference, reason, evidence } = input.data;
  const result = await db()
    .begin(async (tx) => {
      const [receipt] =
        await tx`SELECT * FROM bank_receipts WHERE source_id=${id} AND bank_reference=${previous} FOR UPDATE`;
      if (!receipt) return "stale";
      const changed =
        receipt.source_type === "ORDER"
          ? await tx`UPDATE orders SET payment_reference=${reference} WHERE id=${id} AND payment_reference=${previous} AND is_demo=${admin.is_demo} AND status='CONFIRMED' RETURNING id`
          : await tx`UPDATE donations SET bank_reference=${reference} WHERE id=${id} AND bank_reference=${previous} AND is_demo=${admin.is_demo} AND status='VERIFIED' RETURNING id`;
      if (!changed.length) return "stale";
      await tx`UPDATE bank_receipts SET bank_reference=${reference} WHERE source_id=${id}`;
      const proof =
        await tx`UPDATE payment_submissions SET qris_reference=${reference} WHERE source_id=${id} AND source_type=${receipt.source_type} AND status='VERIFIED' AND qris_reference=${previous} RETURNING id`;
      if (proof.length > 1) throw Error("stale");
      if (!proof.length) {
        const [conflict] =
          await tx`SELECT 1 FROM payment_submissions WHERE source_id=${id} AND source_type=${receipt.source_type} AND status='VERIFIED'`;
        if (
          conflict ||
          !receipt.merchant_paid_at ||
          form.get("legacyConfirmed") !== "on"
        )
          throw Error("stale");
      }
      await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES(${admin.id},'CORRECT_QRIS_REFERENCE',${id},${tx.json({ previous, reference, reason, evidence, legacy: !proof.length })})`;
      return "corrected";
    })
    .catch((e) => (e.code === "23505" ? "duplicate" : "stale"));
  redirect("/admin/reconciliation?result=" + result);
}

// Restore a reservation only. A separate proof and normal Finance approval are still mandatory.
export async function reopenLatePayment(form: FormData) {
  const actor = await requireAdmin();
  const id = z.uuid().parse(form.get("id"));
  const evidence = z
    .string()
    .trim()
    .min(12)
    .max(500)
    .parse(form.get("evidence"));
  if (form.get("confirmed") !== "on")
    redirect("/admin/reconciliation?result=invalid");
  const result = await db()
    .begin(async (tx) => {
      const [p] =
        await tx`SELECT * FROM payment_exceptions WHERE id=${id} AND status='OPEN' AND kind='LATE' AND received_amount=expected_amount FOR UPDATE`;
      if (!p) return "stale";
      if (p.source_type === "ORDER") {
        const [order] =
          await tx`SELECT status FROM orders WHERE id=${p.source_id} AND total=${p.received_amount} AND is_demo=${actor.is_demo} AND status IN ('EXPIRED','PAYMENT_REVIEW') AND expires_at<now() FOR UPDATE`;
        if (!order) return "stale";
        if (order.status === "EXPIRED") {
          const items =
            await tx`SELECT i.*,i.purchased_mode AS mode,c.purchase_limit FROM order_items i JOIN ticket_classes c ON i.class_id=c.id WHERE i.order_id=${p.source_id} ORDER BY c.id FOR UPDATE OF c`;
          if (!items.length) throw Error("stock");
          for (const item of items) {
            if (item.mode === "LIVESTREAM" && item.purchase_limit != null) {
              const [usage] =
                await tx`SELECT coalesce(sum(i.quantity),0) AS n FROM order_items i JOIN orders o ON i.order_id=o.id WHERE i.class_id=${item.class_id} AND o.is_demo=${actor.is_demo} AND o.status IN ('CONFIRMED','PAYMENT_REVIEW','PAYMENT_REJECTED','PENDING')`;
              if (Number(usage.n) + item.quantity > item.purchase_limit)
                throw Error("stock");
            }
            if (item.email_only) continue;
            if (!item.reserved_pool && item.mode !== "VENUE")
              throw Error("unknown");
            const tickets = await reservePdfPool(
              tx,
              {
                pdf_class_id: item.reserved_pool ?? item.class_id,
                pdf_units_per_unit: item.reserved_units
                  ? item.reserved_units / item.quantity
                  : 1,
                venue_admission: true,
              },
              item.quantity,
              actor.is_demo,
            );
            for (const ticket of tickets)
              await tx`INSERT INTO ticket_allocations(ticket_id,item_id) VALUES (${ticket},${item.id})`;
          }
          await tx`INSERT INTO order_status_history(order_id,actor_id,from_status,to_status) VALUES (${p.source_id},${actor.id},'EXPIRED','PENDING')`;
        }
        await tx`UPDATE orders SET status=CASE WHEN status='EXPIRED' THEN 'PENDING' ELSE status END,expires_at=now()+interval '24 hours' WHERE id=${p.source_id}`;
      } else {
        const [d] =
          await tx`UPDATE donations SET status='PENDING',expires_at=now()+interval '24 hours' WHERE id=${p.source_id} AND amount=${p.received_amount} AND is_demo=${actor.is_demo} AND status IN ('PENDING','EXPIRED') AND expires_at<now() RETURNING id`;
        if (!d) return "stale";
      }
      await tx`UPDATE payment_exceptions SET reopened_at=now(),resolution=${"24h: " + evidence} WHERE id=${id}`;
      await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES(${actor.id},'REOPEN_PAYMENT_REVIEW',${p.source_id},${tx.json({ id, evidence })})`;
      return "reopened";
    })
    .catch((e) =>
      ["stock", "STOCK_UNAVAILABLE", "unknown"].includes(e.message)
        ? "stock"
        : "stale",
    );
  redirect("/admin/reconciliation?result=" + result);
}
