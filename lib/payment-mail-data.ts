import "server-only";
import { db } from "@/lib/db";
import { issuePaymentLink } from "@/lib/payment-mail-links";
import { paymentMail } from "@/lib/payment-mail";

export async function preparePaymentMail(jobId: string, origin: string) {
  const [row] = await db()`SELECT j.payload->>'topic' AS topic,
 coalesce(o.id,d.id) AS id, coalesce(o.locale,d.locale) AS locale,
 coalesce(o.buyer_name,d.donor_name) AS name,coalesce(o.total,d.amount) AS amount,
 coalesce(o.expires_at,d.expires_at) AS expires_at,o.released_units,
 o.status='PAYMENT_REJECTED' AS rejected,d.source,d.contribution_tier,
 (SELECT CASE
   WHEN rejection_reason ~* '(buram|tidak terbaca|blurry|unreadable)' THEN 'BLUR'
   WHEN rejection_reason ~* '(nominal|amount)' THEN 'AMOUNT'
   WHEN rejection_reason ~* '(duplikat|duplicate|sudah digunakan)' THEN 'DUPLICATE'
 END FROM payment_submissions WHERE source_type=CASE WHEN o.id IS NULL THEN 'DONATION' ELSE 'ORDER' END
   AND source_id=coalesce(o.id,d.id) AND status='REJECTED' AND id=(j.payload->>'proof')::uuid) AS "reasonCode",
 (SELECT count(*)::int FROM payment_submissions WHERE source_type=CASE WHEN o.id IS NULL THEN 'DONATION' ELSE 'ORDER' END
   AND source_id=coalesce(o.id,d.id) AND status='REJECTED') AS "rejectionCount",
 (SELECT min(hours)::text FROM payment_reminder_hours)=j.payload->>'hours' AS "lastReminder",
 items.names AS items,items.quantity
 FROM delivery_jobs j LEFT JOIN orders o ON o.id=j.order_id LEFT JOIN donations d ON d.id=j.donation_id
 LEFT JOIN LATERAL (SELECT string_agg(i.purchased_name||' × '||i.quantity,', ' ORDER BY i.id) AS names,
 sum(i.quantity) AS quantity FROM order_items i WHERE i.order_id=o.id) items ON true
 WHERE j.id=${jobId} AND payment_mail_eligible(j)`;
  if (!row) throw Error("Payment event no longer eligible");
  const link = [
    "CHECKOUT",
    "REMINDER",
    "RESTORED",
    "ORDER_EXPIRED",
    "ORDER_REJECTED",
    "DONATION_CREATED",
    "DONATION_REJECTED",
  ].includes(row.topic)
    ? row.source === "LIVE"
      ? origin + "/livestream"
      : await issuePaymentLink(jobId, origin)
    : undefined;
  return {
    ...paymentMail(
      row.topic,
      {
        ...row,
        id: row.id,
        locale: row.locale,
        name: row.name,
        amount: row.amount,
      },
      origin,
      link,
    ),
    lastReminder: row.lastReminder,
  };
}
