import { recordCronRun } from "@/lib/delivery-monitor";
import { NextResponse } from "next/server";
import { matchesWebhookSecret } from "@/lib/delivery-events";
import { expireReservations } from "@/lib/orders";
import { processNotifications } from "@/lib/notifications";

export async function GET(request: Request) {
  if (
    !matchesWebhookSecret(
      process.env.CRON_SECRET,
      request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1] ?? null,
    )
  )
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const started = Date.now();
  const disabled = false;
  let response: Response;
  try {
    const expired = await expireReservations(null, "daily");
    const notifications = await processNotifications();
    response = NextResponse.json({ ok: true, expired, notifications });
  } catch {
    response = NextResponse.json(
      { error: "Recovery unavailable" },
      { status: 503 },
    );
  }
  try {
    await recordCronRun("expire", {
      status: response.status,
      disabled,
      durationMs: Math.max(0, Date.now() - started),
    });
  } catch {
    console.error("recovery.monitor_unavailable");
  }
  return response;
}
