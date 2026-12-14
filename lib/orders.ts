import "server-only";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";

export async function expireReservations() {
  const demo = demoModeEnabled();
  return db().begin(async (tx) => {
    await tx`DELETE FROM sessions s USING users u WHERE s.user_id=u.id AND s.expires_at<now() AND u.is_demo=${demo}`;
    const expired =
      await tx`UPDATE orders SET status='EXPIRED' WHERE is_demo=${demo} AND status IN ('PENDING','PAYMENT_REJECTED') AND expires_at<now() AND NOT EXISTS(SELECT 1 FROM payment_submissions p WHERE p.source_type='ORDER' AND p.source_id=orders.id AND p.status='SUBMITTED') RETURNING id`;
    for (const order of expired) {
      await tx`UPDATE ticket_inventory SET status='AVAILABLE' WHERE status='RESERVED' AND is_demo=${demo} AND id IN (SELECT a.ticket_id FROM ticket_allocations a JOIN order_items i ON i.id=a.item_id WHERE i.order_id=${order.id})`;
      await tx`DELETE FROM ticket_allocations WHERE item_id IN (SELECT id FROM order_items WHERE order_id=${order.id})`;
      await tx`UPDATE stream_entitlements SET active=false WHERE order_id=${order.id}`;
      await tx`INSERT INTO order_status_history(order_id,to_status) VALUES (${order.id},'EXPIRED')`;
    }
    await tx`UPDATE donations d SET status='EXPIRED' WHERE d.is_demo=${demo} AND d.status IN ('PENDING','REJECTED') AND d.expires_at<now()
      AND NOT EXISTS (SELECT 1 FROM payment_submissions p WHERE p.source_type='DONATION' AND p.source_id=d.id AND p.status='SUBMITTED')`;
    await tx`UPDATE delivery_jobs j SET payload='{}'::jsonb,
      status=CASE WHEN j.status IN ('PENDING','FAILED') THEN 'FAILED' ELSE j.status END,
      failure_class=CASE WHEN j.status IN ('PENDING','FAILED') THEN 'PERMANENT' ELSE j.failure_class END,
      attempts=CASE WHEN j.status IN ('PENDING','FAILED') THEN 5 ELSE j.attempts END,
      last_error=CASE WHEN j.status IN ('PENDING','FAILED') THEN 'OTP expired' ELSE j.last_error END
      WHERE right(j.kind,4)='_OTP' AND j.created_at<now()-interval '5 minutes' AND j.payload<>'{}'::jsonb
      AND j.status<>'PROCESSING' AND EXISTS(SELECT 1 FROM orders o WHERE o.id=j.order_id AND o.is_demo=${demo})`;
    return expired.length;
  });
}
