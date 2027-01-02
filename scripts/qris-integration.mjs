import assert from "node:assert/strict";
import { createHash, randomUUID, randomBytes } from "node:crypto";
import { chromium } from "playwright";
import { PDFDocument } from "pdf-lib";
import postgres from "postgres";
import {
  assertIntegrationEnvironment,
  assertTestStorage,
  restrictBrowserNetwork,
} from "./s3-test-server.mjs";
import { browserLaunchOptions } from "./browser-launch.mjs";
import { mkdir } from "node:fs/promises";
import { decryptStreamAccessCode } from "../lib/stream-access-code-crypto.ts";

const { app: base, database, endpoint } = assertIntegrationEnvironment();
await assertTestStorage(endpoint);
const { putPrivateObject, openPrivateObject, deletePrivateObject } =
  await import("../lib/private-storage.ts");
const sql = postgres(database.href);
let browser;
const tag = randomUUID();
const objectKeys = [];
const screenshots = process.env.SOF_EVIDENCE_DIR
  ? process.env.SOF_EVIDENCE_DIR + "/screenshots"
  : "artifacts/screenshots";
const guestToken = randomBytes(32).toString("base64url");
const donationToken = randomBytes(32).toString("base64url");
const hash = (value) => createHash("sha256").update(value).digest("hex");
let orderId;
let donationId;
let staffId;
let ticketId;
let streamTicketId;
let mappingBefore;
let streamClassId;

