import { expireReservations } from "@/lib/orders";
import { NextResponse } from "next/server";
import {
  processDeliveryJobs,
  schedulePaymentMail,
} from "@/lib/delivery-worker";
import { matchesWebhookSecret } from "@/lib/delivery-events";
import { runEmailDiagnostic } from "@/lib/delivery-diagnostics";
import { diagnosticInput } from "@/lib/diagnostic-policy";
import { reconcileUatDeliveries } from "@/lib/uat-delivery-reconciliation";

export const maxDuration = 60;

async function run(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (
    !matchesWebhookSecret(
      secret,
      request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1] ?? null,
    )
  )
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (
    request.method === "POST" &&
    request.headers.get("content-type")?.includes("application/json")
  ) {
    const text = await request.text();
    if (text.length > 1000)
      return NextResponse.json({ error: "payload too large" }, { status: 413 });
    const parsed = diagnosticInput.safeParse(
      await Promise.resolve()
        .then(() => JSON.parse(text))
        .catch(() => null),
    );
    if (!parsed.success)
      return NextResponse.json(
        { error: "invalid diagnostic" },
        { status: 400 },
      );
    return runEmailDiagnostic(parsed.data);
  }
  const expired = await expireReservations(null, "delivery").catch(() => null);
  const remindersQueued = await schedulePaymentMail().catch(() => null);
  const result = await processDeliveryJobs(60);
  await reconcileUatDeliveries();
  return NextResponse.json(
    { ...result, expired, remindersQueued },
    { status: expired === null || remindersQueued === null ? 503 : 200 },
  );
}

export const GET = run;
export const POST = run;
