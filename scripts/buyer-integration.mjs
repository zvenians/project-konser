import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  assertIntegrationEnvironment,
  assertTestStorage,
  restrictBrowserNetwork,
} from "./s3-test-server.mjs";
import { PDFDocument } from "pdf-lib";
import { chromium } from "playwright";
import postgres from "postgres";
import { browserLaunchOptions } from "./browser-launch.mjs";

const { app, database: db, endpoint } = assertIntegrationEnvironment();
const liveWhatsApp = process.env.CONFIRM_LIVE_WHATSAPP_TEST === "AUTHORIZED_TEST_RECIPIENT";
if (liveWhatsApp) assert.equal(db.pathname, "/sof_operations_test");
await assertTestStorage(endpoint);
const { putPrivateObject, openPrivateObject, deletePrivateObject } =
  await import("../lib/private-storage.ts");
const fixtureFile = process.env.READONLY_PDF_FIXTURES;
const readonlyFixtures = fixtureFile
  ? JSON.parse(await readFile(fixtureFile, "utf8"))
  : null;
if (readonlyFixtures) assert.equal(readonlyFixtures.length, 2);

const token = () => randomBytes(32).toString("base64url");
const hash = (value) => createHash("sha256").update(value).digest("hex");
const track = token();
const signedOrder = token();
const signedSingle = token();
const signedExpired = token();
const orderId = randomUUID();
const objectKeys = [];
const original = [];
const ticketIds = [];
const sql = postgres(db.href);
let browser;
const qr = liveWhatsApp ? "087810933977" : "081" + String(randomBytes(4).readUInt32BE() % 1_000_000_000).padStart(9, "0");

