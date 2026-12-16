import "server-only";
import { db } from "@/lib/db";
import { currentClaim } from "@/lib/guest";
import { demoModeEnabled } from "@/lib/demo-config";
import { streamTokenHash } from "@/lib/streaming";
import type { TransactionSql } from "postgres";

export async function viewer(request: Request) {
  const session = request.headers.get("x-viewer-session");
  if (demoModeEnabled() || !session || !/^[A-Za-z0-9_-]{43}$/.test(session))
    return null;
  const c = await currentClaim("LIVESTREAM");
  if (!c || c.stream_demo !== false || !c.stream_event) return null;
  const token = streamTokenHash(session);
  const [active] =
    await db()`SELECT 1 FROM stream_viewer_sessions s JOIN LATERAL (SELECT event_id,digest,is_demo FROM stream_slots WHERE id=s.entitlement_id OFFSET 0) b ON true WHERE s.claim_session_id=${c.id} AND s.token_hash=${token}
 AND b.event_id=${c.stream_event} AND b.digest=${c.destination_hash} AND NOT b.is_demo AND s.active AND s.last_heartbeat>now()-interval '90 seconds'`;
  return active
    ? {
        event: String(c.stream_event),
        digest: String(c.destination_hash),
        claim: String(c.id),
        token,
      }
    : null;
}
export type Buyer = NonNullable<Awaited<ReturnType<typeof viewer>>>;
export async function lockBuyer(tx: TransactionSql, b: Buyer) {
  const [ok] =
    await tx`SELECT s.id FROM stream_viewer_sessions s JOIN stream_entitlements e ON e.id=s.entitlement_id
 JOIN orders o ON o.id=e.order_id JOIN claim_sessions cs ON cs.id=s.claim_session_id
 WHERE cs.id=${b.claim} AND cs.stream_event=${b.event} AND cs.destination_hash=${b.digest}
 AND cs.revoked_at IS NULL AND cs.expires_at>clock_timestamp() AND e.active AND e.revoked_at IS NULL
 AND s.token_hash=${b.token} AND s.active AND s.last_heartbeat>clock_timestamp()-interval '90 seconds'
 AND o.status='CONFIRMED' AND NOT o.is_demo AND e.event_id=${b.event}
 AND EXISTS(SELECT FROM stream_slots r WHERE r.id=e.id AND r.digest=${b.digest}) FOR SHARE OF e,s,cs`;
  if (!ok) throw Error("ACCESS");
}
async function snapshot(event: string) {
  const sql = db();
  const rows = await sql`WITH gifts AS MATERIALIZED (
 SELECT d.donor_digest,d.donor_name,d.amount,d.verified_at,a.seq FROM donations d
 JOIN appreciation_events a ON a.donation_id=d.id AND a.event_id=d.event_id
 WHERE d.event_id=${event} AND d.source='LIVE' AND NOT d.is_demo AND d.status='VERIFIED'
 AND d.publish AND NOT d.anonymous AND NOT d.moderated AND d.excluded_at IS NULL
 ), leaders AS (
 SELECT (array_agg(donor_name ORDER BY verified_at DESC,seq DESC))[1] AS name,sum(amount)::bigint AS amount,count(*)::int AS gifts
 FROM gifts GROUP BY donor_digest ORDER BY sum(amount) DESC,max(verified_at),donor_digest LIMIT 10
 ), recent AS (
 SELECT seq::text AS id,donor_name AS name,amount,verified_at AS at FROM gifts ORDER BY seq DESC LIMIT 30
 ) SELECT (SELECT json_agg(l) FROM leaders l) AS leaders,(SELECT json_agg(r) FROM recent r) AS recent`;
  return { leaders: rows[0].leaders ?? [], recent: rows[0].recent ?? [] };
}
const shared = new Map<
  string,
  { until: number; value: ReturnType<typeof snapshot> }
>();
export function invalidateGiving() {
  shared.clear();
}
export function publicGifts(event: string) {
  const hit = shared.get(event);
  if (hit && hit.until > Date.now()) return hit.value;
  const value = snapshot(event).catch((error) => {
    shared.delete(event);
    throw error;
  });
  if (shared.size > 8) shared.clear();
  shared.set(event, { until: Date.now() + 4000, value });
  return value;
}
export async function history(b: Buyer, page: number) {
  const sql = db();
  const result =
    await sql`SELECT d.id,d.donor_name,d.amount,d.created_at,d.expires_at,
 CASE WHEN d.excluded_at IS NOT NULL THEN 'EXCLUDED' WHEN p.status='SUBMITTED' THEN 'REVIEW'
 WHEN d.status IN ('PENDING','REJECTED') AND d.expires_at<=now() THEN 'EXPIRED' ELSE d.status END AS status,
 CASE WHEN p.status='REJECTED' AND d.status='REJECTED' THEN left(p.rejection_reason,300) END AS reason,
 sum(d.amount) FILTER(WHERE d.status='VERIFIED' AND d.excluded_at IS NULL) OVER() AS total
 FROM donations d LEFT JOIN LATERAL (SELECT status,rejection_reason FROM payment_submissions
 WHERE source_type='DONATION' AND source_id=d.id ORDER BY submitted_at DESC,id DESC LIMIT 1) p ON true
 WHERE d.event_id=${b.event} AND d.donor_digest=${b.digest} AND d.source='LIVE' AND NOT d.is_demo
 ORDER BY d.created_at DESC,d.id LIMIT 21 OFFSET ${page * 20}`;
  return {
    items: result.slice(0, 20),
    total: result[0]?.total ?? 0,
    more: result.length > 20,
  };
}
