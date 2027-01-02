"use server";
import { z } from "zod";
import { redirect } from "next/navigation";
import { expireReservations } from "@/lib/orders";
import {
  assertPaymentWindow,
  QrisReviewError,
  parseMerchantPayment,
  referenceKey,
  validReference,
} from "@/lib/qris-review";
import { reservePdfPool } from "@/lib/shared-inventory";
import { requireFinance, requireAdmin } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";

function failure(e: unknown) {
  if (e instanceof QrisReviewError) return e.message;
  if (e instanceof Error && e.message === "stale") return "stale";
  if (e && typeof e === "object" && "code" in e) {
    if (e.code === "23505") return "duplicate";
    if (["40001", "40P01", "55P03", "57014"].includes(String(e.code)))
      return "retry";
  }
  return "uncertain";
}
function back(form: FormData, result: string) {
  const q = new URLSearchParams({ result });
  for (const name of ["q", "page", "status"]) {
    const v = form.get(name);
    if (typeof v === "string" && v) q.set(name, v.slice(0, 100));
  }
  return "/admin/reconciliation?" + q;
}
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
  const outcome = z
    .enum(["VERIFIED_REFUND", "NO_MATCH", "RECORDED"])
    .parse(form.get("outcome"));
  let refund: ReturnType<typeof parseMerchantPayment> | null = null;
  if (outcome === "VERIFIED_REFUND") {
    try {
      refund = parseMerchantPayment(form);
    } catch (e) {
      redirect(back(form, failure(e)));
    }
  }
  const result = await db()
    .begin(async (tx) => {
      const [target] =
        await tx`SELECT source_type,source_id FROM payment_exceptions WHERE id=${id}`;
      if (!target) throw Error("stale");
      const [lockedSource] =
        await tx`SELECT id,created_at FROM ${tx(target.source_type === "ORDER" ? "orders" : "donations")} WHERE id=${target.source_id} AND is_demo=${actor.is_demo} FOR UPDATE`;
      if (!lockedSource) throw Error("stale");
      const [p] =
        await tx`SELECT p.*,EXISTS(SELECT FROM payment_help_requests WHERE case_id=p.id) AS requested
 FROM payment_exceptions p WHERE id=${id} AND status='OPEN' FOR UPDATE`;
      if (!p) return "stale";
      const [source] =
        await tx`SELECT status,created_at FROM ${tx(p.source_type === "ORDER" ? "orders" : "donations")} WHERE id=${p.source_id} AND is_demo=${actor.is_demo} FOR UPDATE`;
      if (!source) return "stale";
      if (refund) {
        if (
          p.source_type !== "ORDER" ||
          source.status !== "EXPIRED" ||
          !p.refund_review_at ||
          refund.receivedAmount !== Number(p.received_amount)
        )
          return "invalid";
        const [clock] = await tx`SELECT clock_timestamp() AS checked_at`;
        assertPaymentWindow(
          refund.paidAt,
          new Date(p.refund_review_at),
          null,
          new Date(clock.checked_at),
          form.get("boundaryConfirmed") === "on",
          refund.precision,
        );
        await tx`UPDATE orders SET status='REFUNDED' WHERE id=${p.source_id}`;
        await tx`INSERT INTO order_status_history(order_id,actor_id,from_status,to_status) VALUES(${p.source_id},${actor.id},'EXPIRED','REFUNDED')`;
      } else {
        const terminal = [
          "CONFIRMED",
          "VERIFIED",
          "REFUNDED",
          "CANCELLED",
        ].includes(source.status);
        if (
          p.refund_review_at ||
          (outcome === "NO_MATCH" &&
            (p.reopened_at || p.stock_failed_at || terminal)) ||
          (outcome === "RECORDED" &&
            (p.requested || p.reopened_at || p.stock_failed_at) &&
            !terminal)
        )
          return "stale";
      }
      await tx`UPDATE payment_exceptions SET status='RESOLVED',resolution=${outcome + " · " + resolution},resolved_by=${actor.id},resolved_at=now(),
 refund_reference=${refund ? referenceKey(refund.bankReference) : null},refunded_at=${refund?.paidAt ?? null} WHERE id=${id}`;
      await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${actor.id},'RESOLVE_PAYMENT_EXCEPTION',${id},${tx.json({ resolution, outcome, before: "OPEN", after: "RESOLVED", noMoneyTransferred: !refund, boundaryConfirmed: form.get("boundaryConfirmed") === "on", refundReference: refund?.bankReference ?? null })})`;
      return "resolved";
    })
    .catch(failure);
  if (result !== "resolved") redirect(back(form, result));
  redirect("/admin/reconciliation");
}

export async function checkReference(raw: string) {
  await requireFinance();
  if (typeof raw !== "string" || !validReference(raw)) return false;
  const [row] =
    await db()`SELECT 1 FROM qris_reference_claims WHERE reference_key=${referenceKey(raw)} UNION ALL SELECT 1 FROM payment_exceptions WHERE status='OPEN' AND recovery_reference=${referenceKey(raw)}`;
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
    .catch(failure);
  redirect(back(form, result));
}

// Restore a reservation only. A separate proof and normal Finance approval are still mandatory.
export async function reopenLatePayment(form: FormData) {
  const actor = await requireAdmin();
  const parsed = z
    .object({
      id: z.uuid(),
      evidence: z.string().trim().min(12).max(500),
      confirmed: z.literal("on"),
    })
    .safeParse(Object.fromEntries(form));
  if (!parsed.success) redirect(back(form, "invalid"));
  const { id, evidence } = parsed.data;
  let payment: ReturnType<typeof parseMerchantPayment>;
  try {
    payment = parseMerchantPayment(form);
  } catch (e) {
    redirect(back(form, failure(e)));
  }
  const key = referenceKey(payment.bankReference);
  await expireReservations();
  const result = await db()
    .begin(async (tx) => {
      const [target] =
        await tx`SELECT source_type,source_id FROM payment_exceptions WHERE id=${id}`;
      if (!target) throw Error("stale");
      const [lockedSource] =
        await tx`SELECT id,created_at FROM ${tx(target.source_type === "ORDER" ? "orders" : "donations")} WHERE id=${target.source_id} AND is_demo=${actor.is_demo} FOR UPDATE`;
      if (!lockedSource) throw Error("stale");
      const [p] =
        await tx`SELECT * FROM payment_exceptions WHERE id=${id} AND status='OPEN' AND (kind='LATE' OR (kind IN ('UNDERPAID','OVERPAID') AND EXISTS(SELECT FROM payment_help_requests WHERE case_id=${id}))) AND reopened_at IS NULL AND refund_review_at IS NULL FOR UPDATE`;
      if (!p || p.source_id !== lockedSource.id) return "stale";
      if (Number(p.expected_amount) !== payment.receivedAmount)
        return "INVALID_AMOUNT";
      await tx`SELECT pg_advisory_xact_lock(hashtext(${"recovery:" + key}))`;
      const [claimed] =
        await tx`SELECT 1 FROM qris_reference_claims WHERE reference_key=${key} UNION ALL SELECT 1 FROM payment_exceptions WHERE status='OPEN' AND recovery_reference=${key}`;
      if (claimed) return "duplicate";
      const [request] =
        await tx`SELECT reference,merchant_paid_at,reservation_version,reported_amount FROM payment_help_requests WHERE case_id=${id}`;
      if (!request) {
        if (Number(p.received_amount) !== payment.receivedAmount)
          return "INVALID_AMOUNT";
        if (p.source_type === "ORDER") {
          // A manual case must never bypass review of the buyer's current report.
          const [active] = await tx`SELECT 1 FROM payment_help_requests h
            JOIN orders o ON o.id=h.order_id AND o.reservation_version=h.reservation_version
            JOIN payment_exceptions c ON c.id=h.case_id
            WHERE o.id=${p.source_id} AND c.status='OPEN'`;
          if (active) return "report";
        }
      }
      const mismatch =
        request &&
        (Number(request.reported_amount ?? p.received_amount) !==
          payment.receivedAmount ||
          referenceKey(request.reference) !== key ||
          // Buyer receipts only capture minutes. Keep Finance's exact seconds.
          Math.floor(+new Date(request.merchant_paid_at) / 60000) !==
            Math.floor(+payment.paidAt / 60000));
      const explanation = String(form.get("differenceReason") ?? "").trim();
      if (
        mismatch &&
        (form.get("identityMatched") !== "on" ||
          explanation.length < 12 ||
          explanation.length > 500)
      )
        return "mismatch";
      const [clock] = await tx`SELECT clock_timestamp() AS checked_at`;
      assertPaymentWindow(
        payment.paidAt,
        new Date(lockedSource.created_at),
        null,
        new Date(clock.checked_at),
        form.get("boundaryConfirmed") === "on",
        payment.precision,
      );
      let deadline: Date;

      if (p.source_type === "ORDER") {
        const [order] =
          await tx`SELECT status,reservation_version FROM orders o WHERE id=${p.source_id} AND total=${payment.receivedAmount} AND is_demo=${actor.is_demo}
          AND created_at<${payment.paidAt}::timestamptz+interval '1 minute'
          AND ((status='EXPIRED' AND expires_at<=clock_timestamp()) OR
          (status='PAYMENT_REJECTED' AND order_proof_limit_reached(o.id))) FOR UPDATE`;
        if (
          !order ||
          (request && request.reservation_version !== order.reservation_version)
        )
          return "stale";
        const [prior] =
          await tx`SELECT id FROM payment_exceptions WHERE source_type='ORDER' AND source_id=${p.source_id} AND (reopened_at IS NOT NULL OR refund_review_at IS NOT NULL)`;
        if (prior) return "stale";
        if (order.status === "EXPIRED") {
          const reserved = await tx
            .savepoint(async (tx) => {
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
                if (
                  !item.reserved_pool ||
                  !item.reserved_units ||
                  item.admits_venue == null
                )
                  throw Error("unknown");
                const tickets = await reservePdfPool(
                  tx,
                  {
                    pdf_class_id: item.reserved_pool,
                    pdf_units_per_unit: item.reserved_units / item.quantity,
                    venue_admission: item.admits_venue,
                  },
                  item.quantity,
                  actor.is_demo,
                );
                for (const ticket of tickets)
                  await tx`INSERT INTO ticket_allocations(ticket_id,item_id) VALUES (${ticket},${item.id})`;
              }
              return true;
            })
            .catch((error) => {
              if (
                ![
                  "stock",
                  "unknown",
                  "STOCK_UNAVAILABLE",
                  "PDF_MAPPING_UNCONFIRMED",
                ].includes(error.message)
              )
                throw error;
              return false;
            });
          if (!reserved) {
            await tx`UPDATE payment_exceptions SET stock_failed_at=now() WHERE id=${id}`;
            await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES(${actor.id},'RECOVERY_STOCK_UNAVAILABLE',${p.source_id},${tx.json({ id, evidence, key, paidAt: payment.paidAt.toISOString(), amount: payment.receivedAmount, boundaryConfirmed: form.get("boundaryConfirmed") === "on", before: { kind: p.kind, amount: p.received_amount, report: request ?? null }, differenceReason: mismatch ? explanation : null })})`;
            return "stock";
          }
        }
        if (order.status !== "PAYMENT_REVIEW")
          await tx`INSERT INTO order_status_history(order_id,actor_id,from_status,to_status) VALUES (${p.source_id},${actor.id},${order.status},'PENDING')`;
        const [changed] =
          await tx`UPDATE orders SET status=CASE WHEN status='PAYMENT_REVIEW' THEN status ELSE 'PENDING' END,expires_at=clock_timestamp()+interval '24 hours' WHERE id=${p.source_id} RETURNING expires_at`;
        deadline = changed.expires_at;
      } else {
        const [d] =
          await tx`UPDATE donations SET status='PENDING',expires_at=clock_timestamp()+interval '24 hours' WHERE id=${p.source_id} AND amount=${payment.receivedAmount} AND is_demo=${actor.is_demo} AND (status IN ('PENDING','EXPIRED','REJECTED') AND expires_at<=clock_timestamp() OR status='REJECTED' AND (SELECT count(*) FROM payment_submissions WHERE source_type='DONATION' AND source_id=${p.source_id} AND status='REJECTED')>=3) AND excluded_at IS NULL AND NOT EXISTS(SELECT FROM payment_submissions WHERE source_type='DONATION' AND source_id=${p.source_id} AND status='SUBMITTED') AND created_at<${payment.paidAt}::timestamptz+interval '1 minute' RETURNING expires_at`;
        if (!d) return "stale";
        const [prior] =
          await tx`SELECT id FROM payment_exceptions WHERE source_type='DONATION' AND source_id=${p.source_id} AND (reopened_at IS NOT NULL OR refund_review_at IS NOT NULL)`;
        if (prior) throw Error("stale");
        deadline = d.expires_at;
      }
      await tx`UPDATE payment_exceptions SET kind='LATE',stock_failed_at=NULL,received_amount=${payment.receivedAmount},reopened_at=clock_timestamp(),reopened_by=${actor.id},recovery_reference=${key},merchant_paid_at=${payment.paidAt},recovery_deadline=${deadline},resolution=${"24h: " + evidence} WHERE id=${id}`;
      await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES(${actor.id},'REOPEN_PAYMENT_REVIEW',${p.source_id},${tx.json({ id, evidence, key, paidAt: payment.paidAt.toISOString(), amount: payment.receivedAmount, boundaryConfirmed: form.get("boundaryConfirmed") === "on", before: { kind: p.kind, amount: p.received_amount, report: request ?? null }, differenceReason: mismatch ? explanation : null })})`;
      return "reopened";
    })
    .catch(failure);
  redirect(back(form, result));
}

export async function reviewRefund(form: FormData) {
  const actor = await requireFinance();
  const id = z.uuid().parse(form.get("id"));
  const reason = z.string().trim().min(12).max(500).parse(form.get("reason"));
  await db().begin(async (tx) => {
    const [target] =
      await tx`SELECT source_type,source_id FROM payment_exceptions WHERE id=${id}`;
    if (!target) throw Error("stale");
    const [lockedSource] =
      await tx`SELECT id,created_at FROM ${tx(target.source_type === "ORDER" ? "orders" : "donations")} WHERE id=${target.source_id} AND is_demo=${actor.is_demo} FOR UPDATE`;
    if (!lockedSource) throw Error("stale");
    const [locked] =
      await tx`SELECT p.id FROM payment_exceptions p JOIN orders o ON o.id=p.source_id WHERE p.id=${id} AND p.source_type='ORDER' AND o.is_demo=${actor.is_demo} AND o.status='EXPIRED' FOR UPDATE OF p,o`;
    if (!locked) throw Error("stale");
    const [prior] =
      await tx`SELECT id FROM payment_exceptions WHERE source_type='ORDER' AND source_id=(SELECT source_id FROM payment_exceptions WHERE id=${id}) AND refund_review_at IS NOT NULL`;
    if (prior) throw Error("stale");
    const [row] =
      await tx`UPDATE payment_exceptions p SET refund_review_at=now() FROM orders o
 WHERE p.id=${id} AND p.status='OPEN' AND p.source_type='ORDER' AND p.source_id=o.id AND o.is_demo=${actor.is_demo}
 AND p.refund_review_at IS NULL AND o.status='EXPIRED' RETURNING p.source_id`;
    if (!row) throw Error("stale");
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES(${actor.id},'RECOVERY_REFUND_REVIEW',${row.source_id},${tx.json({ id, reason })})`;
  });
  redirect("/admin/reconciliation");
}

