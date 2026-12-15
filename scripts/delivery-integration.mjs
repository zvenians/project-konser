import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { createPrivateStorage } from "../lib/private-storage.ts";

const url = new URL(process.env.DATABASE_URL);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/sof_delivery_test");
const ticketBytes = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from([0, 255, 128]), Buffer.from("\n%%EOF")]);
let storageMissing = false;
const storageReads = [];
const privateStorage = createPrivateStorage({
  env: { STORAGE_PROVIDER: "r2", R2_ACCOUNT_ID: "a".repeat(32), R2_BUCKET_NAME: "delivery-test", R2_ACCESS_KEY_ID: "test-only", R2_SECRET_ACCESS_KEY: "test-only" },
  client: { async send(command) {
    assert.equal(command.constructor.name, "GetObjectCommand", "Integration permits reads only");
    storageReads.push(command.input);
    if (storageMissing) throw Object.assign(new Error("missing fixture"), { name: "NoSuchKey" });
    return { ContentLength: ticketBytes.length, ContentType: "application/pdf",
      Body: { transformToWebStream: () => new Blob([ticketBytes]).stream() } };
  } },
  legacyGet: async () => { throw new Error("Legacy Blob access forbidden"); },
});
globalThis.deliveryPrivateRead = privateStorage.openPrivateObject;
// Next replaces this marker in its compiler; use an empty marker for the
// standalone test process, which only imports server modules.
const require = createRequire(import.meta.url);
const nextModules = Object.fromEntries(["next/headers","next/server"].map(name => [name,pathToFileURL(require.resolve(name)).href]));
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "@/lib/private-storage") return { url: "data:text/javascript,export const openPrivateObject=(...args)=>globalThis.deliveryPrivateRead(...args)", shortCircuit: true };
  // Model an anonymous request for receipt routes outside Next's request runtime.
  if (specifier === "next/headers") return { url: "data:text/javascript,export async function cookies(){return {get(){return undefined}}} export async function headers(){return new Headers()}", shortCircuit: true };
  if (specifier.startsWith("@/")) return nextResolve(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
  if (nextModules[specifier]) return nextResolve(nextModules[specifier], context);
  return nextResolve(specifier, context);
}});

