import { z } from "zod";
import { applyUatRelayStatus } from "@/lib/uat-delivery-relay";
import { applyDeliveryEvent, matchesWebhookSecret } from "@/lib/delivery-events";
import { realTransactionsEnabled } from "@/lib/providers";
import { applyDiagnosticEmailEvent } from "@/lib/delivery-diagnostics";

const body = z.object({
  event: z.string().min(1).max(100),
  "message-id": z.string().min(1).max(500),
  tags: z.array(z.string().max(250)).max(20).optional(),
});

export async function POST(request: Request) {
  if (process.env.VERCEL_ENV !== "production" || process.env.DEMO_MODE === "true" ||
      !matchesWebhookSecret(process.env.BREVO_WEBHOOK_SECRET, request.headers.get("x-sof-webhook-token")))
    return Response.json({ error: "unauthorized" }, { status: 401 });
  const text = await request.text();
  if (text.length>32_000) return Response.json({ error: "payload too large" }, { status: 413 });
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return Response.json({ error: "invalid JSON" }, { status: 400 }); }
  const result = body.safeParse(parsed);
  if (!result.success) return Response.json({ error: "invalid event" }, { status: 400 });
  const event = result.data;
  const status = event.event === "delivered" ? "DELIVERED" : ["hard_bounce","hardBounce","blocked","invalid"].includes(event.event) ? "FAILED" : undefined;
  const dispatchKey = event.tags?.find(tag => tag.startsWith("sof-"))?.slice(4);
  if (status) await applyDiagnosticEmailEvent(event["message-id"],z.uuid().safeParse(dispatchKey).data,status);
  if (status && realTransactionsEnabled()) await applyDeliveryEvent({
    provider: "brevo", channel: "EMAIL", status, reference: event["message-id"], permanent: status==="FAILED",
    dispatchKey: z.uuid().safeParse(dispatchKey).data,
  });
  if (status) await applyUatRelayStatus(event["message-id"],status,z.uuid().safeParse(dispatchKey).data);
  return Response.json({ ok: true });
}
