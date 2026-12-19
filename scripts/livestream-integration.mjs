import { decryptStreamAccessCode } from "../lib/stream-access-code-crypto.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chromium } from "playwright";
import postgres from "postgres";
import { browserLaunchOptions } from "./browser-launch.mjs";

const base = new URL(process.env.APP_URL || "http://127.0.0.1:3190");
const database = new URL(process.env.DATABASE_URL || "");
assert.ok(["127.0.0.1", "localhost"].includes(base.hostname));
assert.equal(database.hostname, "127.0.0.1");
assert.ok(
  ["/sof_operations_test", "/sof_livestream_test"].includes(database.pathname),
);
const sql = postgres(database.href);
const browser = await chromium.launch(browserLaunchOptions());
const tag = randomUUID();
const mainEmail = `guest-${tag}@example.test`;
const otherEmail = `other-${tag}@example.test`;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const orderIds = [];
const staffIds = [];
const buyerContexts = [];
const [originalStream] = await sql`SELECT value FROM site_settings WHERE key='stream'`;
const [giving] = await sql`SELECT value FROM site_settings WHERE key='giving'`;
let eventId;
let classId;

async function order(name, email, status = "CONFIRMED") {
  const [o] =
    await sql`INSERT INTO orders(idempotency_key,buyer_name,buyer_email,total,status,expires_at)
    VALUES (${randomUUID()},${name},${email},100000,${status},now()+interval '1 hour') RETURNING id`;
  orderIds.push(o.id);
  await sql`INSERT INTO order_items(order_id,class_id,quantity,unit_price) VALUES (${o.id},${classId},1,100000)`;
  const [e] =
    await sql`INSERT INTO stream_entitlements(event_id,order_id,active)
    VALUES (${eventId},${o.id},${status === "CONFIRMED"}) RETURNING id`;
  return { orderId: o.id, entitlementId: e.id };
}

async function staff(role) {
  const ctx = await browser.newContext();
  ctx.setDefaultTimeout(90_000);
  const token = randomUUID();
  const [user] = await sql`INSERT INTO users(name,email,password_hash,role)
    VALUES (${role},${`${role}-${tag}@example.test`},'unused',${role}) RETURNING id`;
  staffIds.push(user.id);
  await sql`INSERT INTO sessions VALUES (${hash(token)},${user.id},now()+interval '1 hour')`;
  await ctx.addCookies([
    { name: "sof_session", value: token, url: base.origin },
  ]);
  return ctx.newPage();
}

async function guest() {
  const context = await browser.newContext();
  context.setDefaultTimeout(90_000);
  buyerContexts.push(context);
  return context;
}

async function claim(context, email) {
  const token = randomUUID();
  await sql`INSERT INTO claim_sessions(token_hash,destination_hash,scope,expires_at)
    VALUES (${hash(token)},${hash(email)},'LIVESTREAM',now()+interval '6 hours')`;
  await context.addCookies([
    { name: "sof_stream_claim", value: token, url: base.origin },
  ]);
}

async function access(context, body = {}) {
  const response = await context.request.post(
    base.origin + "/api/livestream/access",
    { data: body },
  );
  return {
    status: response.status(),
    body: await response.json(),
    cache: response.headers()["cache-control"],
  };
}

