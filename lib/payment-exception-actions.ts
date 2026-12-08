"use server";
import { z } from "zod";
import { redirect } from "next/navigation";
import { requireFinance } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";

export async function recordPaymentException(form:FormData) {
  const actor=await requireFinance();
  const input=z.object({sourceType:z.enum(["ORDER","DONATION"]),sourceId:z.uuid(),kind:z.enum(["UNDERPAID","OVERPAID","LATE","REFUND","REVIEW_STALE"]),reason:z.string().trim().min(12).max(1000),receivedAmount:z.coerce.number().int().min(0).max(1000000000)}).parse(Object.fromEntries(form));
  await db().begin(async tx=>{
    const [source]=input.sourceType==="ORDER"
      ? await tx`SELECT total AS amount FROM orders WHERE id=${input.sourceId} AND is_demo=${demoModeEnabled()} FOR UPDATE`
      : await tx`SELECT amount FROM donations WHERE id=${input.sourceId} AND is_demo=${demoModeEnabled()} FOR UPDATE`;
    if(!source)throw new Error("Transaksi tidak ditemukan.");
    const [record]=await tx`INSERT INTO payment_exceptions(source_type,source_id,kind,expected_amount,received_amount,reason,created_by)
      VALUES (${input.sourceType},${input.sourceId},${input.kind},${source.amount},${input.receivedAmount},${input.reason},${actor.id}) RETURNING id`;
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${actor.id},'OPEN_PAYMENT_EXCEPTION',${record.id},${tx.json({sourceId:input.sourceId,kind:input.kind})})`;
  });
  redirect("/admin/reconciliation");
}

export async function resolvePaymentException(form:FormData) {
  const actor=await requireFinance();
  const id=z.uuid().parse(form.get("id"));
  const resolution=z.string().trim().min(20).max(1000).parse(form.get("resolution"));
  if(form.get("confirmed")!=="on")throw new Error("Konfirmasi rekonsiliasi diperlukan.");
  await db().begin(async tx=>{
    const [row]=await tx`UPDATE payment_exceptions p SET status='RESOLVED',resolution=${resolution},resolved_by=${actor.id},resolved_at=now() WHERE p.id=${id} AND p.status='OPEN'
      AND ((p.source_type='ORDER' AND EXISTS(SELECT 1 FROM orders o WHERE o.id=p.source_id AND o.is_demo=${demoModeEnabled()})) OR (p.source_type='DONATION' AND EXISTS(SELECT 1 FROM donations d WHERE d.id=p.source_id AND d.is_demo=${demoModeEnabled()}))) RETURNING id`;
    if(!row)throw new Error("Kasus sudah berubah.");
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${actor.id},'RESOLVE_PAYMENT_EXCEPTION',${id},${tx.json({resolution,noMoneyTransferred:true})})`;
  });
  redirect("/admin/reconciliation");
}