export async function recordAlternative(form: FormData) {
  const actor = await requireFinance();
  const id = z.uuid().parse(form.get("id"));
  const note = z.string().trim().min(20).max(800).parse(form.get("agreement"));
  const difference = z.coerce
    .number()
    .int()
    .min(-1000000000)
    .max(1000000000)
    .parse(form.get("difference"));
  if (!form.get("difference") || form.get("consent") !== "on")
    redirect("/admin/reconciliation?result=invalid");
  const saved = await db().begin(async (tx) => {
    const [row] =
      await tx`UPDATE payment_exceptions p SET alternative_note=${note + " · Δ Rp " + difference}
 FROM orders o WHERE p.source_type='ORDER' AND p.source_id=o.id AND o.is_demo=${actor.is_demo} AND o.status='EXPIRED'
 AND p.id=${id} AND p.status='OPEN' AND p.stock_failed_at IS NOT NULL AND p.refund_review_at IS NULL AND p.reopened_at IS NULL RETURNING p.source_id`;
    if (!row) return false;
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES(${actor.id},'RECOVERY_ALTERNATIVE_CONSENT',${row.source_id},${tx.json({ id, note, difference })})`;
    return true;
  });
  redirect(
    saved ? "/admin/reconciliation" : "/admin/reconciliation?result=stale",
  );
}
