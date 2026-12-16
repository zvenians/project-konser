import "server-only";
import { db } from "@/lib/db";

export const channels = ["fixed", "custom", "live"] as const;
export function channel(value?: string | null) {
  return channels.find((key) => key === value) ?? "";
}
export function labels(en: boolean) {
  return {
    fixed: en ? "Fixed contributions" : "Program kontribusi tetap",
    custom: "Persembahan Sukacita",
    live: en ? "Livestream donations" : "Donasi livestream",
    venue: en ? "Venue tickets" : "Tiket venue",
    livestream: en ? "Livestream tickets" : "Tiket livestream",
    total: "Total",
  };
}

export function donationLedger(demo: boolean) {
  const sql = db();
  return sql`SELECT d.*,
 CASE WHEN d.source='LIVE' THEN 'live'
 WHEN d.contribution_tier='Persembahan Sukacita' OR d.price_mode='CUSTOM_AMOUNT' THEN 'custom'
 ELSE 'fixed' END AS channel,
 coalesce(nullif(d.donor_digest,''),stream_email_digest(nullif(trim(d.donor_email),'')), stream_email_digest(u.email),d.user_id::text) AS identity_key,
 br.bank_reference AS receipt_reference, br.merchant_paid_at, br.amount AS received, br.recorded_by,
 (d.status='VERIFIED' AND d.excluded_at IS NULL AND br.amount=d.amount) IS TRUE AS reconciled
 FROM donations d LEFT JOIN users u ON u.id=d.user_id LEFT JOIN bank_receipts br ON br.source_type='DONATION' AND br.source_id=d.id
 WHERE d.is_demo=${demo}`;
}

export function filteredDonations(
  demo: boolean,
  source: string,
  q: string,
  history: string,
) {
  const sql = db();
  return sql`WITH ledger AS (${donationLedger(demo)})
 SELECT * FROM ledger WHERE (${!source} OR channel=${source})
 AND (${!q} OR donor_name ILIKE ${"%" + q + "%"} OR donor_email ILIKE ${"%" + q + "%"} OR id::text ILIKE ${q + "%"} OR receipt_reference ILIKE ${q + "%"})
 AND (${!history} OR identity_key=(SELECT identity_key FROM ledger WHERE id::text=${history}))`;
}

// Allocate a matching order receipt once across its historical purchase lines.
// bank_receipts enforces a global reference PK and a unique source_id.
export function financialSummary(demo: boolean) {
  const sql = db();
  return sql`WITH lines AS (
 SELECT o.id,o.status,o.total,lower(i.purchased_mode) AS channel,
 sum(i.unit_price*i.quantity) AS amount, sum(sum(i.unit_price*i.quantity)) OVER(PARTITION BY o.id) AS line_total
 FROM orders o LEFT JOIN order_items i ON i.order_id=o.id WHERE o.is_demo=${demo}
 GROUP BY o.id,i.purchased_mode
 ), flows AS (
 SELECT coalesce(l.channel,'unallocated') AS channel, coalesce(l.amount,l.total) AS amount,
 l.status='CONFIRMED' AS verified, l.status IN ('PENDING','PAYMENT_REVIEW') AS pending,
 l.status='REFUNDED' AS refunded,false AS withdrawn,
 (b.amount=l.total AND l.line_total=l.total) IS TRUE AS matched,
 false AS anonymous, NULL::text AS donor
 FROM lines l LEFT JOIN bank_receipts b ON b.source_type='ORDER' AND b.source_id=l.id
 UNION ALL
 SELECT channel,amount,status='VERIFIED',status='PENDING',false,excluded_at IS NOT NULL,
 received IS NOT DISTINCT FROM amount,anonymous,identity_key FROM (${donationLedger(demo)}) gifts
 )
 SELECT coalesce(channel,'total') AS channel,
 coalesce(sum(amount) FILTER(WHERE verified AND matched AND NOT withdrawn),0) AS actual,
 coalesce(sum(amount) FILTER(WHERE pending),0) AS pending,
 coalesce(sum(amount) FILTER(WHERE refunded),0) AS refunded,
 coalesce(sum(amount) FILTER(WHERE withdrawn),0) AS excluded,
 coalesce(sum(amount) FILTER(WHERE verified AND NOT matched AND NOT withdrawn),0) AS unmatched,
 coalesce(sum(amount) FILTER(WHERE verified AND matched AND NOT withdrawn AND anonymous),0) AS anonymous,
 count(DISTINCT donor) FILTER(WHERE verified AND matched AND NOT withdrawn) AS donors
 FROM flows GROUP BY GROUPING SETS ((channel),())`;
}

export function donationDetails(
  demo: boolean,
  source: string,
  q: string,
  history: string,
  offset?: number,
) {
  const sql = db();
  const limit = offset === undefined ? sql`` : sql`LIMIT 26 OFFSET ${offset}`;
  return sql`SELECT d.id,d.created_at,d.donor_name,d.donor_email,d.donor_phone,d.anonymous,d.status,d.amount,
 d.source,d.channel,d.contribution_tier,d.price_mode,d.program_slug,d.event_id,e.title AS event_title,
 d.received,d.reconciled,d.payment_reference,coalesce(d.receipt_reference,d.bank_reference) AS qris_reference,
 d.merchant_paid_at,d.verified_at,d.publish,d.moderated,d.excluded_at,d.identity_key IS NOT NULL AS known,
 p.status AS submission_status,p.reviewed_at,p.submitted_at,p.id AS proof_id,r.name AS reviewer,
 audit.audit_history FROM (SELECT * FROM (${filteredDonations(demo, source, q, history)}) f ORDER BY created_at DESC,id DESC ${limit}) d LEFT JOIN (SELECT a.resource_id,string_agg(concat_ws(' ',to_char(a.created_at AT TIME ZONE 'Asia/Jakarta','YYYY-MM-DD HH24:MI'),'WIB',a.action,coalesce(actor.name,a.actor_id::text),a.details->>'reason'),' | ' ORDER BY a.id) AS audit_history
 FROM audit_logs a LEFT JOIN users actor ON actor.id=a.actor_id GROUP BY a.resource_id) audit ON audit.resource_id=d.id::text
 LEFT JOIN events e ON e.id=d.event_id
 LEFT JOIN LATERAL (SELECT id,status,reviewed_at,submitted_at,reviewed_by FROM payment_submissions
 WHERE source_type='DONATION' AND source_id=d.id ORDER BY submitted_at DESC,id DESC LIMIT 1) p ON true
 LEFT JOIN users r ON r.id=coalesce(p.reviewed_by,d.recorded_by,d.verified_by)
 ORDER BY d.created_at DESC,d.id DESC`;
}
