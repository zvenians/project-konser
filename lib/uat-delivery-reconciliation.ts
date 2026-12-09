import "server-only";
import { isUatMode } from "@/lib/uat-policy";
import { db } from "@/lib/db";
import { applyDeliveryEvent } from "@/lib/delivery-events";
export async function reconcileUatDeliveries() {
  if (!isUatMode() || !process.env.UAT_DELIVERY_SECRET) return;
  const [cursor]=await db()`SELECT value->>'lastId' AS last_id FROM site_settings WHERE key='uat_delivery_poll_cursor'`;
  const lastId=typeof cursor?.last_id === 'string' && /^[a-f0-9-]{36}$/i.test(cursor.last_id) ? cursor.last_id : null;
  const select=async(after:string|null)=>db()`SELECT id,dispatch_key FROM delivery_jobs WHERE status IN ('SENT','UNKNOWN','PROCESSING','DELIVERED')
    AND created_at>now()-interval '7 days' AND (${after}::uuid IS NULL OR id>${after}::uuid) ORDER BY id LIMIT 40`;
  let jobs=await select(lastId);
  if(!jobs.length && lastId) jobs=await select(null);
  if(!jobs.length) return;
  const query=new URLSearchParams();for(const job of jobs) query.append('id',job.dispatch_key);
  const response=await fetch('https://symphonyoffaith.online/api/uat/delivery?'+query,{
    headers:{authorization:`Bearer ${process.env.UAT_DELIVERY_SECRET}`},redirect:'error',signal:AbortSignal.timeout(10_000),cache:'no-store',
  });
  if(!response.ok) throw new Error('UAT delivery reconciliation unavailable');
  const result=await response.json();
  for(const row of result.rows ?? []) if(row.reference && ['SENT','DELIVERED','READ','FAILED'].includes(row.status))
    await applyDeliveryEvent({provider:row.channel==='EMAIL'?'brevo':'dikontak',channel:row.channel,status:row.status,reference:row.reference,dispatchKey:row.id,permanent:row.status==='FAILED'});
  await db()`INSERT INTO site_settings(key,value) VALUES ('uat_delivery_poll_cursor',${db().json({lastId:jobs[jobs.length-1].id})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
}
