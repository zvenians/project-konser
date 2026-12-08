import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import { db } from "@/lib/db";

const digest = (value: string) => createHash("sha256").update(value).digest();
export function matchesWebhookSecret(expected: string | undefined, supplied: string | null) {
  return Boolean(expected && expected.length >= 32 && supplied && timingSafeEqual(digest(expected), digest(supplied)));
}

type DeliveryEvent = {
  provider: "dikontak" | "brevo" | "meta";
  channel: "WHATSAPP" | "EMAIL";
  status: "SENT" | "DELIVERED" | "FAILED";
  reference: string;
  dispatchKey?: string;
  permanent?: boolean;
};

export async function applyDeliveryEvent(event: DeliveryEvent) {
  const { provider, channel, status, reference, dispatchKey = null, permanent = false } = event;
  // A correlation tag must agree with the current dispatch, even if a reference matches.
  await db()`UPDATE delivery_jobs j SET status=${status},provider_reference=coalesce(j.provider_reference,${reference}),
    failure_class=CASE WHEN ${status}='FAILED' THEN ${permanent ? "PERMANENT" : "TEMPORARY"} ELSE NULL END,
    attempt_lease=NULL,updated_at=now(),
    last_error=CASE WHEN ${status}='FAILED' THEN 'Provider reported delivery failure' ELSE NULL END,
    next_attempt_at=CASE WHEN ${status}='FAILED' THEN now()+(least(j.attempts,5)*interval '5 minutes') ELSE j.next_attempt_at END,
    attempts=CASE WHEN ${status}='FAILED' AND ${permanent} THEN greatest(j.attempts,5) ELSE j.attempts END,
    payload=CASE WHEN ${status}<>'FAILED' AND right(j.kind,4)='_OTP' THEN '{}'::jsonb ELSE j.payload END
    WHERE j.provider_name=${provider} AND j.channel=${channel}
    AND (${dispatchKey}::uuid IS NULL OR j.dispatch_key=${dispatchKey}::uuid)
    AND (j.provider_reference=${reference} OR (j.provider_reference IS NULL AND j.dispatch_key=${dispatchKey}::uuid))
    AND (j.status IN ('SENT','UNKNOWN') OR (j.status='PROCESSING' AND j.submission_started_at IS NOT NULL)
      OR (j.status='FAILED' AND ${status}='DELIVERED'))
    AND NOT (j.status='UNKNOWN' AND ${status}='FAILED' AND NOT ${permanent})
    AND j.status<>${status}
    AND (EXISTS (SELECT 1 FROM orders o WHERE o.id=j.order_id AND o.is_demo=false)
      OR EXISTS (SELECT 1 FROM donations d WHERE d.id=j.donation_id AND d.is_demo=false))`;
}