try {
  browser = await chromium.launch(browserLaunchOptions());
  const guestContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const financeContext = await browser.newContext();
  const strangerContext = await browser.newContext();
  for (const context of [guestContext, financeContext, strangerContext]) {
    await restrictBrowserNetwork(context);
    await context.addCookies([
      { name: "sof_locale", value: "id", url: base.origin },
    ]);
  }
  const guest = await guestContext.newPage();
  const finance = await financeContext.newPage();
  for (const page of [guest, finance]) {
    page.setDefaultNavigationTimeout(90000);
    page.setDefaultTimeout(90000);
  }
  const session = randomUUID();
  const [staff] =
    await sql`INSERT INTO users(name,email,password_hash,role) VALUES ('QRIS test',${tag + "@example.test"},'unused','FINANCE') RETURNING id`;
  staffId = staff.id;
  await sql`INSERT INTO sessions VALUES (${createHash("sha256").update(session).digest("hex")},${staff.id},now()+interval '1 hour')`;
  await finance
    .context()
    .addCookies([{ name: "sof_session", value: session, url: base.origin }]);
  const classes =
    await sql`SELECT id,event_id,mode,price FROM ticket_classes WHERE (mode='VENUE' AND name='VVIP') OR (mode='LIVESTREAM' AND name='Simfoni Setia')`;
  assert.equal(
    classes.length,
    2,
    "Seed the official catalog in the isolated test database first",
  );
  const streamClass = classes.find((c) => c.mode === "LIVESTREAM");
  streamClassId = streamClass.id;
  [mappingBefore] =
    await sql`SELECT pdf_class_id,pdf_units_per_unit,venue_admission FROM ticket_classes WHERE id=${streamClassId}`;
  await sql`UPDATE ticket_classes SET pdf_class_id=${classes.find((c) => c.mode === "VENUE").id},pdf_units_per_unit=1,venue_admission=false WHERE id=${streamClassId}`;
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Isolated QRIS fixture " + tag);
  const bytes = Buffer.from(await pdf.save());
  const object = await putPrivateObject("qris-test/" + tag + ".pdf", bytes, {
    contentType: "application/pdf",
  });
  assert.equal(object.key, "r2:qris-test/" + tag + ".pdf");
  objectKeys.push(object.key);
  const stored = await openPrivateObject(object.key);
  assert.ok(stored);
  assert.deepEqual(
    Buffer.from(await new Response(stored.stream).arrayBuffer()),
    bytes,
  );
  const [ticket] =
    await sql`INSERT INTO ticket_inventory(class_id,file_key,file_hash,barcode,status)
    VALUES (${classes.find((c) => c.mode === "VENUE").id},${object.key},${hash(bytes)},${tag},'RESERVED') RETURNING id`;
  ticketId = ticket.id;
  const streamPdf = await PDFDocument.create();
  streamPdf.addPage().drawText("Isolated livestream pool fixture " + tag);
  const streamBytes = Buffer.from(await streamPdf.save());
  const streamObject = await putPrivateObject(
    "qris-test/" + tag + "-stream.pdf",
    streamBytes,
    { contentType: "application/pdf" },
  );
  objectKeys.push(streamObject.key);
  const [streamTicket] =
    await sql`INSERT INTO ticket_inventory(class_id,file_key,file_hash,barcode,status) VALUES(${classes.find((c) => c.mode === "VENUE").id},${streamObject.key},${hash(streamBytes)},${tag + "-stream"},'RESERVED') RETURNING id`;
  streamTicketId = streamTicket.id;
  // Test the payment lifecycle without bypassing or seeding production sales readiness.
  orderId = randomUUID();
  const total = classes.reduce((sum, c) => sum + Number(c.price), 0);
  await sql`INSERT INTO orders(id,idempotency_key,total,expires_at,buyer_name,buyer_phone,buyer_email,guest_token_hash,status)
    VALUES (${orderId},${randomUUID()},${total},now()+interval '1 day','QRIS Test','+6281200000000','test@example.test',${hash(guestToken)},'PENDING')`;
  for (const category of classes) {
    const [item] =
      await sql`INSERT INTO order_items(order_id,class_id,quantity,unit_price,email_only)
      VALUES (${orderId},${category.id},1,${category.price},${category.mode === "LIVESTREAM"}) RETURNING id`;
    if (category.mode === "VENUE")
      await sql`INSERT INTO ticket_allocations(ticket_id,item_id) VALUES (${ticketId},${item.id})`;
    else {
      await sql`INSERT INTO stream_entitlements(user_id,event_id,order_id) VALUES (NULL,${category.event_id},${orderId})`;
    }
  }
  await guestContext.addCookies([
    { name: "sof_guest_order", value: guestToken, url: base.origin },
  ]);
  const tracking = base.origin + "/orders/" + orderId + "?access=" + guestToken;
  await guest.goto(tracking);
  await guest.waitForFunction(
    () => {
      const image = document.querySelector(".qris-image-shell img");
      return image?.complete && image.naturalWidth === 1400;
    },
    undefined,
    { timeout: 90000 },
  );
  assert.equal(
    await guest
      .locator(".qris-image-shell img")
      .evaluate((img) => img.complete && img.naturalWidth === 1400),
    true,
  );
  await mkdir(screenshots, { recursive: true });
  for (const width of [360, 390, 768, 1024, 1440]) {
    await guest.setViewportSize({ width, height: 900 });
    assert.equal(
      await guest.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
      JSON.stringify(
        await guest.evaluate(() => ({
          width: innerWidth,
          overflow: [...document.querySelectorAll("main *")]
            .filter((e) => e.getBoundingClientRect().right > innerWidth + 1)
            .map((e) => [
              e.tagName,
              e.className,
              e.getBoundingClientRect().right,
            ]),
        })),
      ),
    );
    await guest.screenshot({
      path: screenshots + "/qris-" + width + ".png",
      fullPage: true,
    });
  }
  const stranger = await strangerContext.newPage();
  await stranger.goto(base.origin + "/orders/" + orderId);
  assert.equal(
    await stranger.locator(".order-sheet,.qris-payment-card").count(),
    0,
  );
  assert.doesNotMatch(
    await stranger.locator("main:not(.loading-stage)").innerText(),
    /QRIS Test|test@example.test/,
  );
  async function submitProof() {
    await guest
      .locator("input[type=file]")
      .setInputFiles("public/payment/ID1026651208708.png");
    await guest.locator(".proof-upload-panel button").click();
    await guest.waitForSelector(".payment-status.waiting");
    await finance.goto(
      base.origin + "/admin/transactions/" + orderId + "?q=" + orderId,
    );
  }
  await submitProof();
  await finance
    .locator("[name=rejectionReason]")
    .fill("Mohon cocokkan nominal.");
  await finance
    .getByRole("button", { name: "Tolak bukti", exact: true })
    .click();
  await finance
    .getByRole("button", { name: "Konfirmasi penolakan", exact: true })
    .click();
  await finance.waitForURL("**&result=reject");
  await guest.goto(tracking);
  assert.match(
    await guest.locator('.proof-upload-panel [role="alert"]').innerText(),
    /Nominal tidak sesuai/,
  );
  await submitProof();
  await finance
    .locator("[name=receivedAmount]")
    .fill(
      String(
        (await sql`SELECT total FROM orders WHERE id=${orderId}`)[0].total,
      ),
    );
  await finance.locator("[name=qrisReference]").fill(tag);
  const [stamp] = await sql`SELECT date_trunc('second',clock_timestamp()) AS paid_at`;
  const merchantTime = new Date(+new Date(stamp.paid_at) + 7 * 3600000)
    .toISOString();
  await finance.locator("[name=merchantPaidAt]").fill(merchantTime.slice(0, 16));
  await finance.locator("[name=merchantSecond]").selectOption(merchantTime.slice(17, 19));
  if(await finance.locator("[name=boundaryConfirmed]").count())await finance.locator("[name=boundaryConfirmed]").check();
  await finance.locator("[name=merchantConfirmed]").check();
  await finance
    .getByRole("button", { name: "Setujui pembayaran", exact: true })
    .click();
  await finance
    .getByRole("button", { name: "Konfirmasi persetujuan", exact: true })
    .click();
  await finance.waitForURL("**&result=approve");
  const [receiptTime] = await sql`SELECT merchant_paid_at FROM bank_receipts
    WHERE source_type='ORDER' AND source_id=${orderId}`;
  assert.equal(+new Date(receiptTime.merchant_paid_at), +new Date(stamp.paid_at));
  await guest.goto(tracking);
  assert.equal(
    (await sql`SELECT status FROM orders WHERE id=${orderId}`)[0].status,
    "CONFIRMED",
  );
  assert.equal(
    (
      await sql`SELECT count(*)::int n FROM ticket_allocations a JOIN order_items i ON i.id=a.item_id WHERE i.order_id=${orderId}`
    )[0].n,
    1,
  );
  const [access] =
    await sql`SELECT code_encrypted,expires_at FROM stream_access_codes WHERE order_id=${orderId}`;
  assert.equal(
    new Date(access.expires_at).toISOString(),
    "2027-03-07T15:00:00.000Z",
  );
  const accessCode = decryptStreamAccessCode(
    access.code_encrypted,
    process.env.STREAM_ACCESS_CODE_SECRET || process.env.CRON_SECRET,
    orderId,
  );
  assert.match(accessCode, /^\d{6}$/);
  const streamGuest = await guestContext.newPage();
  await streamGuest.goto(base.origin + "/livestream");
  await streamGuest.locator("[name=destination]").fill("wrong@example.test");
  await streamGuest.locator("[name=code]").fill(accessCode);
  await streamGuest
    .getByRole("button", { name: "Buka ruang tayang", exact: true })
    .click();
  await streamGuest.waitForURL("**invalid=1");
  for (let attempt = 0; attempt < 2; attempt++) {
    await streamGuest.goto(base.origin + "/livestream");
    await streamGuest.locator("[name=destination]").fill("test@example.test");
    await streamGuest.locator("[name=code]").fill(accessCode);
    await streamGuest
      .getByRole("button", { name: "Buka ruang tayang", exact: true })
      .click();
    await streamGuest.waitForSelector(".stream-room");
    assert.ok(
      (await guestContext.cookies()).some((c) => c.name === "sof_stream_claim"),
    );
    await guestContext.clearCookies({ name: "sof_stream_claim" });
  }
  await sql`UPDATE stream_entitlements SET active=false,revoked_at=now() WHERE order_id=${orderId}`;
  await streamGuest.goto(base.origin + "/livestream");
  await streamGuest.locator("[name=destination]").fill("test@example.test");
  await streamGuest.locator("[name=code]").fill(accessCode);
  await streamGuest
    .getByRole("button", { name: "Buka ruang tayang", exact: true })
    .click();
  await streamGuest.waitForURL("**invalid=1");
  await sql`UPDATE stream_entitlements SET active=true,revoked_at=NULL WHERE order_id=${orderId}`;
  console.log(
    "Email-bound reusable six-digit stream code, event-end expiry, revoked access denial and no livestream PDF allocation passed.",
  );
  assert.equal(
    (
      await sql`SELECT count(*)::int n FROM delivery_jobs WHERE order_id=${orderId} AND status='PENDING' AND kind='ORDER_FULFILLMENT'`
    )[0].n,
    2,
  );
  assert.equal((await sql`SELECT count(*)::int n FROM delivery_jobs WHERE order_id=${orderId} AND channel='EMAIL' AND kind='STREAM_ACCESS' AND status='PENDING'`)[0].n,1);
  await assert.rejects(
    sql`INSERT INTO bank_receipts(bank_reference,amount,source_type,source_id,recorded_by) VALUES (${tag},100000,'ORDER',${randomUUID()},${staff.id})`,
    (error) => error.code === "23505",
  );
  assert.equal(
    (
      await sql`SELECT count(*)::int n FROM ticket_allocations WHERE ticket_id=${ticket.id}`
    )[0].n,
    1,
  );
  await guest.screenshot({
    path: screenshots + "/qris-confirmation.png",
    fullPage: true,
  });
  await finance.screenshot({
    path: screenshots + "/qris-admin.png",
    fullPage: true,
  });
  const download = await guest.request.get(
    base.origin + "/api/tickets/" + ticket.id,
  );
  assert.equal(download.status(), 200);
  assert.deepEqual(await download.body(), bytes);
  assert.equal(
    (
      await stranger.request.get(base.origin + "/api/tickets/" + ticket.id)
    ).status(),
    404,
  );
  console.log(
    "Fixture mixed order (UI checkout intentionally gated), private tracking, rejection, resubmission, approval, outbox, original R2 PDF and owner checks passed.",
  );
  const [campaign] =
    await sql`SELECT id FROM donation_campaigns ORDER BY id LIMIT 1`;
  assert.ok(
    campaign,
    "Seed a donation campaign in the isolated test database first",
  );
  donationId = randomUUID();
  await sql`INSERT INTO donations(id,campaign_id,idempotency_key,donor_name,donor_phone,donor_email,guest_token_hash,amount,status,program_slug,price_mode,contribution_tier)
    VALUES (${donationId},${campaign.id},${randomUUID()},'Test Donor','+6281200000000',NULL,${hash(donationToken)},12345,'PENDING','persembahan-sukacita','CUSTOM_AMOUNT','Persembahan Sukacita')`;
  await guestContext.addCookies([
    { name: "sof_guest_donation", value: donationToken, url: base.origin },
  ]);
  await guest.goto(
    base.origin + "/donations/" + donationId + "?access=" + donationToken,
  );
  await guest
    .locator("input[type=file]")
    .setInputFiles("public/payment/ID1026651208708.png");
  await guest.locator(".proof-upload-panel button").click();
  await guest.waitForSelector(".payment-status.waiting");
  await finance.goto(
    base.origin + "/admin/transactions/" + donationId + "?kind=DONATION",
  );
  await finance.locator("[name=receivedAmount]").fill("12345");
  await finance.locator("[name=qrisReference]").fill("donation-" + tag);
  await finance
    .locator("[name=merchantPaidAt]")
    .fill(new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 16));
  if(await finance.locator("[name=boundaryConfirmed]").count())await finance.locator("[name=boundaryConfirmed]").check();
  await finance.locator("[name=merchantConfirmed]").check();
  await finance
    .getByRole("button", { name: "Setujui pembayaran", exact: true })
    .click();
  await finance
    .getByRole("button", { name: "Konfirmasi persetujuan", exact: true })
    .click();
  await guest.waitForSelector(".payment-status.success", { timeout: 45000 });
  const receiptPdf = await guest.request.get(new URL(await guest.locator(".payment-status.success a[href*='/receipt']").getAttribute("href"),base).href);
  assert.equal((await receiptPdf.body()).subarray(0,4).toString(),"%PDF");
  console.log(
    "Rp12.345 donation receipt without email, proof, merchant verification and automatic customer status refresh passed.",
  );
} finally {
  await browser?.close();
  try {
    for (const [source, id] of [
      ["ORDER", orderId],
      ["DONATION", donationId],
    ]) {
      if (!id) continue;
      for (const proof of await sql`SELECT receipt_file_key FROM payment_submissions WHERE source_type=${source} AND source_id=${id}`) {
        const prefix = `r2:payment-proofs/${source === "ORDER" ? "orders" : "donations"}/${id}/`;
        assert.ok(
          proof.receipt_file_key.startsWith(prefix),
          "Refusing to delete a proof outside this run's R2 prefix",
        );
        objectKeys.push(proof.receipt_file_key);
      }
    }
    const ids = [orderId, donationId].filter(Boolean);
    if (ids.length) {
      await sql`DELETE FROM bank_receipts WHERE source_id IN ${sql(ids)}`;
      await sql`DELETE FROM payment_submissions WHERE source_id IN ${sql(ids)}`;
      await sql`DELETE FROM audit_logs WHERE resource_id IN ${sql(ids)}`;
    }
    if (orderId) {
      await sql`DELETE FROM ticket_download_tokens WHERE order_id=${orderId}`;
      await sql`DELETE FROM delivery_jobs WHERE order_id=${orderId}`;
      await sql`DELETE FROM ticket_allocations USING order_items WHERE item_id=order_items.id AND order_id=${orderId}`;
      await sql`DELETE FROM order_status_history WHERE order_id=${orderId}`;
      await sql`DELETE FROM stream_entitlements WHERE order_id=${orderId}`;
      await sql`DELETE FROM order_items WHERE order_id=${orderId}`;
      await sql`DELETE FROM orders WHERE id=${orderId}`;
    }
    if (donationId) {
      await sql`DELETE FROM delivery_jobs WHERE donation_id=${donationId}`;
      await sql`DELETE FROM donations WHERE id=${donationId}`;
    }
    if (ticketId) await sql`DELETE FROM ticket_inventory WHERE id=${ticketId}`;
    if (streamTicketId)
      await sql`DELETE FROM ticket_inventory WHERE id=${streamTicketId}`;
    if (mappingBefore)
      await sql`UPDATE ticket_classes SET pdf_class_id=${mappingBefore.pdf_class_id},pdf_units_per_unit=${mappingBefore.pdf_units_per_unit},venue_admission=${mappingBefore.venue_admission} WHERE id=${streamClassId}`;
    if (staffId) {
      await sql`DELETE FROM sessions WHERE user_id=${staffId}`;
      await sql`DELETE FROM users WHERE id=${staffId}`;
    }
    await sql`DELETE FROM qris_reference_claims WHERE reference_key IN ${sql([tag, "donation-" + tag].map((value) => value.replaceAll("-", "").toUpperCase()))}`;
  } finally {
    try {
      for (const key of new Set(objectKeys)) {
        await deletePrivateObject(key);
        assert.equal(await openPrivateObject(key), null);
      }
    } finally {
      await sql.end();
    }
  }
}
