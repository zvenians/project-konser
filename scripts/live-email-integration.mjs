import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { readFile, writeFile } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import postgres from "postgres";
import { chromium } from "playwright";
import { browserLaunchOptions } from "./browser-launch.mjs";

const database = new URL(process.env.DATABASE_URL);
const app = new URL(process.env.APP_URL);
assert.equal(database.hostname, "127.0.0.1");
assert.equal(database.pathname, "/sof_operations_test");
assert.equal(app.hostname, "127.0.0.1");
assert.equal(process.env.CONFIRM_LIVE_EMAIL_TEST, "AUTHORIZED_TEST_RECIPIENT");
const recipient = process.env.LIVE_TEST_EMAIL;
assert.equal(recipient, "kevinoloann@gmail.com");
if (process.env.LIVE_TEST_PDF_SOURCE === "r2") {
  assert.equal(process.env.VERCEL_ENV, "preview", "Real test PDFs require the isolated Preview storage configuration");
  const previewBucket = process.env.R2_PREVIEW_BUCKET_NAME;
  assert.ok(previewBucket && previewBucket !== process.env.R2_BUCKET_NAME, "Preview and production buckets must differ");
  // The manual worker enables real email below; keep its storage on Preview.
  process.env.R2_BUCKET_NAME = previewBucket;
}
const key = (await readFile(process.env.BREVO_TEST_KEY_FILE, "utf8")).trim();
assert.ok(key.startsWith("xkeysib-"));
const require = createRequire(import.meta.url);
const nextModules = Object.fromEntries(["next/headers", "next/server"].map(name => [name, pathToFileURL(require.resolve(name)).href]));
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier.startsWith("@/")) return nextResolve(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
  if (nextModules[specifier]) return nextResolve(nextModules[specifier], context);
  return nextResolve(specifier, context);
} });
Object.assign(process.env, { REAL_TRANSACTIONS_ENABLED: "true", VERCEL_ENV: "production", DEMO_MODE: "false",
  NEXT_PUBLIC_APP_URL: "https://test.example.test", EMAIL_PROVIDER: "brevo", BREVO_API_KEY: key,
  BREVO_SENDER_EMAIL: "tiket@symphonyoffaith.online", NOTIFICATION_PROVIDER: "disabled" });
