"use server";
import { requireAdmin } from "@/lib/auth";
import { db } from "@/lib/db";
import { tokenDigest, newGuestToken } from "@/lib/guest";
import { z } from "zod";
export async function recoverTracking(id: string) {
  const admin = await requireAdmin();
  if (!z.uuid().safeParse(id).success) return null;
  return db().begin(async (tx) => {
    const [p] =
      await tx`SELECT source_type,source_id FROM payment_exceptions WHERE id=${id} AND kind='LATE' AND status='OPEN' AND reopened_at>now()-interval '24 hours' FOR UPDATE`;
    if (!p) return null;
    const token = newGuestToken(),
      order = p.source_type === "ORDER";
    const [changed] =
      await tx`UPDATE ${tx(order ? "orders" : "donations")} SET guest_token_hash=${tokenDigest(token)},guest_access_expires_at=now()+interval '7 days',guest_access_revoked_at=NULL
     WHERE id=${p.source_id} AND is_demo=${admin.is_demo} AND status IN ('PENDING','PAYMENT_REVIEW','PAYMENT_REJECTED') AND expires_at>now()
     AND (guest_access_expires_at<=now() OR guest_access_revoked_at IS NOT NULL OR guest_token_hash IS NULL) RETURNING id`;
    if (!changed) return null;
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES(${admin.id},'REISSUE_TRACKING_LINK',${changed.id},${tx.json({ caseId: id })})`;
    return (
      (order ? "/orders/" : "/donations/") + changed.id + "?access=" + token
    );
  });
}
