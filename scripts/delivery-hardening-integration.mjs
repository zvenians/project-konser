import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import postgres from "postgres";

const target = new URL(process.env.DATABASE_URL);
assert.equal(target.hostname,"127.0.0.1");
assert.equal(target.pathname,"/sof_delivery_test");
const sql = postgres(target.href,{max:10,onnotice:()=>{}});
if (process.argv.includes("--bootstrap")) {
  for (const name of (await readdir(new URL("../db/migrations/",import.meta.url))).sort()) {
    if (!/^\d+.*\.sql$/.test(name)) continue;
    const body = (await readFile(new URL("../db/migrations/"+name,import.meta.url),"utf8")).trim()
      .replace(/^BEGIN;\s*/i, "").replace(/\s*COMMIT;$/i, "");
    await sql.begin(tx => tx.unsafe(body));
  }
}
const require = createRequire(import.meta.url);
const nextHeaders = pathToFileURL(require.resolve("next/headers")).href;
registerHooks({resolve(specifier,context,nextResolve) {
  if (specifier === "server-only") return {url:"data:text/javascript,export {}",shortCircuit:true};
  if (specifier === "@/lib/auth") return {url:"data:text/javascript,export async function requireFinance(){if(!globalThis.deliveryActor)throw Error('Unauthorized');return globalThis.deliveryActor}",shortCircuit:true};
  if (specifier === "next/navigation") return {url:"data:text/javascript,export function redirect(url){throw Error('REDIRECT:'+url)}",shortCircuit:true};
  if (specifier === "next/headers") return nextResolve(nextHeaders,context);
  if (specifier.startsWith("@/")) return nextResolve(new URL("../"+specifier.slice(2)+".ts",import.meta.url).href,context);
  return nextResolve(specifier,context);
}});
Object.assign(process.env,{
  REAL_TRANSACTIONS_ENABLED:"true",VERCEL_ENV:"production",DEMO_MODE:"false",
  EMAIL_PROVIDER:"brevo",BREVO_API_KEY:"dummy",BREVO_SENDER_EMAIL:"test@example.test",
  NEXT_PUBLIC_APP_URL:"https://delivery.example.test",
});
globalThis.fetch = async () => {throw Error("Real network transport forbidden in delivery integration");};
const {db} = await import("../lib/db.ts");
const {createProviderRegistry,ProviderSendError} = await import("../lib/providers.ts");
const {processDeliveryJobs,retryDeliveryJob,classifyDeliveryFailure} = await import("../lib/delivery-worker.ts");
const {applyDeliveryEvent: applyEvent,recordDeliveryEvent: recordEvent,readDeliveryEvents,replayDeliveryEvents} = await import("../lib/delivery-events.ts");
const inboxReferences = new Set();
const applyDeliveryEvent = async event => {inboxReferences.add(event.reference);await applyEvent(event);};
const recordDeliveryEvent = async event => {inboxReferences.add(event.reference);await recordEvent(event);};
const {reconcileDelivery,retryDelivery} = await import("../lib/delivery-admin-actions.ts");
const {applyDiagnosticEmailEvent} = await import("../lib/delivery-diagnostics.ts");
const {brevoQuotaSummary,reserveBrevoAttempt} = await import("../lib/brevo-quota.ts");
const migration = await readFile(new URL("../db/migrations/028-delivery-reconciliation.sql",import.meta.url),"utf8");
const inboxMigration = await readFile(new URL("../db/migrations/033-delivery-event-inbox.sql",import.meta.url),"utf8");
const readMigration = await readFile(new URL("../db/migrations/035-read-delivery-status.sql",import.meta.url),"utf8");
const diagnosticIds = [];
let orderId,staffId,customerId;
let mode = "ok", active = 0, peak = 0;
const sends = [];
const providers = createProviderRegistry(process.env,async (_url,init) => {
  const body = JSON.parse(init.body);
  const dispatchKey = body.headers.IdempotencyKey;
  sends.push(dispatchKey);
  active++;peak=Math.max(peak,active);
  try {
    await new Promise(resolve=>setTimeout(resolve,2));
    if (mode === "throw") throw Error("simulated timeout");
    if (mode === "429" || mode === "400") return Response.json({}, {status:Number(mode)});
    if (mode === "receipt") await applyDeliveryEvent({provider:"brevo",channel:"EMAIL",status:"DELIVERED",reference:"ref-"+dispatchKey,dispatchKey});
    return Response.json({messageId:"ref-"+dispatchKey});
  } finally {active--;}
});
const job = async (overrides={}) => {
  const [row] = await sql`INSERT INTO delivery_jobs(order_id,channel,kind,recipient)
    VALUES (${orderId},'EMAIL','ORDER_FULFILLMENT',${randomUUID()+"@example.test"}) RETURNING *`;
  if (Object.keys(overrides).length) await sql`UPDATE delivery_jobs SET ${sql(overrides)} WHERE id=${row.id}`;
  return (await sql`SELECT * FROM delivery_jobs WHERE id=${row.id}`)[0];
};
const state = async id => (await sql`SELECT * FROM delivery_jobs WHERE id=${id}`)[0];
const work = id => processDeliveryJobs(1,{jobId:id},providers);
const form = (row,extra={}) => {
  const data=new FormData();
  for (const [key,value] of Object.entries({id:row.id,dispatchKey:row.dispatch_key,reason:"Provider dashboard evidence checked",...extra})) data.set(key,value);
  return data;
};
const action = async (fn,data,result) => assert.rejects(fn(data),new RegExp("REDIRECT:.*result="+result));
try {
  const [order] = await sql`INSERT INTO orders(idempotency_key,status,total,expires_at,buyer_name,buyer_email)
    VALUES (${randomUUID()},'CONFIRMED',50000,now(),'Worker test','worker@example.test') RETURNING id`;
  orderId=order.id;
  const [event] = await sql`SELECT id FROM events LIMIT 1`;
  await sql`INSERT INTO order_items(order_id,class_id,quantity,unit_price,email_only)
   SELECT ${orderId},id,1,price,true FROM ticket_classes WHERE event_id=${event.id} AND mode='LIVESTREAM' LIMIT 1`;
  await sql`INSERT INTO stream_entitlements(event_id,order_id,active) VALUES (${event.id},${orderId},true)`;
  const [staff] = await sql`INSERT INTO users(name,email,password_hash,role) VALUES ('Finance test',${randomUUID()+"@example.test"},'unused','FINANCE') RETURNING id`;
  staffId=staff.id;
  const [customer] = await sql`INSERT INTO users(name,email,password_hash,role) VALUES ('Customer test',${randomUUID()+"@example.test"},'unused','CUSTOMER') RETURNING id`;
  customerId=customer.id;
  globalThis.deliveryActor={id:staffId};

  for (const [status,expected] of [[400,"PERMANENT"],[401,"PERMANENT"],[422,"PERMANENT"],[429,"TEMPORARY"],[408,"UNKNOWN"],[409,"UNKNOWN"],[500,"UNKNOWN"]])
    assert.equal(classifyDeliveryFailure(new ProviderSendError("test",status),true),expected);
  assert.equal(classifyDeliveryFailure(Error("private blob URL"),false),"TEMPORARY");
  assert.equal(classifyDeliveryFailure(Error("unknown transport"),true),"UNKNOWN");
  assert.equal(classifyDeliveryFailure(Error("persist failed"),true,true),"UNKNOWN");

  // Rerunnable migration preserves definite historical failures and holds ambiguity.
  const history=[];
  for (const [last_error,expected] of [["Brevo tidak mengonfirmasi pengiriman (HTTP 400).","PERMANENT"],["Brevo tidak mengonfirmasi pengiriman (HTTP 429).","TEMPORARY"],["Provider reported delivery failure","PERMANENT"],["Unclassified old submission","UNKNOWN"]]) {
    const row=await job({status:"FAILED",attempts:5,submission_started_at:new Date(),last_error});
    history.push([row,expected]);
  }
  await sql.unsafe(migration);await sql.unsafe(migration);
  for (const [row,expected] of history) {
    const current=await state(row.id);
    assert.equal(current.failure_class,expected);
    assert.equal(current.status,expected==="UNKNOWN"?"UNKNOWN":"FAILED");
  }

  const permanent=await job();mode="400";await work(permanent.id);
  assert.equal((await state(permanent.id)).failure_class,"PERMANENT");
  const before=sends.length;await work(permanent.id);assert.equal(sends.length,before);
  assert.equal(await retryDeliveryJob(permanent.id,customerId,"Corrected provider configuration",permanent.dispatch_key),false);
  assert.equal(await retryDeliveryJob(permanent.id,staffId,"",permanent.dispatch_key),false);
  await action(retryDelivery,form(await state(permanent.id)),"queued");
  assert.equal(await retryDeliveryJob(permanent.id,staffId,"Corrected provider configuration",permanent.dispatch_key),false);
  const queued=await state(permanent.id);
  assert.ok(queued.next_attempt_at.getTime()>Date.now()+290_000);
  assert.equal(queued.manual_retry_count,1);
  assert.equal((await sql`SELECT count(*)::int AS n FROM audit_logs WHERE resource_id=${permanent.id} AND action='RETRY_DELIVERY'`)[0].n,1);
  await sql`UPDATE delivery_jobs SET status='FAILED',failure_class='PERMANENT',manual_retry_count=3 WHERE id=${permanent.id}`;
  assert.equal(await retryDeliveryJob(permanent.id,staffId,"Corrected provider configuration",queued.dispatch_key),false);

  const temporary=await job();mode="429";await work(temporary.id);
  assert.equal((await state(temporary.id)).failure_class,"TEMPORARY");
  await sql`UPDATE delivery_jobs SET next_attempt_at=now()-interval '1 second' WHERE id=${temporary.id}`;
  mode="ok";await work(temporary.id);assert.equal((await state(temporary.id)).status,"SENT");
  assert.notEqual((await state(temporary.id)).dispatch_key,temporary.dispatch_key);
  await action(retryDelivery,form(await state(temporary.id)),"unavailable");

  const unknown=await job();mode="throw";await work(unknown.id);
  assert.equal((await state(unknown.id)).status,"UNKNOWN");
  mode="ok";const held=sends.length;await work(unknown.id);assert.equal(sends.length,held);
  globalThis.deliveryActor=null;
  await assert.rejects(reconcileDelivery(form(unknown,{outcome:"NOT_ACCEPTED",providerReference:""})),/Unauthorized/);
  globalThis.deliveryActor={id:customerId};
  await action(reconcileDelivery,form(unknown,{outcome:"NOT_ACCEPTED",providerReference:""}),"unavailable");
  globalThis.deliveryActor={id:staffId};
  await action(reconcileDelivery,form(unknown,{outcome:"SENT",providerReference:""}),"unavailable");
  await action(reconcileDelivery,form(unknown,{outcome:"NOT_ACCEPTED",providerReference:""}),"reconciled");
  assert.equal((await state(unknown.id)).failure_class,"PERMANENT");
  await work(unknown.id);assert.equal(sends.length,held);
  await action(reconcileDelivery,form(unknown,{outcome:"DELIVERED",providerReference:"stale"}),"unavailable");
  assert.equal((await sql`SELECT count(*)::int AS n FROM audit_logs WHERE resource_id=${unknown.id} AND action='RECONCILE_DELIVERY'`)[0].n,1);

  const accepted=await job({status:"UNKNOWN",failure_class:"UNKNOWN",provider_name:"brevo"});
  await action(reconcileDelivery,form(accepted,{outcome:"SENT",providerReference:"manual-confirmed-reference"}),"reconciled");
  const acceptedState=await state(accepted.id);
  await action(reconcileDelivery,form(acceptedState,{outcome:"NOT_ACCEPTED",providerReference:"manual-confirmed-reference"}),"unavailable");
  await action(reconcileDelivery,form(acceptedState,{outcome:"DELIVERED",providerReference:"another-message"}),"unavailable");
  await action(reconcileDelivery,form(acceptedState,{outcome:"DELIVERED",providerReference:"manual-confirmed-reference"}),"reconciled");
  assert.equal((await state(accepted.id)).status,"DELIVERED");
  await action(reconcileDelivery,form(acceptedState,{outcome:"DELIVERED",providerReference:"manual-confirmed-reference"}),"unavailable");
  assert.equal((await state(accepted.id)).provider_reference,"manual-confirmed-reference");
  await action(retryDelivery,form(accepted),"unavailable");

  const race=await job();mode="receipt";await work(race.id);mode="ok";
  assert.equal((await state(race.id)).status,"DELIVERED");
  await applyDeliveryEvent({provider:"brevo",channel:"EMAIL",status:"FAILED",reference:"ref-"+race.dispatch_key,permanent:true});
  assert.equal((await state(race.id)).status,"DELIVERED");
  await applyDeliveryEvent({provider:"brevo",channel:"EMAIL",status:"FAILED",reference:(await state(temporary.id)).provider_reference,dispatchKey:temporary.dispatch_key,permanent:true});
  assert.equal((await state(temporary.id)).status,"SENT");

  // Shared does not send a dispatch tag: the callback is committed before acknowledgement.
  process.env.NOTIFICATION_PROVIDER="dikontak";
  const shared=await job({channel:"WHATSAPP",recipient:"6281234567890"});
  const sharedReference="shared-"+shared.id;
  const sharedProviders=createProviderRegistry({...process.env,DIKONTAK_API_BASE_URL:"https://dikontak.com/api/v3",DIKONTAK_API_TOKEN:"dummy",DIKONTAK_API_MODE:"shared",DIKONTAK_TEMPLATE_LIVESTREAM:"12345"},async (url,init)=>{
    assert.equal(String(url),"https://dikontak.com/api/v3/waba-shared/message");
    const request=JSON.parse(init.body);
    assert.equal(request.reference_id,undefined);
    const event={provider:"dikontak",channel:"WHATSAPP",reference:sharedReference,status:"DELIVERED"};
    await Promise.all([applyDeliveryEvent(event),applyDeliveryEvent(event)]);
    assert.equal((await state(shared.id)).status,"PROCESSING");
    assert.equal((await readDeliveryEvents("dikontak","WHATSAPP",sharedReference)).length,1);
    return Response.json({status:true,message_id:sharedReference});
  });
  await processDeliveryJobs(1,{jobId:shared.id},sharedProviders);
  assert.equal((await state(shared.id)).status,"DELIVERED");
  assert.equal((await state(shared.id)).provider_reference,sharedReference);
  const savedBefore=await readDeliveryEvents("dikontak","WHATSAPP",sharedReference);
  await sql.unsafe(inboxMigration);await sql.unsafe(inboxMigration);
  assert.deepEqual(await readDeliveryEvents("dikontak","WHATSAPP",sharedReference),savedBefore,"Migration reruns preserve the inbox");
  for(const status of ["SENT","FAILED"]) await applyDeliveryEvent({provider:"dikontak",channel:"WHATSAPP",reference:sharedReference,status,permanent:true});
  await replayDeliveryEvents("dikontak","WHATSAPP",sharedReference);
  assert.equal((await state(shared.id)).status,"DELIVERED","Replay cannot regress delivery");

  // READ is terminal even when earlier statuses arrive later or are replayed.
  for (const initialStatus of ["DELIVERED", "FAILED"]) {
    const reference = "read-" + randomUUID();
    const row = await job({channel:"WHATSAPP",provider_name:"dikontak",provider_reference:reference,status:initialStatus,
      failure_class:initialStatus === "FAILED" ? "PERMANENT" : null});
    const event = {provider:"dikontak",channel:"WHATSAPP",reference,status:"READ",dispatchKey:row.dispatch_key};
    await Promise.all([applyDeliveryEvent(event),applyDeliveryEvent(event)]);
    assert.equal((await state(row.id)).status,"READ",initialStatus+" advances to READ");
    assert.equal((await state(row.id)).failure_class,null);
    assert.equal((await readDeliveryEvents("dikontak","WHATSAPP",reference)).filter(e=>e.status==="READ").length,1,"Duplicate READ is stored once");
    for (const status of ["SENT","DELIVERED","FAILED"]) {
      await applyDeliveryEvent({...event,status,permanent:true});
      assert.equal((await state(row.id)).status,"READ","Late "+status+" cannot regress READ");
    }
    await replayDeliveryEvents("dikontak","WHATSAPP",reference);
    await action(reconcileDelivery,form(await state(row.id),{outcome:"DELIVERED",providerReference:reference}),"unavailable");
    await action(retryDelivery,form(await state(row.id)),"unavailable");
    assert.equal((await state(row.id)).status,"READ","Replay and staff actions preserve READ");
  }

  // A READ receipt before provider acknowledgement must survive inbox replay.
  const earlyRead = await job({channel:"WHATSAPP",recipient:"6281234567891"});
  const earlyReference = "early-read-" + earlyRead.id;
  const earlyProviders = createProviderRegistry({...process.env,DIKONTAK_API_BASE_URL:"https://dikontak.com/api/v3",DIKONTAK_API_TOKEN:"dummy",DIKONTAK_API_MODE:"shared",DIKONTAK_TEMPLATE_LIVESTREAM:"12345"},async ()=>{
    await applyDeliveryEvent({provider:"dikontak",channel:"WHATSAPP",reference:earlyReference,status:"READ"});
    return Response.json({status:true,message_id:earlyReference});
  });
  await processDeliveryJobs(1,{jobId:earlyRead.id},earlyProviders);
  assert.equal((await state(earlyRead.id)).status,"READ","Acknowledgement cannot downgrade early READ");

  for (const initialStatus of ["DELIVERED","FAILED"]) {
    const id = randomUUID(), reference = "diagnostic-read-" + id;
    diagnosticIds.push(id);
    inboxReferences.add(reference);
    await sql`INSERT INTO delivery_diagnostics(id,channel,kind,status,provider_reference) VALUES (${id},'WHATSAPP','CALLBACK',${initialStatus},${reference})`;
    await Promise.all([applyDiagnosticEmailEvent(reference,id,"READ","WHATSAPP"),applyDiagnosticEmailEvent(reference,id,"READ","WHATSAPP")]);
    for (const status of ["DELIVERED","FAILED","READ"]) await applyDiagnosticEmailEvent(reference,id,status,"WHATSAPP");
    assert.equal((await sql`SELECT status FROM delivery_diagnostics WHERE id=${id}`)[0].status,"READ","Diagnostic READ never regresses");
  }
  await sql.unsafe(readMigration);await sql.unsafe(readMigration);
  assert.equal((await state(earlyRead.id)).status,"READ","Migration reruns retain READ");

  const manualRead = await job({status:"DELIVERED",provider_name:"dikontak",channel:"WHATSAPP",provider_reference:"manual-read-"+randomUUID()});
  await action(reconcileDelivery,form(manualRead,{outcome:"READ",providerReference:manualRead.provider_reference}),"reconciled");
  assert.equal((await state(manualRead.id)).status,"READ");
  assert.equal((await sql`SELECT count(*)::int AS n FROM audit_logs WHERE resource_id=${manualRead.id} AND action='RECONCILE_DELIVERY' AND details->>'outcome'='READ'`)[0].n,1);

  const afterAck=await job();await work(afterAck.id);
  await applyDeliveryEvent({provider:"brevo",channel:"EMAIL",reference:(await state(afterAck.id)).provider_reference,status:"DELIVERED"});
  assert.equal((await state(afterAck.id)).status,"DELIVERED");

  const deferred=await job({status:"PROCESSING",provider_name:"dikontak",submission_started_at:new Date(),channel:"WHATSAPP"});
  const deferredReference="deferred-"+deferred.id;
  const deferredEvent={provider:"dikontak",channel:"WHATSAPP",reference:deferredReference,status:"DELIVERED"};
  process.env.REAL_TRANSACTIONS_ENABLED="false";
  await recordDeliveryEvent({...deferredEvent,phone:"must-not-persist",token:"must-not-persist",payload:{code:"123456"}});
  assert.equal((await state(deferred.id)).status,"PROCESSING","Recording alone never applies jobs");
  assert.deepEqual(Object.keys((await readDeliveryEvents("dikontak","WHATSAPP",deferredReference))[0]).sort(),["channel","dispatchKey","permanent","provider","receivedAt","reference","status"].sort());
  process.env.REAL_TRANSACTIONS_ENABLED="true";
  await sql`UPDATE delivery_jobs SET status='SENT',provider_reference=${deferredReference} WHERE id=${deferred.id}`;
  await sql`UPDATE orders SET is_demo=true WHERE id=${orderId}`;
  await replayDeliveryEvents("dikontak","WHATSAPP",deferredReference);
  assert.equal((await state(deferred.id)).status,"SENT","Demo jobs stay isolated");
  await sql`UPDATE orders SET is_demo=false WHERE id=${orderId}`;
  await replayDeliveryEvents("brevo","WHATSAPP",deferredReference);
  await replayDeliveryEvents("dikontak","EMAIL",deferredReference);
  assert.equal((await state(deferred.id)).status,"SENT","Provider and channel must match");
  await replayDeliveryEvents("dikontak","WHATSAPP",deferredReference);
  assert.equal((await state(deferred.id)).status,"DELIVERED");

  const stale=await job({status:"SENT",provider_name:"brevo",provider_reference:"stale-"+randomUUID(),submission_started_at:new Date()});
  await recordDeliveryEvent({provider:"brevo",channel:"EMAIL",reference:stale.provider_reference,status:"DELIVERED",dispatchKey:randomUUID()});
  await replayDeliveryEvents("brevo","EMAIL",stale.provider_reference);
  assert.equal((await state(stale.id)).status,"SENT","A stale tag cannot override a matching reference");
  const oldReference="old-"+randomUUID();
  await recordDeliveryEvent({provider:"brevo",channel:"EMAIL",reference:oldReference,status:"DELIVERED"});
  await sql`UPDATE delivery_jobs SET provider_reference=${oldReference},submission_started_at=clock_timestamp()+interval '1 second' WHERE id=${stale.id}`;
  await replayDeliveryEvents("brevo","EMAIL",oldReference);
  assert.equal((await state(stale.id)).status,"SENT","A saved receipt from before this attempt cannot apply");

  const expired=await job({status:"PROCESSING",updated_at:new Date(Date.now()-360_000),submission_started_at:new Date(Date.now()-360_000)});
  await work(expired.id);assert.equal((await state(expired.id)).status,"UNKNOWN");
  const unsubmitted=await job({status:"PROCESSING",updated_at:new Date(Date.now()-360_000),submission_started_at:null});
  await work(unsubmitted.id);assert.equal((await state(unsubmitted.id)).status,"SENT");

  const backlog=[];for(let i=0;i<14;i++)backlog.push(await job());
  const realNow=Date.now;
  let clockReads=0;
  try {
    Date.now=()=>realNow()+(clockReads++>0?46_000:0);
    assert.equal((await processDeliveryJobs(10,{orderId},providers)).claimed,0,"Stop claiming when the run budget is spent");
  } finally {Date.now=realNow;}
  const batch=await processDeliveryJobs(10,{orderId},providers);
  assert.equal(batch.claimed,10);assert.ok(peak<=4);
  await Promise.all([processDeliveryJobs(10,{orderId},providers),processDeliveryJobs(10,{orderId},providers)]);
  for(const row of backlog)assert.equal((await state(row.id)).status,"SENT");
  assert.equal(sends.length,new Set(sends).size,"Each dispatch is submitted once");

  await sql`TRUNCATE brevo_send_attempts`;
  await sql`INSERT INTO brevo_send_attempts(dispatch_key,started_at) SELECT gen_random_uuid(),now()-interval '1 hour' FROM generate_series(1,269)`;
  const reservations=await Promise.all([db().begin(tx=>reserveBrevoAttempt(tx,randomUUID(),false)),db().begin(tx=>reserveBrevoAttempt(tx,randomUUID(),false))]);
  assert.equal(reservations.filter(Boolean).length,1);
  const quota=await brevoQuotaSummary();assert.equal(quota.used,270);assert.ok(quota.regular_retry_at);assert.equal(quota.otp_retry_at,null);
  assert.equal(await db().begin(tx=>reserveBrevoAttempt(tx,randomUUID(),true)),null);
  const quotaJob=await job();await work(quotaJob.id);
  const waiting=await state(quotaJob.id);assert.equal(waiting.status,"PENDING");assert.equal(waiting.attempts,0);
  assert.ok(waiting.next_attempt_at>Date.now());

  process.env.REAL_TRANSACTIONS_ENABLED="false";
  const paused=sends.length;assert.equal((await work(quotaJob.id)).disabled,true);assert.equal(sends.length,paused);
  await action(reconcileDelivery,form(unknown,{outcome:"NOT_ACCEPTED",providerReference:""}),"unavailable");
  console.log("Delivery hardening integration passed: migration reruns/backfill, classification, bounded concurrent claims, durable Shared callback-before-ack replay, duplicate receipts, monotonic READ for jobs and diagnostics, attempt correlation, demo isolation, quota locking, gated authorized audited reconciliation and controlled retries.");
} finally {
  if(diagnosticIds.length)await sql`DELETE FROM delivery_diagnostics WHERE id IN ${sql(diagnosticIds)}`;
  if(inboxReferences.size)await sql`DELETE FROM delivery_event_inbox WHERE reference IN ${sql([...inboxReferences])}`;
  await sql`TRUNCATE brevo_send_attempts`;
  if(orderId){await sql`DELETE FROM audit_logs WHERE resource_id IN (SELECT id::text FROM delivery_jobs WHERE order_id=${orderId})`;await sql`DELETE FROM delivery_jobs WHERE order_id=${orderId}`;await sql`DELETE FROM stream_entitlements WHERE order_id=${orderId}`;await sql`DELETE FROM order_items WHERE order_id=${orderId}`;await sql`DELETE FROM orders WHERE id=${orderId}`;}
  if(staffId)await sql`DELETE FROM users WHERE id=${staffId}`;
  if(customerId)await sql`DELETE FROM users WHERE id=${customerId}`;
  await Promise.all([sql.end(),db().end()]);
}
