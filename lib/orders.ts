import "server-only";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";

export async function expireReservations(
  orderId: string | null = null,
  maintenance: "delivery" | "daily" | null = null,
) {
  const demo = demoModeEnabled();
  return db().begin(async (tx) => {
    // A scoped read needs a fresh snapshot after a concurrent review commits.
    if (orderId)
      await tx`SELECT id FROM orders WHERE id=${orderId} AND is_demo=${demo} FOR UPDATE`;
    const expired = await tx`
    WITH due AS (
      SELECT id,status FROM orders o WHERE is_demo=${demo}
      AND (${orderId}::uuid IS NULL OR o.id=${orderId}) AND status IN ('PENDING','PAYMENT_REJECTED') AND expires_at<=statement_timestamp()
      AND NOT EXISTS(SELECT FROM payment_submissions p WHERE p.source_type='ORDER' AND p.source_id=o.id AND p.status='SUBMITTED')
      AND NOT EXISTS(SELECT FROM stream_entitlements e WHERE e.order_id=o.id AND e.active)
      AND NOT EXISTS(SELECT FROM order_items i JOIN ticket_allocations a ON a.item_id=i.id JOIN ticket_inventory t ON t.id=a.ticket_id WHERE i.order_id=o.id AND t.status='SOLD')
      ORDER BY expires_at,id LIMIT 100 FOR UPDATE SKIP LOCKED
    ), released AS (
      UPDATE ticket_inventory t SET status='AVAILABLE'
      FROM ticket_allocations a JOIN order_items i ON i.id=a.item_id JOIN due d ON d.id=i.order_id
      WHERE t.id=a.ticket_id AND t.is_demo=${demo} AND t.status='RESERVED'
      RETURNING t.id,i.order_id
    ), detached AS (
      DELETE FROM ticket_allocations a USING released r WHERE a.ticket_id=r.id
    ), changed AS (
      UPDATE orders o SET status='EXPIRED',released_units=o.released_units+
        (SELECT count(*)::int FROM released r WHERE r.order_id=o.id)
      FROM due d WHERE o.id=d.id RETURNING o.id,d.status
    )
    INSERT INTO order_status_history(order_id,from_status,to_status)
      SELECT id,status,'EXPIRED' FROM changed RETURNING order_id`;
    if (!maintenance || orderId) return expired.length;
    await tx`WITH due AS (SELECT id FROM donations d WHERE d.is_demo=${demo} AND d.status IN ('PENDING','REJECTED') AND d.expires_at<=now()
      AND NOT EXISTS (SELECT 1 FROM payment_submissions p WHERE p.source_type='DONATION' AND p.source_id=d.id AND p.status='SUBMITTED')
      ORDER BY expires_at,id LIMIT 100 FOR UPDATE SKIP LOCKED)
      UPDATE donations d SET status='EXPIRED' FROM due WHERE d.id=due.id`;
    if (maintenance !== "daily") return expired.length;
    await tx`DELETE FROM sessions s USING users u WHERE s.user_id=u.id AND s.expires_at<now() AND u.is_demo=${demo}`;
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
