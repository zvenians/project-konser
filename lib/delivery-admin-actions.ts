"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { requireFinance } from "@/lib/auth";
import { db } from "@/lib/db";
import { realTransactionsEnabled } from "@/lib/providers";
import { retryDeliveryJob } from "@/lib/delivery-worker";
import { pageNumber } from "@/lib/admin-view";

const input = z.object({
  id: z.uuid(),
  dispatchKey: z.uuid(),
  reason: z.string().trim().min(10).max(500),
});

function finish(form: FormData, result: string): never {
  redirect(
    "/admin/deliveries?" +
      new URLSearchParams({
        q: String(form.get("q") ?? "").slice(0, 100),
        channel: ["EMAIL", "WHATSAPP"].includes(String(form.get("channel")))
          ? String(form.get("channel"))
          : "",
        status: [
          "PENDING",
          "PROCESSING",
          "SENT",
          "DELIVERED",
          "READ",
          "FAILED",
          "UNKNOWN",
          "SIMULATED",
          "CANCELLED",
        ].includes(String(form.get("status")))
          ? String(form.get("status"))
          : "",
        page: String(pageNumber(String(form.get("page")))),
        result,
      }),
  );
}

export async function retryDelivery(form: FormData) {
  const staff = await requireFinance();
  const parsed = input.safeParse(Object.fromEntries(form));
  if (!realTransactionsEnabled() || !parsed.success)
    finish(form, "unavailable");
  const { id, dispatchKey, reason } = parsed.data;
  const queued = await retryDeliveryJob(
    id,
    String(staff.id),
    reason,
    dispatchKey,
  );
  finish(form, queued ? "queued" : "unavailable");
}

export async function reconcileDelivery(form: FormData) {
  const staff = await requireFinance();
  const parsed = input
    .extend({
      outcome: z.enum(["SENT", "DELIVERED", "READ", "NOT_ACCEPTED"]),
      providerReference: z.string().trim().max(500),
    })
    .safeParse(Object.fromEntries(form));
  if (!realTransactionsEnabled() || !parsed.success)
    finish(form, "unavailable");
  const { id, dispatchKey, reason, outcome, providerReference } = parsed.data;
  if (outcome !== "NOT_ACCEPTED" && !providerReference)
    finish(form, "unavailable");
  const changed = await db().begin(async (tx) => {
    const [actor] =
      await tx`SELECT id FROM users WHERE id=${staff.id} AND role IN ('ADMIN','FINANCE') AND is_demo=false FOR SHARE`;
    if (!actor) return false;
    const [job] =
      await tx`SELECT j.* FROM delivery_jobs j WHERE j.id=${id} AND j.dispatch_key=${dispatchKey}::uuid
      AND (j.status='UNKNOWN' OR (j.status='SENT' AND ${outcome} IN ('DELIVERED','READ')) OR (j.status='DELIVERED' AND ${outcome}='READ'))
      AND (EXISTS (SELECT 1 FROM orders o WHERE o.id=j.order_id AND o.is_demo=false)
        OR EXISTS (SELECT 1 FROM donations d WHERE d.id=j.donation_id AND d.is_demo=false)) FOR UPDATE`;
    if (!job) return false;
    if (outcome === "NOT_ACCEPTED" && job.provider_reference) return false;
    if (
      job.provider_reference &&
      providerReference &&
      job.provider_reference !== providerReference
    )
      return false;
    const status = outcome === "NOT_ACCEPTED" ? "FAILED" : outcome;
    await tx`UPDATE delivery_jobs SET status=${status},
      failure_class=${outcome === "NOT_ACCEPTED" ? "PERMANENT" : null},
      provider_reference=coalesce(nullif(${providerReference},''),provider_reference),
      payload=CASE WHEN right(kind,4)='_OTP' THEN '{}'::jsonb ELSE payload END,
      last_error=${outcome === "NOT_ACCEPTED" ? "Provider non-acceptance confirmed by staff; manual retry required." : null},
      attempt_lease=NULL,updated_at=now() WHERE id=${id}`;
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details)
      VALUES (${staff.id},'RECONCILE_DELIVERY',${id},${tx.json({
        reason,
        outcome,
        previousStatus: job.status,
        dispatchKey,
        provider: job.provider_name,
        previousProviderReference: job.provider_reference,
        providerReference: providerReference || job.provider_reference,
      })})`;
    return true;
  });
  finish(form, changed ? "reconciled" : "unavailable");
}