Object.assign(process.env, {
  REAL_TRANSACTIONS_ENABLED: "true", VERCEL_ENV: "production", DEMO_MODE: "false",
  NEXT_PUBLIC_APP_URL: "https://test.example.test", NOTIFICATION_PROVIDER: "dikontak", EMAIL_PROVIDER: "brevo",
  DIKONTAK_API_BASE_URL: "https://dikontak.com/api/v3", DIKONTAK_API_TOKEN: "dummy",
  DIKONTAK_TEMPLATE_DONATION: "approved-donation", DIKONTAK_TEMPLATE_ORDER: "approved-order",
  DIKONTAK_TEMPLATE_LIVESTREAM: "approved-stream", DIKONTAK_TEMPLATE_OTP: "symphony_otp",
  DIKONTAK_OTP_CODE_LOCATION: "button",
  DIKONTAK_DEVICE_ID: "mock-device", DIKONTAK_WEBHOOK_SECRET: randomUUID(),
  BREVO_API_KEY: "dummy", BREVO_SENDER_EMAIL: "staff@example.test", BREVO_WEBHOOK_SECRET: randomUUID(),
});
globalThis.fetch = async () => { throw new Error("External transport forbidden in delivery integration"); };
const { db } = await import("../lib/db.ts");
const { brevoSendQuota } = await import("../lib/brevo-quota.ts");
const { runEmailDiagnostic } = await import("../lib/delivery-diagnostics.ts");
const { enqueueDonationDelivery, processDeliveryJobs, retryDeliveryJob } = await import("../lib/delivery-worker.ts");
const { POST: dikontak } = await import("../app/api/webhooks/dikontak/[secret]/route.ts");
const { POST: brevo } = await import("../app/api/webhooks/brevo/route.ts");
const { GET: receipt } = await import("../app/api/donations/[id]/receipt/route.ts");
const { GET: ticketPdf } = await import("../app/api/tickets/[id]/route.ts");
const { createProviderRegistry } = await import("../lib/providers.ts");
const requests = [];
let fail = false;
let unknown = false;
const providers = createProviderRegistry(process.env, async (input, init) => {
  const request = { url: String(input), body: JSON.parse(init.body), headers: init.headers };
  requests.push(request);
  if (unknown) throw new Error("simulated network timeout");
  if (fail) return Response.json({}, { status: 429 });
  if (request.url === "https://dikontak.com/api/v3/waba/template")
    return Response.json({ status: true, data: { message_id: "wa-" + request.body.reference_id } });
  assert.equal(request.url, "https://api.brevo.com/v3/smtp/email");
  return Response.json({ messageId: "email-" + request.body.headers.IdempotencyKey });
});
const sql = postgres(url.href);
const post = (path, payload, headers = {}) => new Request("https://test.example.test" + path, { method: "POST", body: JSON.stringify(payload), headers: { "content-type": "application/json", ...headers } });
const requestReceipt = (id, token) => receipt(new Request("https://test.example.test/api/donations/" + id + "/receipt?token=" + token), { params: Promise.resolve({ id }) });
const work = id => processDeliveryJobs(3, { donationId: id }, providers);
let donationId;
let staffId;
let orderId;
let ticketId;
try {
  const [campaign] = await sql`SELECT id FROM donation_campaigns ORDER BY id LIMIT 1`;
  const [donation] = await sql`INSERT INTO donations(campaign_id,donor_name,donor_phone,donor_email,amount,status,verified_at)
    VALUES (${campaign.id},'Delivery Test','+6281200000000','donor@example.test',100000,'VERIFIED',now()) RETURNING id`;
  donationId = donation.id;
  const [staff] = await sql`INSERT INTO users(name,email,password_hash,role)
    VALUES ('Delivery Finance',${randomUUID() + "@example.test"},'dummy','FINANCE') RETURNING id`;
  staffId = staff.id;
  await db().begin(async tx => {
    await enqueueDonationDelivery(tx, donationId);
    await enqueueDonationDelivery(tx, donationId);
  });
  await Promise.all([work(donationId),work(donationId)]);
  assert.equal(requests.length, 2);
  const whatsapp = requests.find(item => item.url.includes("dikontak"));
  const email = requests.find(item => item.url.includes("brevo"));
  assert.equal(whatsapp.body.to, "6281200000000");
  assert.equal(whatsapp.body.template.id, "approved-donation");
  assert.match(email.body.attachment[0].content, /^JVBER/);
  assert.equal(email.body.to[0].email, "donor@example.test");
  const [waJob, emailJob] = await sql`SELECT * FROM delivery_jobs WHERE donation_id=${donationId} ORDER BY channel DESC`;
  assert.equal(waJob.status, "SENT");
  assert.equal(emailJob.status, "SENT");

  const params = secret => ({ params: Promise.resolve({ secret }) });
  const payload = { id: waJob.provider_reference, deviceId: process.env.DIKONTAK_DEVICE_ID, status: "delivered", reference_id: waJob.dispatch_key };
  assert.equal((await dikontak(post("/api/webhooks/dikontak",payload),params("wrong"))).status,401);
  assert.equal((await dikontak(post("/api/webhooks/dikontak",{...payload,deviceId:"other"}),params(process.env.DIKONTAK_WEBHOOK_SECRET))).status,403);
  for (const [status, expected] of [["delivered","DELIVERED"],["failed","DELIVERED"],["read","READ"],["read","READ"],["sent","READ"],["delivered","READ"],["failed","READ"]]) {
    assert.equal((await dikontak(post("/api/webhooks/dikontak",{...payload,status}),params(process.env.DIKONTAK_WEBHOOK_SECRET))).status,200);
    assert.equal((await sql`SELECT status FROM delivery_jobs WHERE id=${waJob.id}`)[0].status,expected,"Authenticated "+status+" maps to a monotonic delivery status");
  }
  const emailEvent = {event:"delivered","message-id":emailJob.provider_reference,tags:email.body.tags};
  assert.equal((await brevo(post("/api/webhooks/brevo",emailEvent))).status,401);
  assert.equal((await brevo(post("/api/webhooks/brevo",emailEvent,{"x-sof-webhook-token":process.env.BREVO_WEBHOOK_SECRET}))).status,200);
  assert.equal((await sql`SELECT status FROM delivery_jobs WHERE id=${emailJob.id}`)[0].status,"DELIVERED");

  const token = new URL(whatsapp.body.body.variables[1]).searchParams.get("token");
  const pdf = await requestReceipt(donationId,token);
  assert.equal(pdf.status,200);
  assert.equal(pdf.headers.get("Content-Type"),"application/pdf");
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0,4).toString(),"%PDF");
  assert.equal((await requestReceipt(randomUUID(),token)).status,404);
  assert.equal((await requestReceipt(donationId,"invalid")).status,404);

  assert.equal(await retryDeliveryJob(emailJob.id,staffId,"Confirmed retry requested",emailJob.dispatch_key),false);
  await sql`UPDATE delivery_jobs SET status='FAILED',failure_class='PERMANENT' WHERE id=${emailJob.id}`;
  assert.equal(await retryDeliveryJob(emailJob.id,staffId,"Provider rejection corrected",emailJob.dispatch_key),true);
  assert.equal(await retryDeliveryJob(emailJob.id,staffId,"Provider rejection corrected",emailJob.dispatch_key),false);
  await sql`UPDATE delivery_jobs SET next_attempt_at=now()-interval '1 minute' WHERE id=${emailJob.id}`;
  fail = true;
  await work(donationId);
  assert.equal((await sql`SELECT status FROM delivery_jobs WHERE id=${emailJob.id}`)[0].status,"FAILED");
  fail = false;
  await sql`UPDATE delivery_jobs SET next_attempt_at=now()-interval '1 minute' WHERE id=${emailJob.id}`;
  await work(donationId);
  assert.equal((await sql`SELECT status FROM delivery_jobs WHERE id=${emailJob.id}`)[0].status,"SENT");

  await sql`UPDATE delivery_jobs SET status='PROCESSING',submission_started_at=NULL,updated_at=now()-interval '6 minutes' WHERE id=${waJob.id}`;
  unknown = true;
  await work(donationId);
  assert.equal((await sql`SELECT status FROM delivery_jobs WHERE id=${waJob.id}`)[0].status,"UNKNOWN");
  const before = requests.length;
  await work(donationId);
  assert.equal(requests.length,before);
  assert.equal(await retryDeliveryJob(waJob.id,staffId),false);
  await sql`UPDATE delivery_jobs SET status='PROCESSING',submission_started_at=now()-interval '6 minutes',updated_at=now()-interval '6 minutes' WHERE id=${waJob.id}`;
  await work(donationId);
  assert.equal(requests.length,before);
  assert.equal((await sql`SELECT status FROM delivery_jobs WHERE id=${waJob.id}`)[0].status,"UNKNOWN");
  assert.equal((await sql`SELECT status FROM donations WHERE id=${donationId}`)[0].status,"VERIFIED");

  const [event] = await sql`SELECT id FROM events ORDER BY starts_at LIMIT 1`;
  const [order] = await sql`INSERT INTO orders(idempotency_key,status,total,expires_at,buyer_name,buyer_email,buyer_phone)
    VALUES (${randomUUID()},'CONFIRMED',50000,now(),'Stream Buyer','viewer@example.test','+6281000000000') RETURNING id`;
  orderId = order.id;
  await sql`INSERT INTO order_items(order_id,class_id,quantity,unit_price,email_only)
   SELECT ${orderId},id,1,price,true FROM ticket_classes WHERE event_id=${event.id} AND mode='LIVESTREAM' LIMIT 1`;
  await sql`INSERT INTO stream_entitlements(event_id,order_id,active) VALUES (${event.id},${orderId},true)`;
  const [expired] = await sql`INSERT INTO delivery_jobs(order_id,channel,kind,recipient,payload)
    VALUES (${orderId},'EMAIL','LIVESTREAM_OTP','viewer@example.test',
      jsonb_build_object('code','123456','expiresAt',(now()-interval '1 minute')::text)) RETURNING id`;
  await sql`INSERT INTO delivery_jobs(order_id,channel,kind,recipient)
    VALUES (${orderId},'WHATSAPP','ORDER_FULFILLMENT','+6281000000000')`;
  unknown = false;
  const streamBefore = requests.length;
  await processDeliveryJobs(3, { orderId }, providers);
  assert.equal(requests.length,streamBefore+1);
  assert.equal(requests.at(-1).body.template.id,"approved-stream");
  assert.deepEqual(requests.at(-1).body.body.variables,[orderId.slice(0,8).toUpperCase(),"https://test.example.test/livestream"]);
  const [otp] = await sql`SELECT status,payload FROM delivery_jobs WHERE id=${expired.id}`;
  assert.equal(otp.status,"FAILED");
  assert.deepEqual(otp.payload,{});
  await providers.notification.sendTemplate({recipient:"+6281200000000",reference:randomUUID(),template:"symphony_otp",variables:["123456","5"]});
  assert.deepEqual(requests.at(-1).body.template,{name:"symphony_otp",language:"id"});
  assert.deepEqual(requests.at(-1).body.buttons,[{index:0,type:"otp",code:"123456"}]);

  // Exercise the worker, real provider serializer, token table and download route together.
  const [venue] = await sql`SELECT id,price FROM ticket_classes WHERE mode='VENUE' LIMIT 1`;
  const [item] = await sql`INSERT INTO order_items(order_id,class_id,quantity,unit_price)
    VALUES (${orderId},${venue.id},1,${venue.price}) RETURNING id`;
  const key = `r2:tickets/delivery-test/${randomUUID()}.pdf`;
  const [ticket] = await sql`INSERT INTO ticket_inventory(class_id,file_key,file_hash,barcode,status,original_name)
    VALUES (${venue.id},${key},${randomUUID()},${randomUUID()},'SOLD','original.pdf') RETURNING id`;
  ticketId = ticket.id;
  await sql`INSERT INTO ticket_allocations(ticket_id,item_id) VALUES (${ticketId},${item.id})`;
  for (const missing of [false, true]) {
    storageMissing = missing;
    const [job] = await sql`INSERT INTO delivery_jobs(order_id,channel,kind,recipient)
      VALUES (${orderId},'EMAIL','TICKET_RESEND',${randomUUID()+"@example.test"}) RETURNING id`;
    await processDeliveryJobs(1,{jobId:job.id},providers);
    assert.equal((await sql`SELECT status FROM delivery_jobs WHERE id=${job.id}`)[0].status,"SENT");
    const body = requests.at(-1).body;
    if (missing) assert.equal(Object.hasOwn(body,"attachment"),false);
    else assert.deepEqual(Buffer.from(body.attachment[0].content,"base64"),ticketBytes);
    assert.doesNotMatch(body.htmlContent,/r2:|cloudflarestorage|vercel-storage|X-Amz-/);
    const link = new URL(/href="([^"]+\/tickets\/delivery\/[^\"]+)"/.exec(body.htmlContent)[1]);
    assert.equal(link.origin,"https://test.example.test");
    const token = link.searchParams.get("token");
    assert.match(token,/^[A-Za-z0-9_-]{43}$/);
    const download = (id,credential) => ticketPdf(new Request(`https://test.example.test/api/tickets/${id}?token=${credential}`),{params:Promise.resolve({id})});
    const readsBefore = storageReads.length;
    assert.equal((await download(ticketId,"invalid")).status,404);
    assert.equal((await download(randomUUID(),token)).status,404);
    assert.equal(storageReads.length,readsBefore,"Unauthorized downloads must not read storage");
    storageMissing = false; // A fallback link still works when the object becomes available.
    const response = await download(ticketId,token);
    assert.equal(response.status,200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),ticketBytes);
    await sql`UPDATE ticket_download_tokens SET expires_at=now()-interval '1 second' WHERE order_id=${orderId}`;
    const afterDownload = storageReads.length;
    assert.equal((await download(ticketId,token)).status,404);
    assert.equal(storageReads.length,afterDownload);
  }
  assert.ok(storageReads.every(read => read.Bucket === "delivery-test" && read.Key === key.slice(3)));

  await sql`TRUNCATE brevo_send_attempts`;
  await sql`INSERT INTO brevo_send_attempts(dispatch_key) SELECT gen_random_uuid() FROM generate_series(1,269)`;
  const [regular] = await sql`INSERT INTO delivery_jobs(order_id,channel,kind,recipient)
    VALUES (${orderId},'EMAIL','ORDER_FULFILLMENT','viewer@example.test') RETURNING id`;
  const [freshOtp] = await sql`INSERT INTO delivery_jobs(order_id,channel,kind,recipient,payload)
    VALUES (${orderId},'EMAIL','LIVESTREAM_OTP','quota@example.test',
      jsonb_build_object('code','123456','expiresAt',now()+interval '5 minutes')) RETURNING id`;
  await processDeliveryJobs(1,{orderId},providers);
  assert.equal((await sql`SELECT status FROM delivery_jobs WHERE id=${freshOtp.id}`)[0].status,"SENT");
  assert.equal(await brevoSendQuota(),270);
  await processDeliveryJobs(1,{orderId},providers);
  const [queued] = await sql`SELECT status,attempts,next_attempt_at FROM delivery_jobs WHERE id=${regular.id}`;
  assert.equal(queued.status,"PENDING");
  assert.equal(queued.attempts,0);
  assert.ok(queued.next_attempt_at.getTime()>Date.now()+23*60*60*1000);
  assert.equal(await brevoSendQuota(),270);
  await sql`TRUNCATE brevo_send_attempts`;
  const originalFetch = globalThis.fetch;
  const diagnosticRequests = [];
  const diagnosticReference = "diagnostic-" + randomUUID();
  try {
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url),"https://api.brevo.com/v3/smtp/email");
      diagnosticRequests.push(JSON.parse(init.body));
      return Response.json({messageId:diagnosticReference+"-"+diagnosticRequests.length});
    };
    const diagnostic = {id:randomUUID(),kind:"PDF"};
    assert.equal((await runEmailDiagnostic(diagnostic)).status,403);
    Object.assign(process.env,{REAL_TRANSACTIONS_ENABLED:"false",DELIVERY_TEST_ENABLED:"true",DELIVERY_TEST_EMAIL:"approved@example.test"});
    await Promise.all([runEmailDiagnostic(diagnostic),runEmailDiagnostic(diagnostic)]);
    assert.equal(diagnosticRequests.length,1);
    assert.equal(diagnosticRequests[0].to[0].email,"approved@example.test");
    assert.match(diagnosticRequests[0].attachment[0].content,/^JVBER/);
    await runEmailDiagnostic({id:randomUUID(),kind:"OTP"});
    assert.equal(diagnosticRequests.length,2);
    assert.equal(diagnosticRequests[1].attachment,undefined);
    assert.equal((await sql`SELECT status FROM delivery_diagnostics WHERE id=${diagnostic.id}`)[0].status,"SENT");
    const event={event:"delivered","message-id":diagnosticReference+"-1",tags:["sof-"+diagnostic.id]};
    assert.equal((await brevo(post("/api/webhooks/brevo",event,{"x-sof-webhook-token":process.env.BREVO_WEBHOOK_SECRET}))).status,200);
    assert.equal((await sql`SELECT status FROM delivery_diagnostics WHERE id=${diagnostic.id}`)[0].status,"DELIVERED");
    await brevo(post("/api/webhooks/brevo",{...event,event:"blocked"},{"x-sof-webhook-token":process.env.BREVO_WEBHOOK_SECRET}));
    assert.equal((await sql`SELECT status FROM delivery_diagnostics WHERE id=${diagnostic.id}`)[0].status,"DELIVERED");
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.DELIVERY_TEST_ENABLED;
    delete process.env.DELIVERY_TEST_EMAIL;
    process.env.REAL_TRANSACTIONS_ENABLED="true";
  }
  Object.assign(process.env,{REAL_TRANSACTIONS_ENABLED:"false",DELIVERY_TEST_ENABLED:"true"});
  const waDiagnostic={id:randomUUID(),kind:"OTP",diagnostic:"WHATSAPP"};
  assert.equal((await runEmailDiagnostic(waDiagnostic)).status,403);
  process.env.DELIVERY_TEST_WHATSAPP="6281200000000";
  const previousFetch=globalThis.fetch;
  try {
    globalThis.fetch=async(url,init)=>{
      assert.equal(String(url),"https://dikontak.com/api/v3/waba/template");
      const request=JSON.parse(init.body);
      assert.equal(request.to,"6281200000000");
      assert.deepEqual(request.template,{name:"symphony_otp",language:"id"});
      assert.equal(request.body,undefined);
      assert.match(request.buttons[0].code,/^\d{6}$/);
      return Response.json({status:true,data:{message_id:"wa-diagnostic-"+waDiagnostic.id}});
    };
    const waBefore=await brevoSendQuota();
    assert.equal((await runEmailDiagnostic(waDiagnostic)).status,200);
    assert.equal(await brevoSendQuota(),waBefore);
    const waEvent={id:"wa-diagnostic-"+waDiagnostic.id,deviceId:process.env.DIKONTAK_DEVICE_ID,status:"delivered",reference_id:waDiagnostic.id};
    assert.equal((await dikontak(post("/api/webhooks/dikontak",waEvent),params(process.env.DIKONTAK_WEBHOOK_SECRET))).status,200);
    assert.equal((await sql`SELECT status FROM delivery_diagnostics WHERE id=${waDiagnostic.id}`)[0].status,"DELIVERED");
    for (const status of ["read","read","delivered","failed","sent"]) {
      assert.equal((await dikontak(post("/api/webhooks/dikontak",{...waEvent,status}),params(process.env.DIKONTAK_WEBHOOK_SECRET))).status,200);
      assert.equal((await sql`SELECT status FROM delivery_diagnostics WHERE id=${waDiagnostic.id}`)[0].status,"READ","Diagnostic webhook keeps READ after "+status);
    }
    const callbackDiagnostic={id:randomUUID(),kind:"CALLBACK",diagnostic:"WHATSAPP"};
    process.env.DIKONTAK_API_MODE="shared";
    globalThis.fetch=async(url,init)=>{
      assert.equal(String(url),"https://dikontak.com/api/v3/waba/template","CALLBACK explicitly tests structured transport");
      const request=JSON.parse(init.body);
      assert.equal(request.reference_id,callbackDiagnostic.id);
      assert.deepEqual(request.body.variables,[`PENGUJIAN-${callbackDiagnostic.id}`,"https://test.example.test/claim-ticket","https://test.example.test/livestream"]);
      return Response.json({status:true,data:{message_id:"callback-diagnostic-"+callbackDiagnostic.id}});
    };
    const callbackResponse=await runEmailDiagnostic(callbackDiagnostic);
    assert.equal(callbackResponse.status,200);
    assert.equal((await callbackResponse.json()).status,"SENT","Acceptance alone does not verify a callback");
    assert.equal((await runEmailDiagnostic({...callbackDiagnostic,id:randomUUID()})).status,429,"CALLBACK has a separate one-per-day quota");
    assert.equal((await runEmailDiagnostic({...waDiagnostic,id:randomUUID(),kind:"PDF"})).status,400);
  } finally {
    globalThis.fetch=previousFetch;
    delete process.env.DELIVERY_TEST_WHATSAPP;
    delete process.env.DELIVERY_TEST_ENABLED;
    delete process.env.DIKONTAK_API_MODE;
    process.env.REAL_TRANSACTIONS_ENABLED="true";
  }
  console.log("Delivery integration passed with mocked transports, including OTP priority, quotas, and closed-sales WhatsApp diagnostics.");
} finally {
  await sql`TRUNCATE delivery_diagnostics`;
  await sql`DELETE FROM audit_logs WHERE action IN ('EMAIL_DIAGNOSTIC_STARTED','DELIVERY_DIAGNOSTIC_STARTED')`;
  await sql`TRUNCATE brevo_send_attempts`;
  if (orderId) {
    await sql`DELETE FROM delivery_jobs WHERE order_id=${orderId}`;
    await sql`DELETE FROM stream_entitlements WHERE order_id=${orderId}`;
    await sql`DELETE FROM ticket_allocations WHERE item_id IN (SELECT id FROM order_items WHERE order_id=${orderId})`;
    await sql`DELETE FROM order_items WHERE order_id=${orderId}`;
    if (ticketId) await sql`DELETE FROM ticket_inventory WHERE id=${ticketId}`;
    await sql`DELETE FROM orders WHERE id=${orderId}`;
  }
  if (donationId) {
    await sql`DELETE FROM delivery_jobs WHERE donation_id=${donationId}`;
    await sql`DELETE FROM donations WHERE id=${donationId}`;
  }
  if (staffId) {
    await sql`DELETE FROM audit_logs WHERE actor_id=${staffId}`;
    await sql`DELETE FROM users WHERE id=${staffId}`;
  }
  await Promise.all([sql.end(),db().end()]);
}
