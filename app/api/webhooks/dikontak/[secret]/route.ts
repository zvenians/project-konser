import { NextResponse } from "next/server";
import { z } from "zod";
import { applyDeliveryEvent, matchesWebhookSecret } from "@/lib/delivery-events";
import { realTransactionsEnabled } from "@/lib/providers";
import { applyDiagnosticEmailEvent } from "@/lib/delivery-diagnostics";

const payloadSchema = z.object({
  id: z.union([z.string().min(1).max(250),z.number().int().positive()]).transform(String),
  deviceId: z.union([z.string().min(1).max(250),z.number().int().positive()]).transform(String),
  status: z.string().toLowerCase().pipe(z.enum(["sent", "delivered", "read", "failed"])),
  reference_id: z.string().max(250).optional(),
});

export async function POST(request: Request, { params }: { params: Promise<{ secret: string }> }) {
  const configured = process.env.DIKONTAK_WEBHOOK_SECRET;
  const secret = (await params).secret;
  if (process.env.VERCEL_ENV !== "production" || process.env.DEMO_MODE === "true" || !matchesWebhookSecret(configured, secret))
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = payloadSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid payload" }, { status: 400 });
  const payload = parsed.data;
  if (!process.env.DIKONTAK_DEVICE_ID || payload.deviceId !== process.env.DIKONTAK_DEVICE_ID)
    return NextResponse.json({ error: "invalid device" }, { status: 403 });
  const status = payload.status === "failed" ? "FAILED" : payload.status === "sent" ? "SENT" : "DELIVERED";
  if (status !== "SENT") await applyDiagnosticEmailEvent(payload.id,z.uuid().safeParse(payload.reference_id).data,status,"WHATSAPP");
  if (realTransactionsEnabled()) await applyDeliveryEvent({
    provider: "dikontak", channel: "WHATSAPP", status, reference: payload.id,
    dispatchKey: z.uuid().safeParse(payload.reference_id).data,
  });
  return NextResponse.json({ ok: true });
}