try {
  const [ticketClass] =
    await sql`SELECT id,event_id FROM ticket_classes WHERE mode='LIVESTREAM' LIMIT 1`;
  classId = ticketClass.id;
  eventId = ticketClass.event_id;
  await sql`UPDATE site_settings SET value=value||'{"live":true,"leaderboard":true,"appreciation":true}' WHERE key='giving'`;
  await sql`UPDATE site_settings SET value=${sql.json({state:"LIVE",viewerAccess:true,provider:"simulation",scheduledStart:new Date(Date.now()-3600000).toISOString(),scheduledEnd:new Date(Date.now()+8*3600000).toISOString()})} WHERE key='stream'`;
  const main = await order("Guest " + tag, mainEmail);
  const duplicate = await order("Repeat " + tag, mainEmail);
  const other = await order("Other " + tag, otherEmail);
  await order("Pending " + tag, `pending-${tag}@example.test`, "PENDING");

  const anonymous = await guest();
  assert.equal((await access(anonymous)).status, 401);
  const operator = await staff("STREAM_OPERATOR");
  const finance = await staff("FINANCE");
  const deniedOps = await finance.request.get(
    base.origin + `/admin/livestream?query=${tag}`,
    {
      maxRedirects: 0,
      timeout: 90_000,
    },
  );
  assert.ok(deniedOps.status() < 400);
  assert.doesNotMatch(await deniedOps.text(), new RegExp(mainEmail));

  const page = await anonymous.newPage();
  await page.goto(base.origin + "/livestream", {
    waitUntil: "domcontentloaded",
  });
  await page.locator('input[name="destination"]').fill(mainEmail);
  await page.locator("button[formaction]").first().click();
  await page.waitForURL("**/livestream?otp=1**");
  const jobs =
    await sql`SELECT order_id,status FROM delivery_jobs WHERE recipient=${mainEmail} AND kind='STREAM_ACCESS_RESEND'`;
  assert.equal(jobs.length, 1);
  const [accessCode] =
    await sql`SELECT code_encrypted FROM stream_access_codes WHERE order_id=${jobs[0].order_id}`;
  const otp = decryptStreamAccessCode(
    accessCode.code_encrypted,
    process.env.STREAM_ACCESS_CODE_SECRET,
    jobs[0].order_id,
  );
  assert.match(otp, /^\d{6}$/);
  await page.locator('input[name="destination"]').fill(mainEmail);
  await page
    .locator('input[name="code"]')
    .fill(otp === "000000" ? "111111" : "000000");
  await page.locator("form button").first().click();
  await page.waitForURL("**invalid=1", { waitUntil: "domcontentloaded" });
  await page.locator('input[name="destination"]').fill(mainEmail);
  await page.locator('input[name="code"]').fill(otp);
  await page.locator("form button").first().click();
  await page.waitForURL(base.origin + "/livestream", {
    waitUntil: "domcontentloaded",
  });
  await page.getByText(/Akses terverifikasi|Access verified/).waitFor();
  const cookies = await anonymous.cookies();
  assert.ok(
    cookies.some(
      (cookie) => cookie.name === "sof_stream_claim" && cookie.httpOnly,
    ),
  );
  const claimHash = hash(
    cookies.find((cookie) => cookie.name === "sof_stream_claim").value,
  );
  const [session] =
    await sql`SELECT expires_at FROM claim_sessions WHERE token_hash=${claimHash}`;
  assert.ok(
    new Date(session.expires_at).getTime() - Date.now() > 5 * 60 * 60 * 1000,
  );
  const mainToken = await page.evaluate(() =>
    sessionStorage.getItem("sof_stream_session"),
  );
  // Exercise the real authenticated route and UI on local fixtures. Never enable payments.
  const stage=await page.locator(".stream-frame").elementHandle();
  const panel=page.locator(".lgift");
  await panel.locator(".give").first().click({timeout:15000});
  const drawer=panel.locator("dialog");
  await drawer.locator("[name=name]").fill("Keluarga Test");
  await drawer.locator("[name=email]").fill(otherEmail);
  await drawer.locator("[inputmode=numeric]").fill("12345");
  await drawer.locator("input[type=checkbox]").first().check();
  await drawer.locator("form .give").first().click();
  await drawer.getByRole("alert").filter({hasText:/sama dengan|bought your/}).waitFor({timeout:10000});
  await drawer.locator("[name=email]").fill(mainEmail);
  for(const width of [360,390,768,1280,1440]){
   await page.setViewportSize({width,height:844});
   assert.ok(await drawer.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
   if(process.env.SOF_SHOTS && [390,1280].includes(width)){
    await drawer.locator("[name=email]").fill("");
    await drawer.evaluate(el=>el.scrollTop=0);
    await page.screenshot({path:process.env.SOF_SHOTS+"/live-"+width+".png"});
   }
  }
  await page.keyboard.press("Escape");
  const [gift]=await sql`INSERT INTO donations(campaign_id,event_id,donor_digest,source,donor_name,donor_email,amount,price_mode,program_slug,contribution_tier,anonymous,publish)
   SELECT id,event_id,${hash(mainEmail)},'LIVE','Keluarga Test',${mainEmail},12345,'CUSTOM_AMOUNT','live','Donasi Livestream',false,true FROM donation_campaigns WHERE event_id=${eventId} LIMIT 1 RETURNING id`;
  await panel.locator(":scope > button").first().click();
  await drawer.locator(".past").first().click({timeout:10000});
  await drawer.locator("input[name=proof]").waitFor();
  await sql`UPDATE donations SET status='VERIFIED',verified_at=now() WHERE id=${gift.id}`;
  await page.evaluate(()=>document.dispatchEvent(new Event("visibilitychange")));
  const download=page.waitForEvent("download",{timeout:22000});
  await drawer.getByRole("button",{name:/Unduh bukti donasi|Download receipt/}).click({timeout:19000});
  assert.ok((await download).suggestedFilename().endsWith(".pdf"));
  await page.keyboard.press("Escape");
  await panel.locator("ol li").filter({hasText:"Keluarga Test"}).first().waitFor({state:"attached",timeout:20000});
  assert.ok(await stage.evaluate(el=>el.isConnected));
  assert.equal(await page.evaluate(()=>sessionStorage.getItem("sof_stream_session")),mainToken);
  console.log("Live donation: verified email mismatch, drawer, history, private receipt, ranking, stable session and frame.");
  await sql`UPDATE claim_sessions SET created_at=created_at-interval '3 hours',
    expires_at=expires_at-interval '3 hours' WHERE token_hash=${claimHash}`;
  const renewal = await access(anonymous, { session: mainToken });
  assert.equal(renewal.status, 200);
  assert.equal(renewal.cache, "private, no-store");
  assert.equal(renewal.body.config.videoId, undefined);
  assert.equal(renewal.body.playback, null);
  await page.close();

  const second = await guest();
  await claim(second, mainEmail);
  const moved = await access(second);
  assert.equal(moved.status, 200);
  assert.equal(moved.body.limit, 2);
  assert.equal((await access(second)).body.session, moved.body.session);
  assert.equal(
    (await access(anonymous, { session: moved.body.session })).status,
    409,
  );
  await sql.begin(async tx => {
    await tx`UPDATE order_items SET quantity=2 WHERE order_id=${main.orderId}`;
    await tx`UPDATE order_items SET quantity=3 WHERE order_id=${duplicate.orderId}`;
  });
  const guests = await Promise.all(
    Array.from({ length: 50 }, async () => {
      const c = await guest();
      await claim(c, mainEmail);
      return c;
    }),
  );
  const load = await Promise.all(guests.map((c) => access(c)));
  assert.equal(load.filter((r) => r.status === 200).length, 3);
  assert.equal(
    load.filter((r) => r.body.error === "SESSION_LIMIT_REACHED").length,
    47,
  );
  const full = load.findIndex((r) => r.status === 409);
  const first = load[full].body.devices[0];
  const takeover = await access(guests[full], { endDevice: first.id });
  assert.equal(takeover.status, 200);
  assert.ok(takeover.body.session);
  assert.equal(takeover.body.devices.length, 5);
  assert.equal((await access(guests[full])).status, 200);
  assert.equal(
    (await access(anonymous, { session: mainToken })).body.error,
    "SESSION_ENDED",
  );
  console.log(
    "52 clients, five slots, 47 denied. Explicit logout and reuse passed.",
  );
  const additional = await order("Additional " + tag, mainEmail.toUpperCase());
  await sql`UPDATE order_items SET quantity=2 WHERE order_id=${additional.orderId}`;
  const deniedClients=guests.filter((_,index)=>index!==full&&load[index].status===409);
  const upgraded=await Promise.all(deniedClients.map(ctx=>access(ctx)));
  assert.equal(upgraded.filter(r=>r.status===200).length,2);
  assert.ok(upgraded.every(r=>r.body.limit===7));
  assert.equal((await access(second)).body.devices.length,7);
  await sql`UPDATE orders SET status='REFUNDED' WHERE id=${additional.orderId}`;
  assert.equal((await access(second)).body.devices.length,5);
  console.log("5 to 7 devices and back to 5 after refund passed.");
  const recoveryClient = await guest();
  const recoveryPage = await recoveryClient.newPage();
  await recoveryPage.goto(base.origin + "/livestream");
  await recoveryPage.locator("[name=destination]").fill(otherEmail);
  await recoveryPage
    .getByRole("button", {
      name: /Minta kode pemulihan|Request a one-time recovery/,
    })
    .click();
  await recoveryPage.waitForURL("**recovery=1&otp=1");
  const [queued] =
    await sql`select payload from delivery_jobs where recipient=${otherEmail} and kind='LIVESTREAM_OTP' and status='PENDING'`;
  assert.ok(queued && /^\d{6}$/.test(queued.payload.code));
  const submitRecovery = async (p) => {
    await p.locator("[name=destination]").fill(otherEmail);
    await p.locator("[name=code]").fill(queued.payload.code);
    await p.locator("form button").first().click();
  };
  await submitRecovery(recoveryPage);
  await recoveryPage.waitForURL(base.origin + "/livestream");
  await recoveryPage.getByText(/Akses terverifikasi|Access verified/).waitFor();
  await recoveryPage.close();
  const recovered = await access(recoveryClient);
  assert.equal(recovered.status, 200);
  const signOut = await access(recoveryClient, {
    endDevice: recovered.body.devices.find((d) => d.own).id,
  });
  assert.equal(signOut.body.error, "DEVICE_ENDED");
  assert.equal((await access(recoveryClient)).status, 401);
  const replay = await recoveryClient.newPage();
  await replay.goto(base.origin + "/livestream?recovery=1&otp=1");
  await submitRecovery(replay);
  await replay.waitForURL("**invalid=1");
  assert.equal((await access(recoveryClient)).status, 401);
  await replay.close();
  console.log("Single-use recovery, explicit logout and denied replay passed.");
  const otherGuest = await guest();
  const concurrentGuest = await guest();
  await claim(otherGuest, otherEmail);
  await claim(concurrentGuest, otherEmail);
  const fitsOne = await Promise.all([
    access(otherGuest),
    access(concurrentGuest),
  ]);
  assert.deepEqual(fitsOne.map((result) => result.status).sort(), [200, 409]);
  const otherSessionIdx = fitsOne.findIndex((result) => result.status === 200);
  const otherContext = otherSessionIdx === 0 ? otherGuest : concurrentGuest;
  const otherToken = fitsOne[otherSessionIdx].body.session;

  console.log("Livestream session ownership and concurrency verified.");
  await operator.goto(base.origin + `/admin/livestream?query=${tag}#buyers`, {
    waitUntil: "domcontentloaded",
  });
  const labels = await operator.locator("#buyers table").innerText();
  assert.match(labels, new RegExp("Guest " + tag));
  assert.match(labels, new RegExp("Repeat " + tag));
  assert.match(labels, new RegExp("Other " + tag));
  assert.doesNotMatch(labels, new RegExp("Pending " + tag));
  const sessions = await operator.locator("#sessions").innerText();
  assert.match(sessions, new RegExp(mainEmail));
  assert.match(sessions, new RegExp(otherEmail));
  const row = operator.locator("#buyers tbody tr", { hasText: "Guest " + tag });
  const repeat = operator.locator("#buyers tbody tr", {
    hasText: "Repeat " + tag,
  });
  await repeat.locator("[name=reason]").fill("Partial withdrawal test");
  await repeat.locator("[name=units]").fill("1");
  await repeat.locator("[name=confirm]").check();
  await repeat.locator("button").click();
  await operator.waitForURL("**saved=revoked#buyers");
  assert.equal(
    (await access(second, { session: moved.body.session })).body.limit,
    4,
  );
  await operator.goto(
    base.origin + "/admin/livestream?query=" + tag + "#buyers",
  );
  await row.locator("[name=units]").fill("2");
  await row.locator("[name=reason]").fill("Full withdrawal test");
  await row.locator("[name=confirm]").check();
  await row.locator("button").click();
  await operator.waitForURL("**saved=revoked#buyers", {
    waitUntil: "domcontentloaded",
  });
  const [revoked] =
    await sql`SELECT active,revoked_at FROM stream_entitlements WHERE id=${main.entitlementId}`;
  assert.equal(revoked.active, false);
  assert.ok(revoked.revoked_at);
  assert.equal(
    (await access(second, { session: moved.body.session })).body.limit,
    2,
  );
  await operator.goto(base.origin+"/admin/livestream?query="+tag+"#buyers");
  const restore = row.locator("form").filter({has:operator.locator("[name=units]")});
  await restore.locator("[name=units]").fill("1");
  await restore.locator("[name=reason]").fill("Restore access after review");
  await restore.locator("[name=confirm]").check();
  await restore.locator("button").click();
  await operator.waitForURL("**saved=restored#buyers");
  assert.equal((await access(second)).body.limit,3);
  const [stillValid] =
    await sql`SELECT active FROM stream_entitlements WHERE id=${duplicate.entitlementId}`;
  assert.equal(stillValid.active, true);
  assert.equal(
    (await access(otherContext, { session: otherToken })).status,
    200,
  );

  await sql`UPDATE orders SET status='REFUNDED' WHERE id=${other.orderId}`;
  assert.equal(
    (await access(otherContext, { session: otherToken })).body.error,
    "LIVESTREAM_ENTITLEMENT_REQUIRED",
  );
  const [revokedAfterRefund] =
    await sql`SELECT active FROM stream_entitlements WHERE id=${other.entitlementId}`;
  assert.equal(revokedAfterRefund.active, false);
  console.log(
    "Livestream E2E passed: email code, entitlement scope, parallel sessions, transfer, operator access and refund revocation.",
  );
} finally {
  await browser.close();
  await sql.begin(async (tx) => {
    await tx`UPDATE site_settings SET value=${tx.json(originalStream.value)} WHERE key='stream'`;
    await tx`UPDATE site_settings SET value=${tx.json(giving.value)} WHERE key='giving'`;
    await tx`DELETE FROM delivery_jobs WHERE donation_id IN (SELECT id FROM donations WHERE donor_digest=${hash(mainEmail)})`;
    await tx`DELETE FROM donations WHERE donor_digest=${hash(mainEmail)}`;
    await tx`DELETE FROM delivery_jobs WHERE order_id=ANY(${orderIds}::uuid[])`;
    await tx`DELETE FROM stream_viewer_sessions WHERE entitlement_id IN (SELECT id FROM stream_entitlements WHERE order_id=ANY(${orderIds}::uuid[]))`;
    await tx`DELETE FROM claim_otps WHERE destination_hash=${hash("false:" + eventId + ":" + hash(otherEmail))}`;
    await tx`DELETE FROM claim_sessions WHERE destination_hash=ANY(${[hash(mainEmail), hash(otherEmail)]}::text[])`;
    await tx`DELETE FROM claim_otps WHERE destination_hash=ANY(${[hash(mainEmail), hash(otherEmail)]}::text[])`;
    await tx`DELETE FROM audit_logs WHERE actor_id=ANY(${staffIds}::uuid[]) OR (action='STREAM_SESSION_TAKEOVER' AND details->>'guest'='true' AND details->>'fixture'=${tag})`;
    await tx`DELETE FROM stream_entitlements WHERE order_id=ANY(${orderIds}::uuid[])`;
    await tx`DELETE FROM order_items WHERE order_id=ANY(${orderIds}::uuid[])`;
    await tx`DELETE FROM orders WHERE id=ANY(${orderIds}::uuid[])`;
    await tx`DELETE FROM sessions WHERE user_id=ANY(${staffIds}::uuid[])`;
    await tx`DELETE FROM users WHERE id=ANY(${staffIds}::uuid[])`;
  });
  await sql.end();
}