const { processDeliveryJobs } = await import("../lib/delivery-worker.ts");
const { createProviderRegistry } = await import("../lib/providers.ts");
const { db } = await import("../lib/db.ts");
const sql = postgres(database.href);
const browser = await chromium.launch(browserLaunchOptions());
const orderId = randomUUID();
const hash = value => createHash("sha256").update(value).digest("hex");
const sent = [];
const providers = createProviderRegistry(process.env, async (url, init) => {
  assert.equal(url, "https://api.brevo.com/v3/smtp/email");
  const body = JSON.parse(init.body);
  assert.deepEqual(body.to, [{ email: recipient }]);
  assert.ok(sent.length < 3, "Live test is limited to three emails");
  body.subject = "[UJI TERISOLASI] " + body.subject;
  body.htmlContent = '<p><strong>PENGUJIAN: bukan transaksi atau tiket sah. Tautan example.test hanya untuk pengujian lokal.</strong></p>' + body.htmlContent;
  const response = await fetch(url, { ...init, body: JSON.stringify(body) });
  if (response.ok) sent.push({ body, reference: (await response.clone().json()).messageId });
  return response;
});
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
page.setDefaultTimeout(45_000);
let ticketId;
let fixturePdf,fixtureKey;
try {
  if(process.env.LIVE_TEST_PDF_SOURCE==='r2') {
    assert.equal(process.env.STORAGE_PROVIDER,'r2');
    const {PDFDocument,StandardFonts}=await import('pdf-lib');
    const pdf=await PDFDocument.create();const font=await pdf.embedFont(StandardFonts.HelveticaBold);
    const sheet=pdf.addPage([595,420]);
    sheet.drawText('SYMPHONY OF FAITH - DELIVERY TEST',{x:35,y:330,size:19,font});
    sheet.drawText('NOT VALID FOR ENTRY',{x:35,y:240,size:26,font});
    sheet.drawText(orderId,{x:35,y:140,size:12,font});
    fixturePdf=Buffer.from(await pdf.save());
    const {putPrivateObject}=await import('../lib/private-storage.ts');
    fixtureKey=(await putPrivateObject('integration-verification/'+orderId+'/NOT-VALID-FOR-ENTRY.pdf',fixturePdf,{contentType:'application/pdf'})).key;
  }
  const [venue] = await sql`SELECT id,price FROM ticket_classes WHERE mode='VENUE' LIMIT 1`;
  const [stream] = await sql`SELECT id,event_id,price FROM ticket_classes WHERE mode='LIVESTREAM' LIMIT 1`;
  await sql`INSERT INTO orders(id,idempotency_key,buyer_name,buyer_email,total,status,expires_at)
    VALUES (${orderId},${randomUUID()},'PENGUJIAN TERISOLASI',${recipient},${Number(venue.price)+Number(stream.price)},'CONFIRMED',now()+interval '1 hour')`;
  const [item] = await sql`INSERT INTO order_items(order_id,class_id,quantity,unit_price) VALUES (${orderId},${venue.id},1,${venue.price}) RETURNING id`;
  await sql`INSERT INTO order_items(order_id,class_id,quantity,unit_price) VALUES (${orderId},${stream.id},1,${stream.price})`;
  await sql`INSERT INTO stream_entitlements(event_id,order_id,active) VALUES (${stream.event_id},${orderId},true)`;
  const [ticket] = await sql`INSERT INTO ticket_inventory(class_id,file_key,file_hash,barcode,status,original_name)
    VALUES (${venue.id},${fixtureKey||'unavailable-test-only/'+orderId},${fixturePdf?createHash('sha256').update(fixturePdf).digest('hex'):hash(orderId)},${'TEST-INVALID-'+orderId},'SOLD','NOT-VALID-FOR-ENTRY.pdf') RETURNING id`;
  ticketId = ticket.id;
  await sql`INSERT INTO ticket_allocations(ticket_id,item_id) VALUES (${ticket.id},${item.id})`;

  await page.goto(app.origin + "/livestream");
  await page.locator('input[name="destination"]').fill(recipient);
  await page.locator("form button").click();
  await page.waitForURL("**/livestream?otp=1**");
  const [otpJob] = await sql`SELECT id,payload FROM delivery_jobs WHERE order_id=${orderId} AND kind='LIVESTREAM_OTP'`;
  assert.match(otpJob.payload.code, /^\d{6}$/);
  await processDeliveryJobs(1, { jobId: otpJob.id }, providers);
  assert.equal((await sql`SELECT status FROM delivery_jobs WHERE id=${otpJob.id}`)[0].status, "SENT");
  await page.locator('input[name="destination"]').fill(recipient);
  await page.locator('input[name="code"]').fill(otpJob.payload.code);
  await page.locator("form button").click();
  await page.waitForURL(app.origin + "/livestream");
  await page.getByText(/Akses terverifikasi|Access verified/).waitFor();
  const session = await page.evaluate(() => sessionStorage.getItem("sof_stream_session"));
  assert.equal((await page.request.post(app.origin + "/api/livestream/access", { data: { session } })).status(), 200);
  console.log("Actual guest OTP sent via Brevo; code verified and entitled livestream access returned 200.");

  await sql`INSERT INTO delivery_jobs(order_id,channel,kind,recipient,status) VALUES (${orderId},'EMAIL','ORDER_FULFILLMENT',${recipient},'PENDING')`;
  await processDeliveryJobs(1, { orderId }, providers);
  assert.equal(sent.length, 2);
  if(fixturePdf)assert.deepEqual(Buffer.from(sent[1].body.attachment[0].content,'base64'),fixturePdf);
  else assert.equal(Object.hasOwn(sent[1].body, "attachment"), false);
  assert.match(sent[1].body.htmlContent, /tickets\/delivery/);
  assert.match(sent[1].body.htmlContent, /livestream/);

  await page.goto(app.origin + "/claim-ticket");
  const claim = page.locator('form').filter({ has: page.locator('input[name="channel"][value="EMAIL"]') });
  await claim.locator('input[name="destination"]').fill(recipient);
  await claim.locator("button").click();
  await page.waitForURL("**/claim-ticket?sent=1");
  await processDeliveryJobs(1, { orderId }, providers);
  assert.equal(sent.length, 3);
  const privateLink = new URL(sent[2].body.htmlContent.match(/href="(https:[^"]*tickets\/delivery[^"]*)"/)[1]);
  const token = privateLink.searchParams.get("token");
  assert.ok(token);
  assert.equal((await sql`SELECT count(*)::int AS n FROM ticket_download_tokens WHERE order_id=${orderId} AND token_hash=${hash(token)}`)[0].n, 1);
  const localLink = app.origin + privateLink.pathname + privateLink.search;
  assert.equal((await page.request.get(localLink)).status(), 200);
  if(fixturePdf){
    const downloaded=await page.request.get(app.origin+'/api/tickets/'+ticketId+'?token='+encodeURIComponent(token));
    assert.equal(downloaded.status(),200);assert.deepEqual(await downloaded.body(),fixturePdf);
    assert.deepEqual(Buffer.from(sent[2].body.attachment[0].content,'base64'),fixturePdf);
  }
  const unknown = await page.request.get(app.origin + "/api/tickets/" + ticketId);
  assert.equal(unknown.status(), 404);
  await sql`UPDATE ticket_download_tokens SET expires_at=now()-interval '1 second' WHERE token_hash=${hash(token)}`;
  const expired = await page.request.get(localLink);
  assert.match(await expired.text(), /404 \/ SYMPHONY OF FAITH/);
  assert.equal((await page.request.get(app.origin + "/api/tickets/" + ticketId + "?token=" + token)).status(), 404);
  console.log("Order and email claim sent real private links; authorized link 200, missing authorization and expired token 404. No production inventory used.");

  const results = [];
  for (const message of sent) {
    let delivered = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      const query = new URLSearchParams({ messageId: message.reference, limit: "10" });
      const response = await fetch('https://api.brevo.com/v3/smtp/statistics/events?' + query, { headers: { 'api-key': key, accept: 'application/json' } });
      assert.equal(response.status, 200);
      delivered = (await response.json()).events?.some(event => event.event === 'delivered') || false;
      if (delivered) break;
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
    results.push({ reference: message.reference, delivered });
  }
  await writeFile(process.env.LIVE_TEST_RESULT_FILE, JSON.stringify({ date: new Date().toISOString(), results, pdfDownloadVerified: !!fixturePdf, r2AttachmentVerified: !!fixturePdf }, null, 2));
  assert.ok(results.every(item => item.delivered), "Provider has not confirmed every email as delivered");
  console.log(fixturePdf ? "Brevo confirms all three actual workflow emails DELIVERED; R2 attachments and private PDF downloads match exact fixture bytes." : "Brevo confirms all three actual workflow emails DELIVERED. PDF byte downloads remain a separate storage test.");
} finally {
  await browser.close();
  await sql`DELETE FROM delivery_jobs WHERE order_id=${orderId}`;
  await sql`DELETE FROM ticket_download_tokens WHERE order_id=${orderId}`;
  await sql`DELETE FROM ticket_allocations WHERE ticket_id=${ticketId || null}`;
  if (ticketId) await sql`DELETE FROM ticket_inventory WHERE id=${ticketId}`;
  await sql`DELETE FROM stream_viewer_sessions WHERE entitlement_id IN (SELECT id FROM stream_entitlements WHERE order_id=${orderId})`;
  await sql`DELETE FROM stream_entitlements WHERE order_id=${orderId}`;
  await sql`DELETE FROM claim_sessions WHERE destination_hash=${hash(recipient)}`;
  await sql`DELETE FROM claim_otps WHERE destination_hash=${hash(recipient)}`;
  await sql`DELETE FROM order_items WHERE order_id=${orderId}`;
  await sql`DELETE FROM orders WHERE id=${orderId}`;
  await sql.end();
  await db().end();
}
