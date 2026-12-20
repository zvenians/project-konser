import "server-only";
import { db } from "@/lib/db";
import { createHmac, timingSafeEqual } from "node:crypto";
import { currentClaim, tokenDigest } from "@/lib/guest";
import { demoModeEnabled } from "@/lib/demo-config";
import { streamTokenHash } from "@/lib/streaming";
import type { TransactionSql } from "postgres";

type Donor = {
  event: string;
  digest: string;
  claim: string;
  token?: string;
  expires?: number;
};
export function donorScope(b: Donor) {
  return tokenDigest("gift:" + b.event + ":" + b.claim + ":" + b.digest);
}
function signature(payload: string, b: Pick<Donor, "event" | "digest">) {
  const secret = process.env.STREAM_ACCESS_CODE_SECRET;
  if (!secret || secret.length < 32) throw Error("CONFIG");
  return createHmac("sha256", secret)
    .update("live-history:v1:" + payload + ":" + b.event + ":" + b.digest)
    .digest("base64url");
}
export function historyToken(id: string, b: Pick<Donor, "event" | "digest">) {
  const payload = id + "." + (Date.now() + 7 * 86400000);
  return payload + "." + signature(payload, b);
}
export async function donor(request: Request): Promise<Donor | null> {
  if (demoModeEnabled()) return null;
  const link = request.headers.get("x-gift-access");
  if (link !== null) {
    const match =
      /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.([0-9]{13})\.([\w-]{43})$/.exec(
        link,
      );
    if (!match || Number(match[2]) <= Date.now()) return null;
    const [, id, expiry, mac] = match;
    const [row] =
      await db()`SELECT event_id,donor_digest FROM donations WHERE id=${id} AND source='LIVE' AND NOT is_demo`;
    if (!row) return null;
    const b = {
      event: String(row.event_id),
      digest: String(row.donor_digest),
      claim: id,
      expires: Number(expiry),
    };
    return timingSafeEqual(
      Buffer.from(mac),
      Buffer.from(signature(id + "." + expiry, b)),
    )
      ? b
      : null;
  }
  const c = await currentClaim("LIVESTREAM");
  if (!c || c.stream_demo !== false || !c.stream_event) return null;
  return {
    event: String(c.stream_event),
    digest: String(c.destination_hash),
    claim: String(c.id),
  };
}
export async function lockDonor(tx: TransactionSql, b: Donor) {
  if (b.expires) {
    if (b.expires <= Date.now()) throw Error("ACCESS");
    return;
  }
  const [valid] =
    await tx`SELECT id FROM claim_sessions WHERE id=${b.claim} AND scope='LIVESTREAM' AND stream_event=${b.event} AND destination_hash=${b.digest} AND NOT stream_demo AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR SHARE`;
  if (!valid) throw Error("ACCESS");
}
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
 SELECT donor_digest,max(verified_at) reached,(array_agg(donor_name ORDER BY verified_at DESC,seq DESC))[1] AS name,sum(amount)::bigint AS amount,count(*)::int AS gifts
 FROM gifts GROUP BY donor_digest ORDER BY sum(amount) DESC,max(verified_at),donor_digest LIMIT 10
 ), recent AS (
 SELECT seq,seq::text AS id,donor_name AS name,amount,verified_at AS at FROM gifts ORDER BY seq DESC LIMIT 100
 ) SELECT (SELECT json_agg(json_build_object('name',name,'amount',amount,'gifts',gifts) ORDER BY amount DESC,reached,donor_digest) FROM leaders l) AS leaders,(SELECT json_agg(to_jsonb(r)-'seq' ORDER BY seq DESC) FROM recent r) AS recent,
 (SELECT coalesce(max(seq),0)::text FROM appreciation_events WHERE event_id=${event}) AS cursor,
 (extract(epoch from statement_timestamp())*1000000)::bigint::text AS revision`;
  return {
    revision: String(rows[0].revision),
    cursor: rows[0].cursor,
    leaders: rows[0].leaders ?? [],
    recent: rows[0].recent ?? [],
  };
}
const shared = new Map<
  string,
  { until: number; value: ReturnType<typeof snapshot> }
>();
export function invalidateGiving() {
  shared.clear();
}
function cachedSnapshot(event: string) {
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
export async function publicGifts(event: string, after?: string) {
  const feed = await cachedSnapshot(event);
  if (!after || BigInt(after) >= BigInt(feed.cursor))
    return { ...feed, newCount: 0 };
  const fresh = feed.recent.filter(
    (gift: { id: string }) => BigInt(gift.id) > BigInt(after),
  );
  if (fresh.length < 100 || BigInt(fresh[99].id) === BigInt(after) + BigInt(1))
    return { ...feed, newCount: fresh.length };
  // The history window is bounded. Count eligible approvals up to this exact
  // cursor, never infer a count from gaps in the global sequence.
  const [summary] =
    await db()`SELECT count(*)::int AS n FROM appreciation_events a
    JOIN donations d ON d.id=a.donation_id AND d.event_id=a.event_id
    WHERE a.event_id=${event} AND a.seq>${after}::bigint AND a.seq<=${feed.cursor}::bigint
    AND d.source='LIVE' AND NOT d.is_demo AND d.status='VERIFIED'
    AND d.publish AND NOT d.anonymous AND NOT d.moderated AND d.excluded_at IS NULL`;
  return { ...feed, newCount: Number(summary.n) };
}
export async function history(b: Donor, page: number, id?: string) {
  const sql = db();
  const result =
    await sql`WITH owned AS MATERIALIZED (SELECT id,amount,status,excluded_at FROM donations WHERE event_id=${b.event} AND donor_digest=${b.digest} AND source='LIVE' AND NOT is_demo), entries AS (SELECT d.id,d.donor_name,d.amount,d.created_at,d.expires_at,
 p.rejections, h.help_ref,h.help_status,h.reopened, d.verified_at IS NOT NULL AS has_receipt,
 CASE WHEN d.excluded_at IS NOT NULL THEN 'EXCLUDED' WHEN d.status='VERIFIED' THEN 'VERIFIED' WHEN p.status='SUBMITTED' THEN 'REVIEW'
 WHEN d.status IN ('PENDING','REJECTED') AND d.expires_at<=now() THEN 'EXPIRED' ELSE d.status END AS status,
 CASE WHEN p.status='REJECTED' AND d.status='REJECTED' THEN left(p.rejection_reason,300) END AS reason
 FROM donations d LEFT JOIN LATERAL (SELECT status,rejection_reason,
 (count(*) FILTER (WHERE status='REJECTED') OVER())::int AS rejections FROM payment_submissions
 WHERE source_type='DONATION' AND source_id=d.id ORDER BY submitted_at DESC,id DESC LIMIT 1) p ON true
 LEFT JOIN LATERAL (SELECT left(id::text,8) help_ref,status help_status,reopened_at IS NOT NULL AS reopened
 FROM payment_exceptions WHERE source_type='DONATION' AND source_id=d.id
 ORDER BY (status='OPEN') DESC,created_at DESC,id DESC LIMIT 1) h ON true
 WHERE d.event_id=${b.event} AND d.donor_digest=${b.digest} AND d.source='LIVE' AND NOT d.is_demo
 AND (${id ?? null}::uuid IS NULL OR d.id=${id ?? null})
 ORDER BY d.created_at DESC,d.id LIMIT 21 OFFSET ${page * 20})
 SELECT now() AS server_now,(SELECT json_agg(entries ORDER BY created_at DESC,id) FROM entries) items,
 (SELECT coalesce(sum(amount),0) FROM owned WHERE status='VERIFIED' AND excluded_at IS NULL) total`;
  return {
    serverNow: result[0].server_now,
    items: (result[0].items ?? []).slice(0, 20),
    total: result[0]?.total ?? 0,
    more: result[0].items?.length > 20,
  };
}
