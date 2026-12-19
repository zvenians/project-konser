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
  const expired = await expireReservations(null, "daily");
  const notifications = await processNotifications();
  return NextResponse.json({ ok: true, expired, notifications });
}
