import { z } from "zod";
import { db } from "@/lib/db";
import { notificationAccess, notificationFeed } from "@/lib/ops-notifications";
import { consumeRateLimit } from "@/lib/security-rate-limit";

const id = z.string().regex(/^\d{1,18}$/);
const noStore = { "cache-control": "private, no-store" };
export async function GET(request: Request) {
  try {
    const before = new URL(request.url).searchParams.get("before") ?? undefined;
    if (before && !id.safeParse(before).success)
      return Response.json({ error: "INVALID_INPUT" }, { status: 400 });
    return Response.json(await notificationFeed(before), { headers: noStore });
  } catch (error) {
    const denied = error instanceof Error && error.message === "FORBIDDEN";
    return Response.json(
      { error: denied ? "FORBIDDEN" : "UNAVAILABLE" },
      { status: denied ? 403 : 503 },
    );
  }
}
export async function POST(request: Request) {
  try {
    if (
      request.headers.get("origin") !== new URL(request.url).origin ||
      Number(request.headers.get("content-length") ?? 0) > 2048
    )
      return Response.json({ error: "FORBIDDEN" }, { status: 403 });
    const { user, capabilities } = await notificationAccess();
    if (
      !(await consumeRateLimit({
        scope: "notification-read",
        keys: [user.id],
        limit: 60,
        windowSeconds: 60,
      }))
    )
      return Response.json({ error: "RATE_LIMITED" }, { status: 429 });
    const input = z
      .object({ ids: z.array(id).min(1).max(30) })
      .strict()
      .parse(await request.json());
    const sql = db();
    await sql`INSERT INTO ops_notification_reads(user_id,notification_id)
      SELECT ${user.id},n.id FROM ops_notifications n WHERE n.id IN ${sql(input.ids)}
      AND n.capability IN ${sql(capabilities)} ON CONFLICT DO NOTHING`;
    return Response.json({ ok: true }, { headers: noStore });
  } catch {
    return Response.json({ error: "REQUEST_FAILED" }, { status: 400 });
  }
}