try {
  browser = await chromium.launch(browserLaunchOptions());
  const [category] =
    await sql`SELECT id,name,price FROM ticket_classes WHERE mode='VENUE' ORDER BY price DESC LIMIT 1`;
  await sql`INSERT INTO orders(id,idempotency_key,total,expires_at,buyer_name,buyer_phone,buyer_email,guest_token_hash,status)
    VALUES (${orderId},${randomUUID()},${Number(category.price) * 2},now()+interval '1 day','Buyer Fixture',${"+62" + qr.slice(1)},'buyer-fixture@example.test',${hash(track)},'CONFIRMED')`;
  const [item] =
    await sql`INSERT INTO order_items(order_id,class_id,quantity,unit_price) VALUES (${orderId},${category.id},2,${category.price}) RETURNING id`;
  for (let i = 0; i < 2; i++) {
    let fileKey;
    if (readonlyFixtures) {
      const fixture = readonlyFixtures[i];
      assert.match(
        fixture.file_key,
        /^(?:r2:)?(?:tickets\/[a-f0-9-]+\/[a-f0-9-]+|tickets-revisions\/[a-f0-9-]+\/(VVIP|VIP|GOLD|SILVER|REGULER)\/\1-[1-9][0-9]{0,2})\.pdf$/,
      );
      assert.match(fixture.file_hash, /^[a-f0-9]{64}$/);
      original.push(
        await readFile(
          join(dirname(fixtureFile), `readonly-pdf-fixture-${i}.pdf`),
        ),
      );
      assert.equal(hash(original[i]), fixture.file_hash);
      fileKey = fixture.file_key;
    } else {
      const bytes = await PDFDocument.create();
      bytes.addPage().drawText("PDF FIXTURE " + i);
      original.push(Buffer.from(await bytes.save()));
      const object = await putPrivateObject(
        `buyer-test/${orderId}/${i}.pdf`,
        original[i],
        {
          contentType: "application/pdf",
        },
      );
      assert.equal(object.key, `r2:buyer-test/${orderId}/${i}.pdf`);
      objectKeys.push(object.key);
      const stored = await openPrivateObject(object.key);
      assert.ok(stored);
      assert.equal(stored.size, original[i].length);
      assert.equal(stored.contentType, "application/pdf");
      assert.deepEqual(
        Buffer.from(await new Response(stored.stream).arrayBuffer()),
        original[i],
      );
      fileKey = object.key;
    }
    const [ticket] =
      await sql`INSERT INTO ticket_inventory(class_id,file_key,file_hash,barcode,status,original_name)
      VALUES (${category.id},${fileKey},${hash(original[i])},${orderId + i},'SOLD','official-ticket.pdf') RETURNING id`;
    ticketIds.push(ticket.id);
    await sql`INSERT INTO ticket_allocations(ticket_id,item_id) VALUES (${ticket.id},${item.id})`;
  }
  await sql`INSERT INTO ticket_download_tokens(token_hash,order_id,ticket_id,expires_at) VALUES
    (${hash(signedOrder)},${orderId},NULL,now()+interval '1 hour'),
    (${hash(signedSingle)},${orderId},${ticketIds[0]},now()+interval '1 hour'),
    (${hash(signedExpired)},${orderId},NULL,now()-interval '1 hour')`;
  await sql`INSERT INTO delivery_jobs(order_id,channel,kind,recipient,status) VALUES
    (${orderId},'EMAIL','ORDER_FULFILLMENT','buyer-fixture@example.test','SENT')`;

  const browserContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  await restrictBrowserNetwork(browserContext);
  const guest = await browserContext.newPage();
  const strangerContext = await browser.newContext();
  await restrictBrowserNetwork(strangerContext);
  const stranger = await strangerContext.newPage();
  for (const page of [guest, stranger]) {
    page.setDefaultTimeout(90000);
    page.setDefaultNavigationTimeout(90000);
  }
  const trackingUrl = app.origin + "/orders/" + orderId + "?access=" + track;
  await guest.goto(trackingUrl);
  await guest.getByRole("button", {name:"Buka pesanan pribadi"}).click();
  await guest.waitForURL(url => url.pathname === "/orders/" + orderId && !url.search);
  const dialog = guest.getByRole("dialog");
  await dialog.getByRole("heading", { name: "Pembayaran berhasil" }).waitFor();
  await dialog.getByText("Diterima penyedia", { exact: true }).waitFor();
  assert.equal(
    await guest.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
  );

  const bulk = app.origin + "/api/tickets/order/" + orderId;
  const [download] = await Promise.all([
    guest.waitForEvent("download"),
    dialog.getByRole("link", { name: "Unduh semua (ZIP)" }).click(),
  ]);
  assert.match(
    download.suggestedFilename(),
    /^Symphony-of-Faith-[a-f0-9]{8}\.zip$/,
  );
  const zip = await readFile(await download.path());
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
  assert.equal(zip.readUInt16LE(zip.length - 12), 2);
  let cursor = zip.readUInt32LE(zip.length - 6);
  const decoded = [];
  for (let i = 0; i < 2; i++) {
    assert.equal(zip.readUInt32LE(cursor), 0x02014b50);
    const length = zip.readUInt16LE(cursor + 28);
    const start = zip.readUInt32LE(cursor + 42) + 30 + length;
    const size = zip.readUInt32LE(cursor + 24);
    assert.equal(
      zip.toString("utf8", cursor + 46, cursor + 46 + length),
      `0${i + 1}-official-ticket.pdf`,
    );
    decoded.push(zip.subarray(start, start + size));
    cursor += 46 + length;
  }
  assert.deepEqual(
    decoded.map((pdf) => hash(pdf)).sort(),
    original.map((pdf) => hash(pdf)).sort(),
  );

  await guest.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await guest.getByRole("link", { name: "Unduh semua (ZIP)" }).waitFor();
  await guest.reload();
  assert.equal(await dialog.isVisible(), false);
  await stranger.goto(app.origin + "/orders/" + orderId);
  await stranger.getByRole("heading", { name: /Tautan pesanan tidak tersedia|Order link unavailable/ }).waitFor();
  assert.equal(await stranger.locator("main input[name=accessToken], main input[type=file], main .order-sheet, main .qris-payment-card").count(), 0);
  assert.doesNotMatch(await stranger.locator("main").innerText(), /buyer-fixture@example\.test|Buyer Fixture/);
  assert.equal(await stranger.getByText("Buyer Fixture").count(), 0);
  assert.equal((await stranger.request.get(bulk)).status(), 404);
  assert.equal(
    (await stranger.request.get(bulk + "?token=" + signedSingle)).status(),
    404,
    "A scoped PDF token may not bulk download",
  );
  assert.equal(
    (await stranger.request.get(bulk + "?token=" + signedExpired)).status(),
    404,
  );
  assert.equal(
    (await stranger.request.get(bulk + "?token=" + signedOrder)).status(),
    200,
  );
  assert.equal(
    (await stranger.request.get(bulk + "?access=" + token())).status(),
    404,
  );
  const individual = app.origin + "/api/tickets/" + ticketIds[0];
  assert.equal((await stranger.request.get(individual)).status(), 404);
  assert.equal(
    (
      await stranger.request.get(individual + "?token=" + signedSingle)
    ).status(),
    200,
  );
  assert.deepEqual(
    await (await guest.request.get(individual + "?access=" + track)).body(),
    original[0],
  );

  const english = await browser.newContext();
  await restrictBrowserNetwork(english);
  await english.addCookies([
    { name: "sof_locale", value: "en", url: app.origin },
    { name: "sof_guest_order", value: track, url: app.origin },
  ]);
  const en = await english.newPage();
  en.setDefaultTimeout(90000);
  en.setDefaultNavigationTimeout(90000);
  await en.goto(app.origin + "/orders/" + orderId + "?access=" + token());
  await en
    .getByRole("dialog")
    .getByRole("heading", { name: "Payment verified" })
    .waitFor();
  await en
    .getByRole("dialog")
    .getByText("Accepted by provider", { exact: true })
    .waitFor();
  assert.equal((await en.request.get(bulk)).status(), 200);
  const claimContext = await browser.newContext();
  await restrictBrowserNetwork(claimContext);
  const claimant = await claimContext.newPage();
  claimant.setDefaultTimeout(90000);
  await claimant.goto(app.origin + "/claim-ticket");
  await claimant
    .locator("form")
    .filter({
      has: claimant.locator('input[name="channel"][value="WHATSAPP"]'),
    })
    .locator('input[name="destination"]')
    .fill(qr);
  await claimant
    .getByRole("button", { name: "Kirim OTP WhatsApp", exact: true })
    .click();
  await claimant.waitForURL("**/claim-ticket?otp=1**");
  const [queuedOtp] =
    await sql`SELECT id,dispatch_key,channel,kind,recipient,payload,status,attempts FROM delivery_jobs WHERE order_id=${orderId} AND kind='TICKET_OTP' ORDER BY created_at DESC LIMIT 1`;
  assert.ok(queuedOtp);
  assert.equal(queuedOtp.status, "PENDING");
  assert.equal(queuedOtp.attempts, 0);
  const otp = queuedOtp.payload.code;
  assert.match(otp, /^\d{6}$/);
  if (liveWhatsApp) {
    const { processLiveWhatsAppClaim } = await import("./live-whatsapp-transport.mjs");
    await processLiveWhatsAppClaim(queuedOtp);
    assert.equal(process.env.REAL_TRANSACTIONS_ENABLED, "false");
    assert.notEqual(process.env.VERCEL_ENV, "production");
    const [sentOtp] = await sql`SELECT status,provider_reference,payload FROM delivery_jobs WHERE id=${queuedOtp.id}`;
    assert.ok(["SENT", "DELIVERED"].includes(sentOtp.status));
    assert.ok(typeof sentOtp.provider_reference === "string" && sentOtp.provider_reference.trim());
    assert.deepEqual(sentOtp.payload, {}, "The worker must erase the accepted OTP payload");
  }
  await claimant.locator('input[name="destination"]').fill(qr);
  await claimant
    .locator('input[name="code"]')
    .fill(otp === "000000" ? "111111" : "000000");
  await claimant
    .getByRole("button", { name: "Verifikasi", exact: true })
    .click();
  await claimant.waitForURL("**invalid=1");
  await claimant.locator('input[name="destination"]').fill(qr);
  await claimant.locator('input[name="code"]').fill(otp);
  await claimant
    .getByRole("button", { name: "Verifikasi", exact: true })
    .click();
  await claimant.waitForURL(app.origin + "/claim-ticket?verified=1");
  await claimant
    .getByRole("heading", { name: "Tiket terverifikasi", exact: true })
    .waitFor();
  assert.equal(await claimant.locator(".claimed-tickets a").count(), 2);
  const claimedPdf = await claimant.request.get(individual);
  assert.equal(claimedPdf.status(), 200);
  assert.deepEqual(await claimedPdf.body(), original[0]);
  assert.equal((await stranger.request.get(individual)).status(), 404);
  await claimant.context().addCookies([{name:"sof_locale",value:"en",url:app.origin}]);
  await claimant.reload();
  await claimant.getByRole("heading",{name:"Verified tickets",exact:true}).waitFor();
  assert.equal(await claimant.locator(".claimed-tickets a").count(),2);
  console.log(
    liveWhatsApp
      ? "Ticket claim passed: authorized WhatsApp OTP accepted by provider, wrong code denied, actual queued code claims only owned PDFs with exact bytes."
      : "Ticket claim passed: WhatsApp OTP queued without sending, wrong code denied, correct code claims only owned PDFs with exact bytes.",
  );
  console.log(
    "Buyer browser test passed: responsive modal, Escape, bilingual delivery status, byte-identical PDFs in ZIP, and private access boundaries.",
  );
} finally {
  await browser?.close();
  try {
    await sql`DELETE FROM delivery_jobs WHERE order_id=${orderId}`;
    await sql`DELETE FROM claim_sessions WHERE destination_hash=${hash("+62" + qr.slice(1))}`;
    await sql`DELETE FROM claim_otps WHERE destination_hash=${hash("+62" + qr.slice(1))}`;
    await sql`DELETE FROM ticket_download_tokens WHERE order_id=${orderId}`;
    await sql`DELETE FROM ticket_allocations WHERE ticket_id=ANY(${ticketIds}::uuid[])`;
    await sql`DELETE FROM ticket_inventory WHERE id=ANY(${ticketIds}::uuid[])`;
    await sql`DELETE FROM order_items WHERE order_id=${orderId}`;
    await sql`DELETE FROM orders WHERE id=${orderId}`;
  } finally {
    try {
      // Only generated keys are owned here; read-only fixture objects are never deleted.
      for (const key of objectKeys) {
        assert.ok(key.startsWith(`r2:buyer-test/${orderId}/`));
        await deletePrivateObject(key);
        assert.equal(await openPrivateObject(key), null);
      }
    } finally {
      await sql.end();
    }
  }
}
