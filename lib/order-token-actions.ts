"use server";

import { z } from "zod";
import { requireAdmin } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";

export async function revokeGuestAccess(form: FormData) {
  const admin = await requireAdmin();
  const { id, scope, reason } = z
    .object({
      id: z.uuid(),
      scope: z.enum(["ORDER", "DONATION"]),
      reason: z.string().trim().min(1).max(500),
    })
    .parse({
      id: form.get("id"),
      scope: form.get("scope"),
      reason: form.get("reason"),
    });
  const demo = demoModeEnabled();
  await db().begin(async (tx) => {
    const [actor] = await tx`SELECT id FROM users WHERE id=${admin.id}
      AND role='ADMIN' AND is_demo=${demo} FOR UPDATE`;
    if (!actor) throw new Error("Akses ditolak.");
    const [record] =
      scope === "ORDER"
        ? await tx`UPDATE orders SET guest_access_revoked_at=now()
          WHERE id=${id} AND is_demo=${demo} AND guest_access_revoked_at IS NULL RETURNING id`
        : await tx`UPDATE donations SET guest_access_revoked_at=now()
          WHERE id=${id} AND is_demo=${demo} AND guest_access_revoked_at IS NULL RETURNING id`;
    if (!record) return;
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details)
      VALUES (${admin.id},'REVOKE_GUEST_ACCESS',${id},${tx.json({ scope, reason, is_demo: demo })})`;
  });
}
