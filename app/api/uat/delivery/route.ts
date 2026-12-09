import { sendUatDelivery, relayAuthorized } from "@/lib/uat-delivery-relay";
import { db } from "@/lib/db";
import {
  brevoQuotaSummary,
  BREVO_DAILY_LIMIT,
  BREVO_OTP_RESERVE,
} from "@/lib/brevo-quota";
import { z } from "zod";
export const maxDuration = 60;
export const POST = sendUatDelivery;
export async function GET(request: Request) {
  if (!relayAuthorized(request))
    return Response.json({ error: "unauthorized" }, { status: 401 });
  if (new URL(request.url).searchParams.get("quota") === "1") {
    const [brevo, channels] = await Promise.all([
      brevoQuotaSummary(),
      db()`SELECT channel,count(*)::int AS used FROM uat_delivery_dispatches WHERE created_at>now()-interval '24 hours' GROUP BY channel`,
    ]);
    return Response.json(
      {
        limit: BREVO_DAILY_LIMIT,
        used: brevo.used,
        remaining: Math.max(0, BREVO_DAILY_LIMIT - brevo.used),
        otpReserve: BREVO_OTP_RESERVE,
        uatLimit: 20,
        emailUsed: channels.find((row) => row.channel === "EMAIL")?.used ?? 0,
        whatsappUsed:
          channels.find((row) => row.channel === "WHATSAPP")?.used ?? 0,
        source: "dispatch-ledger",
        observedAt: new Date().toISOString(),
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  }
  const ids = z
    .array(z.uuid())
    .max(40)
    .safeParse(new URL(request.url).searchParams.getAll("id"));
  if (!ids.success || !ids.data.length)
    return Response.json({ error: "invalid ids" }, { status: 400 });
  const rows =
    await db()`SELECT id,channel,status,provider_reference AS reference FROM uat_delivery_dispatches WHERE id IN ${db()(ids.data)}`;
  return Response.json(
    { rows },
    { headers: { "cache-control": "private, no-store" } },
  );
}
