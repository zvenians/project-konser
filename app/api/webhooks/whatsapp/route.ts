import { createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";

export async function GET(request: Request) {
  if(process.env.NOTIFICATION_PROVIDER!=="meta")return NextResponse.json({error:"disabled"},{status:503});
  const url = new URL(request.url);
  const token = process.env.WHATSAPP_VERIFY_TOKEN;
  if (
    token &&
    url.searchParams.get("hub.mode") === "subscribe" &&
    url.searchParams.get("hub.verify_token") === token
  ) {
    return new Response(url.searchParams.get("hub.challenge") ?? "", {
      headers: { "content-type": "text/plain" },
    });
  }
  return NextResponse.json({ error: "Unauthorized" }, { status: 403 });
}

export async function POST(request: Request) {
  if(process.env.NOTIFICATION_PROVIDER!=="meta")return NextResponse.json({error:"disabled"},{status:503});
  const secret = process.env.WHATSAPP_APP_SECRET;
  if (!secret)
    return NextResponse.json({ error: "Not configured" }, { status: 503 });
  const body = Buffer.from(await request.arrayBuffer());
  if(body.length>32000)return NextResponse.json({error:"payload too large"},{status:413});
  if (body.length > 1_000_000)
    return NextResponse.json({ error: "Too large" }, { status: 413 });
  const signature = request.headers.get("x-hub-signature-256") ?? "";
  const expected = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  if (
    signature.length !== expected.length ||
    !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
  )
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const entries =
    (
      payload as {
        entry?: Array<{
          changes?: Array<{
            value?: { statuses?: Array<{ id?: string; status?: string }> };
          }>;
        }>;
      }
    )?.entry ?? [];
  for (const entry of entries)
    for (const change of entry.changes ?? [])
      for (const status of change.value?.statuses ?? []) {
        if (!status.id) continue;
        if (status.status === "delivered")
          await db()`UPDATE notification_outbox n SET status='DELIVERED',delivered_at=coalesce(delivered_at,now()) WHERE provider_id=${status.id} AND status='SENT' AND EXISTS(SELECT 1 FROM orders o WHERE o.id=n.order_id AND o.is_demo=false)`;
        if (status.status === "read")
          await db()`UPDATE notification_outbox n SET status='READ',delivered_at=coalesce(delivered_at,now()),read_at=coalesce(read_at,now()) WHERE provider_id=${status.id} AND status IN ('SENT','DELIVERED') AND EXISTS(SELECT 1 FROM orders o WHERE o.id=n.order_id AND o.is_demo=false)`;
        if (status.status === "failed")
          await db()`UPDATE notification_outbox n SET status='FAILED',last_error='Provider reported delivery failure' WHERE provider_id=${status.id} AND status='SENT' AND EXISTS(SELECT 1 FROM orders o WHERE o.id=n.order_id AND o.is_demo=false)`;
      }
  return NextResponse.json({ ok: true });
}
