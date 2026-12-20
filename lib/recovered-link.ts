"use server";
import { requireAdmin } from "@/lib/auth";
import { db } from "@/lib/db";
import { tokenDigest, newGuestToken, normalizePhone } from "@/lib/guest";
import { z } from "zod";
export async function recoverTracking(id: string, verifiedContact?: string) {
  const admin = await requireAdmin();
  if (!z.uuid().safeParse(id).success) return null;
  return db().begin(async (tx) => {
    const [target] =
      await tx`SELECT source_type,source_id FROM payment_exceptions WHERE id=${id}`;
    if (!target) return null;
    const [source] =
      await tx`SELECT id FROM ${tx(target.source_type === "ORDER" ? "orders" : "donations")} WHERE id=${target.source_id} AND is_demo=${admin.is_demo} FOR UPDATE`;
    if (!source) return null;
    const [p] =
      await tx`SELECT source_type,source_id FROM payment_exceptions WHERE id=${id} AND kind='LATE' AND status='OPEN' AND (source_type='ORDER' OR reopened_at>now()-interval '24 hours') FOR UPDATE`;
    if (!p || p.source_id !== source.id) return null;
    const token = newGuestToken(),
      order = p.source_type === "ORDER";
    if (order) {
      const [buyer] =
        await tx`SELECT buyer_phone,buyer_email FROM orders WHERE id=${p.source_id} AND is_demo=${admin.is_demo} FOR UPDATE`;
      if (
        !buyer ||
        typeof verifiedContact !== "string" ||
        !verifiedContact.trim()
      )
        return null;
      try {
        if (
          verifiedContact.trim().toLowerCase() !==
            buyer.buyer_email?.toLowerCase() &&
          normalizePhone(verifiedContact) !== buyer.buyer_phone
        )
          return null;
      } catch {
        return null;
      }
    }
    const [changed] =
      await tx`UPDATE ${tx(order ? "orders" : "donations")} SET guest_token_hash=${tokenDigest(token)},guest_access_expires_at=now()+interval '7 days',guest_access_revoked_at=NULL
     WHERE id=${p.source_id} AND is_demo=${admin.is_demo} AND (status IN ('PENDING','PAYMENT_REVIEW','PAYMENT_REJECTED') OR (${order} AND status='EXPIRED'))
     AND (guest_access_expires_at IS NULL OR guest_access_expires_at<=now() OR guest_access_revoked_at IS NOT NULL OR guest_token_hash IS NULL) RETURNING id`;
    if (!changed) return null;
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES(${admin.id},'REISSUE_TRACKING_LINK',${changed.id},${tx.json({ caseId: id, identityVerified: true })})`;
    return (
      (order ? "/orders/" : "/donations/") + changed.id + "?access=" + token
    );
  });
}
