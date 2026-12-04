import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";

const payloadSchema = z.object({
  id: z.string().min(1).max(250),
  deviceId: z.string().min(1).max(250),
  status: z.enum(["sent", "delivered", "read", "failed"]),
  note: z.string().max(1000).optional(),
});

export async function POST(request: Request, { params }: { params: Promise<{ secret: string }> }) {
  const configured = process.env.DIKONTAK_WEBHOOK_SECRET;
  const secret = (await params).secret;
  if (!configured || configured.length < 32 || !timingSafeEqual(createHash("sha256").update(secret).digest(), createHash("sha256").update(configured).digest()))
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = payloadSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid payload" }, { status: 400 });
  const payload = parsed.data;
  if (!process.env.DIKONTAK_DEVICE_ID || payload.deviceId !== process.env.DIKONTAK_DEVICE_ID)
    return NextResponse.json({ error: "invalid device" }, { status: 403 });
  const status = ["delivered", "read"].includes(payload.status) ? "DELIVERED" : payload.status.toUpperCase();
  await db()`UPDATE delivery_jobs j SET status=${status},last_error=${payload.status === "failed" ? payload.note || "Provider delivery failed" : null},updated_at=now()
    FROM orders o WHERE j.order_id=o.id AND o.is_demo=false AND j.channel='WHATSAPP' AND j.provider_reference=${payload.id}
    AND (j.status='SENT' OR (j.status='FAILED' AND ${status}='DELIVERED'))`;
  return NextResponse.json({ ok: true });
}
