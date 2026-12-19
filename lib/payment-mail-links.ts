import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { db } from "@/lib/db";

const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export async function issuePaymentLink(jobId: string, origin: string) {
  const token = "mail." + randomBytes(32).toString("base64url");
  const [row] =
    await db()`INSERT INTO payment_mail_links(token_hash,job_id,guest_hash,expires_at)
 SELECT ${digest(token)},j.id,coalesce(o.guest_token_hash,d.guest_token_hash),
 least(now()+interval '7 days',coalesce(o.guest_access_expires_at,d.guest_access_expires_at))
 FROM delivery_jobs j LEFT JOIN orders o ON o.id=j.order_id LEFT JOIN donations d ON d.id=j.donation_id
 WHERE j.id=${jobId} AND payment_mail_eligible(j)
 AND coalesce(o.guest_token_hash,d.guest_token_hash) IS NOT NULL
 AND coalesce(o.guest_access_expires_at,d.guest_access_expires_at)>now() RETURNING job_id`;
  return row
    ? origin + "/api/payment-mail?token=" + encodeURIComponent(token)
    : undefined;
}

export async function resolvePaymentLink(token: string) {
  if (!/^mail\.[a-zA-Z0-9_-]{43}$/.test(token)) return;
  const [row] = await db()`SELECT j.order_id,j.donation_id,l.guest_hash
 FROM payment_mail_links l JOIN delivery_jobs j ON j.id=l.job_id
 LEFT JOIN orders o ON o.id=j.order_id LEFT JOIN donations d ON d.id=j.donation_id
 WHERE l.token_hash=${digest(token)} AND l.expires_at>now()
 AND j.channel='EMAIL' AND j.kind LIKE 'MAIL:%' AND j.submission_started_at IS NOT NULL
 AND j.status IN ('PROCESSING','UNKNOWN','SENT','DELIVERED','READ')
 AND ((NOT o.is_demo AND o.buyer_email=j.recipient AND o.guest_token_hash=l.guest_hash
 AND o.guest_access_revoked_at IS NULL AND o.guest_access_expires_at>now())
 OR (NOT d.is_demo AND d.excluded_at IS NULL AND d.donor_email=j.recipient AND d.guest_token_hash=l.guest_hash
 AND d.guest_access_revoked_at IS NULL AND d.guest_access_expires_at>now()))`;
  return row;
}

export async function paymentMailGuestHash(
  token: string,
  source: "ORDER" | "DONATION",
): Promise<string | null> {
  const row = await resolvePaymentLink(token);
  return row && (source === "ORDER" ? row.order_id : row.donation_id)
    ? row.guest_hash
    : null;
}
