"use server";

import { revalidatePath } from "next/cache";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { serverLog } from "@/lib/logger";
import { checkinWindowInput, type CheckinWindowResult } from "@/lib/checkin-window";

export async function saveCheckinWindow(
  _state: CheckinWindowResult,
  form: FormData,
): Promise<CheckinWindowResult> {
  try {
    const actor = await currentUser();
    if (actor?.role !== "ADMIN") return { code: "forbidden" };
    const parsed = checkinWindowInput.safeParse({
      eventId: form.get("eventId"), opensAt: form.get("opensAt"), closesAt: form.get("closesAt"),
    });
    if (!parsed.success) return { code: parsed.error.issues.some((issue) => issue.message === "invalidOrder") ? "invalidOrder" : "invalidDate" };
    const { eventId, opensAt, closesAt } = parsed.data;
    const demo = demoModeEnabled();
    const code = await db().begin(async (tx) => {
      const [admin] = await tx`SELECT id FROM users WHERE id=${actor.id} AND role='ADMIN' AND is_demo=${demo} FOR SHARE`;
      if (!admin) return "forbidden" as const;
      const [event] = await tx`SELECT checkin_opens_at,checkin_closes_at FROM events WHERE id=${eventId} FOR UPDATE`;
      if (!event) return "missing" as const;
      await tx`UPDATE events SET checkin_opens_at=${opensAt},checkin_closes_at=${closesAt} WHERE id=${eventId}`;
      await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details)
        VALUES (${actor.id},'SET_CHECKIN_WINDOW',${eventId},${tx.json({
          before: { opensAt: event.checkin_opens_at, closesAt: event.checkin_closes_at },
          after: { opensAt, closesAt }, timezone: "Asia/Jakarta",
        })})`;
      return "saved" as const;
    });
    if (code === "saved") revalidatePath("/admin/check-in");
    return { code };
  } catch {
    serverLog("error", "checkin_window_save_failed", {});
    return { code: "unexpected" };
  }
}
