import { NextResponse } from "next/server";
import { processDeliveryJobs } from "@/lib/delivery-worker";
import { matchesWebhookSecret } from "@/lib/delivery-events";
import { runEmailDiagnostic } from "@/lib/delivery-diagnostics";
import { z } from "zod";

export const maxDuration = 60;

async function run(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!matchesWebhookSecret(secret,request.headers.get("authorization")?.replace(/^Bearer /,"") || null))
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (request.method === "POST" && request.headers.get("content-type")?.includes("application/json")) {
    const text = await request.text();
    if (text.length > 1000) return NextResponse.json({ error: "payload too large" }, { status: 413 });
    const parsed = z.object({ diagnostic: z.enum(["EMAIL","WHATSAPP"]), id: z.uuid(), kind: z.enum(["OTP","PDF"]) }).strict()
      .safeParse(await Promise.resolve().then(() => JSON.parse(text)).catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: "invalid diagnostic" }, { status: 400 });
    return runEmailDiagnostic(parsed.data);
  }
  return NextResponse.json(await processDeliveryJobs(60));
}

export const GET = run;
export const POST = run;
