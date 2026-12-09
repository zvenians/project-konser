"use server";
import { z } from "zod";
import { redirect } from "next/navigation";
import { requireAdmin } from "@/lib/auth";
import { db } from "@/lib/db";
import { readinessChecks, readinessValidityDays } from "@/lib/readiness-policy";

export async function recordReadiness(form:FormData) {
  const user=await requireAdmin();
  const key=z.enum(Object.keys(readinessChecks) as [keyof typeof readinessChecks,...Array<keyof typeof readinessChecks>]).parse(form.get("key"));
  const evidence=z.string().trim().min(20).max(1000).parse(form.get("evidence"));
  const verified=form.get("verified")==="true";
  const validDays=readinessValidityDays(form.get("validDays") ?? undefined);
  if(verified && form.get("confirmed")!=="on") throw new Error("Konfirmasi bukti pengujian nyata diperlukan.");
  await db().begin(async tx=>{
    await tx`UPDATE production_readiness SET verified=${verified},evidence=${evidence},checked_by=${user.id},checked_at=now(),expires_at=now()+(${validDays} * interval '1 day') WHERE key=${key}`;
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${user.id},'READINESS_REVIEW',${key},${tx.json({verified,evidence,validDays})})`;
  });
  redirect("/admin/settings?readiness=1");
}
