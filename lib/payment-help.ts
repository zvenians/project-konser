"use server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { guestOrderTokenHash, normalizePhone } from "@/lib/guest";
import { orderAccessHash, orderAccessToken } from "@/lib/buyer-order";
import { parseMerchantPayment } from "@/lib/qris-review";
import { consumeRateLimit } from "@/lib/security-rate-limit";
import { validatePaymentProof } from "@/lib/payment-proof";

export async function requestPaymentHelp(_: string, form: FormData) {
  const id = z.uuid().safeParse(form.get("orderId"));
  if (!id.success) return "invalid";
  const orderId = id.data;
  const ip =
    (await headers()).get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown";
  if (
    !(await consumeRateLimit({
      scope: "payment-help",
      keys: [ip],
      limit: 20,
      windowSeconds: 900,
    }))
  )
    return "limit";
  const [user, cookie] = await Promise.all([
    currentUser(),
    guestOrderTokenHash(),
  ]);
  const hash = orderAccessHash(orderAccessToken(form.get("accessToken")));
  try {
    const payment = parseMerchantPayment(form);
    const proof = await validatePaymentProof(form.get("proof"));
    const bytes = Buffer.from(await proof.arrayBuffer());
    const note = z.string().trim().min(1).max(900).parse(form.get("note"));
    const name = z.string().trim().max(200).parse(form.get("buyer"));
    const contact = z
      .string()
      .trim()
      .min(1)
      .max(320)
      .parse(form.get("contact"));
    const accepted = await db().begin(async (tx) => {
      const [order] =
        await tx`SELECT * FROM orders o WHERE id=${orderId} AND is_demo=${demoModeEnabled()}
 AND (user_id=${user?.id ?? null} OR (guest_token_hash IN (${cookie},${hash}) AND guest_access_revoked_at IS NULL AND guest_access_expires_at>clock_timestamp()))
 AND status IN ('EXPIRED','PENDING','PAYMENT_REJECTED') AND created_at<=${payment.paidAt}::timestamptz+interval '1 minute'
 AND (status='EXPIRED' OR expires_at<=clock_timestamp() OR (status='PAYMENT_REJECTED' AND
 order_proof_limit_reached(o.id)))
 FOR UPDATE`;
      if (
        !order ||
        String(order.buyer_name).trim().toLowerCase() !== name.toLowerCase() ||
        (contact.toLowerCase() !== order.buyer_email?.toLowerCase() &&
          normalizePhone(contact) !== order.buyer_phone)
      )
        return false;
      const [prior] =
        await tx`SELECT p.id,p.status,h.case_id FROM payment_exceptions p LEFT JOIN payment_help_requests h ON h.case_id=p.id
 WHERE p.source_type='ORDER' AND p.source_id=${orderId}
 AND (p.status='OPEN' OR h.reservation_version=${order.reservation_version})
 ORDER BY (p.status='OPEN') DESC,p.created_at DESC LIMIT 1 FOR UPDATE OF p`;
      if (prior && (prior.case_id || prior.status !== "OPEN")) return prior.status === "OPEN" ? "received" : "resolved";
      const diff = payment.receivedAmount - Number(order.total);
      const [record] = prior ? [prior] :
        await tx`INSERT INTO payment_exceptions(source_type,source_id,kind,expected_amount,received_amount,reason)
 VALUES('ORDER',${orderId},${diff === 0 ? "LATE" : diff < 0 ? "UNDERPAID" : "OVERPAID"},${order.total},${payment.receivedAmount},${note}) RETURNING id`;
      await tx`INSERT INTO payment_help_requests(order_id,case_id,reservation_version,merchant_paid_at,reference,proof,mime)
 VALUES(${orderId},${record.id},${order.reservation_version},${payment.paidAt},${payment.bankReference},${bytes},${proof.type})`;
      return "received";
    });
    if (!accepted) return "invalid";
    revalidatePath("/orders/" + orderId);
    return accepted;
  } catch {
    return "invalid";
  }
}
