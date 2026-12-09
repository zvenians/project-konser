import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import { db } from "@/lib/db";

const digest = (value: string) => createHash("sha256").update(value).digest();
export function matchesWebhookSecret(expected: string | undefined, supplied: string | null) {
  return Boolean(expected && expected.length >= 32 && supplied && timingSafeEqual(digest(expected), digest(supplied)));
}

export type DeliveryEvent = {
  provider: "dikontak" | "brevo" | "meta";
  channel: "WHATSAPP" | "EMAIL";
  status: "SENT" | "DELIVERED" | "READ" | "FAILED";
  reference: string;
  dispatchKey?: string;
  permanent?: boolean;
};

export type SavedDeliveryEvent = DeliveryEvent & { receivedAt: Date };

function deliveryEventKey(event: DeliveryEvent) {
  return createHash("sha256").update(JSON.stringify([event.provider, event.channel, event.reference, event.status,
    event.dispatchKey?.toLowerCase() ?? null, event.permanent ?? false])).digest("hex");
}

// Call only after the route has authenticated and validated the provider event.
export async function recordDeliveryEvent(event: DeliveryEvent) {
  const { provider, channel, status, reference, dispatchKey = null, permanent = false } = event;
  const key = deliveryEventKey(event);
  await db()`INSERT INTO delivery_event_inbox(event_key,provider,channel,reference,status,dispatch_key,permanent)
    VALUES (${key},${provider},${channel},${reference},${status},${dispatchKey}::uuid,${permanent})
    ON CONFLICT (event_key) DO NOTHING`;
}

export async function readDeliveryEvents(provider: DeliveryEvent["provider"], channel: DeliveryEvent["channel"], reference: string): Promise<SavedDeliveryEvent[]> {
  const events = await db()<(Omit<SavedDeliveryEvent, "dispatchKey"> & { dispatchKey: string | null })[]>`SELECT provider,channel,reference,status,dispatch_key AS "dispatchKey",permanent,received_at AS "receivedAt"
    FROM delivery_event_inbox WHERE provider=${provider} AND channel=${channel} AND reference=${reference}
    ORDER BY received_at,event_key`;
  return events.map(event => ({ ...event, dispatchKey: event.dispatchKey ?? undefined }));
}

export async function replayDeliveryEvents(provider: DeliveryEvent["provider"], channel: DeliveryEvent["channel"], reference: string) {
  const events = await readDeliveryEvents(provider, channel, reference);
  for (const event of events) await updateDeliveryJob(event);
  return events;
}

export async function applyDeliveryEvent(event: DeliveryEvent) {
  await recordDeliveryEvent(event);
  await replayDeliveryEvents(event.provider, event.channel, event.reference);
}

async function updateDeliveryJob(event: SavedDeliveryEvent) {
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
    AND (j.submission_started_at IS NULL OR j.submission_started_at<=(
      SELECT received_at FROM delivery_event_inbox WHERE event_key=${deliveryEventKey(event)}))
    AND (${dispatchKey}::uuid IS NULL OR j.dispatch_key=${dispatchKey}::uuid)
    AND (j.provider_reference=${reference} OR (j.provider_reference IS NULL AND j.dispatch_key=${dispatchKey}::uuid))
    AND (j.status IN ('SENT','UNKNOWN') OR (j.status='PROCESSING' AND j.submission_started_at IS NOT NULL)
      OR (j.status='FAILED' AND ${status} IN ('DELIVERED','READ')) OR (j.status='DELIVERED' AND ${status}='READ'))
    AND NOT (j.status='UNKNOWN' AND ${status}='FAILED' AND NOT ${permanent})
    AND j.status<>${status}
    AND (EXISTS (SELECT 1 FROM orders o WHERE o.id=j.order_id AND o.is_demo=false)
      OR EXISTS (SELECT 1 FROM donations d WHERE d.id=j.donation_id AND d.is_demo=false))`;
}
