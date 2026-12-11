import "server-only";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { db } from "@/lib/db";
import { productionProviders, ProviderSendError } from "@/lib/providers";
import { matchesWebhookSecret, readDeliveryEvents } from "@/lib/delivery-events";
import { reserveBrevoAttempt } from "@/lib/brevo-quota";
import { uatRecipientAllowed } from "@/lib/uat-policy";

const base = { channel:z.enum(["EMAIL","WHATSAPP"]),reference:z.uuid(),recipient:z.string().max(254) };
const input = z.discriminatedUnion("channel",[
  z.object({...base,channel:z.literal("WHATSAPP"),template:z.enum(["symphony_otp","symphony_order_delivery","symphony_ticket_resend","symphony_livestream","symphony_donation"]),variables:z.array(z.string().max(2000)).max(4)}).strict(),
  z.object({...base,channel:z.literal("EMAIL"),subject:z.string().max(200),html:z.string().max(100_000),attachments:z.array(z.object({name:z.string().regex(/^[\w .-]+\.pdf$/),content:z.string().max(2_000_000)}).strict()).max(10).optional()}).strict(),
]);
export function relayAuthorized(request: Request) {
  return process.env.VERCEL_ENV === "production" && process.env.UAT_MODE !== "true" && process.env.DEMO_MODE !== "true" &&
    matchesWebhookSecret(process.env.UAT_DELIVERY_SECRET,request.headers.get("authorization")?.replace(/^Bearer /,"") ?? null);
}
export async function applyUatRelayStatus(reference:string,status:"SENT"|"DELIVERED"|"READ"|"FAILED",dispatchKey?:string) {
  await db()`UPDATE uat_delivery_dispatches SET status=${status},provider_reference=coalesce(provider_reference,${reference}),updated_at=now()
    WHERE (${dispatchKey ?? null}::uuid IS NULL OR id=${dispatchKey ?? null}::uuid)
    AND (provider_reference=${reference} OR (provider_reference IS NULL AND id=${dispatchKey ?? null}::uuid))
    AND (status IN ('PROCESSING','SENT','UNKNOWN') OR (status='FAILED' AND ${status} IN ('DELIVERED','READ')) OR (status='DELIVERED' AND ${status}='READ'))`;
}
export async function sendUatDelivery(request:Request) {
  if (!relayAuthorized(request)) return Response.json({error:"unauthorized"},{status:401});
  if (Number(request.headers.get("content-length") ?? 0)>3_000_000) return Response.json({error:"payload too large"},{status:413});
  const body=await request.text();
  if (body.length>3_000_000) return Response.json({error:"payload too large"},{status:413});
  const parsed=input.safeParse(await Promise.resolve().then(()=>JSON.parse(body)).catch(()=>null));
  if (!parsed.success || !uatRecipientAllowed(parsed.data.channel,parsed.data.recipient)) return Response.json({error:"test recipient only"},{status:400});
  const payload=parsed.data;
  const digest=createHmac("sha256",process.env.UAT_DELIVERY_SECRET!).update(JSON.stringify(payload)).digest("hex");
  const claimed=await db().begin(async tx=>{
    await tx`SELECT pg_advisory_xact_lock(hashtext('sof-uat-delivery-relay'))`;
    const [existing]=await tx`SELECT * FROM uat_delivery_dispatches WHERE id=${payload.reference}`;
    if(existing) return {send:false,row:existing.payload_hash===digest ? existing:null,conflict:existing.payload_hash!==digest};
    const [quota]=await tx`SELECT count(*)::int AS used FROM uat_delivery_dispatches WHERE channel=${payload.channel} AND created_at>now()-interval '24 hours'`;
    if(quota.used>=20) return {send:false,row:null};
    if(payload.channel==='EMAIL' && await reserveBrevoAttempt(tx,payload.reference,/kode|otp|code/i.test(payload.subject))) return {send:false,row:null};
    const [row]=await tx`INSERT INTO uat_delivery_dispatches(id,channel,payload_hash) VALUES (${payload.reference},${payload.channel},${digest}) RETURNING *`;
    return {send:true,row};
  });
  if('conflict' in claimed && claimed.conflict) return Response.json({error:"dispatch payload conflict; reconcile before retry"},{status:409});
  if(!claimed.row) return Response.json({error:"test quota reached"},{status:429});
  if(claimed.send) {
    try {
      const sent=payload.channel==='EMAIL' ? await productionProviders.email.send({...payload,subject:`[UAT] ${payload.subject}`})
        : await productionProviders.notification.sendTemplate({...payload,variables:payload.template==='symphony_otp' ? payload.variables : payload.variables.map((v,index)=>index===0 ? `UAT-TEST ${v}`:v)});
      await db()`UPDATE uat_delivery_dispatches SET status=CASE WHEN status='PROCESSING' THEN 'SENT' ELSE status END,provider_reference=${sent.reference},updated_at=now() WHERE id=${payload.reference}`;
      for(const event of await readDeliveryEvents(payload.channel==='EMAIL'?'brevo':'dikontak',payload.channel,sent.reference)) await applyUatRelayStatus(sent.reference,event.status,event.dispatchKey);
    } catch(error) {
      await db()`UPDATE uat_delivery_dispatches SET status=${error instanceof ProviderSendError && !error.uncertain ? 'FAILED':'UNKNOWN'},updated_at=now() WHERE id=${payload.reference} AND status='PROCESSING'`;
    }
  }
  const [row]=await db()`SELECT status,provider_reference AS reference FROM uat_delivery_dispatches WHERE id=${payload.reference}`;
  return Response.json(row,{headers:{'cache-control':'private, no-store'}});
}
