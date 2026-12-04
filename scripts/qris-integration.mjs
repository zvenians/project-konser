import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { PDFDocument } from "pdf-lib";
import postgres from "postgres";
import { put, del } from "@vercel/blob";
import { browserLaunchOptions } from "./browser-launch.mjs";
import { mkdir } from "node:fs/promises";

const base = new URL(process.env.APP_URL);
const database = new URL(process.env.DATABASE_URL);
assert.ok(["127.0.0.1", "localhost"].includes(base.hostname));
assert.equal(database.hostname, "127.0.0.1");
assert.match(database.pathname, /^\/sof_(qris|operations)_test$/);
assert.equal(new URL(process.env.VERCEL_BLOB_API_URL).hostname, "127.0.0.1");
assert.equal(
  process.env.BLOB_READ_WRITE_TOKEN,
  "vercel_blob_rw_sofmock_test_only",
);
assert.notEqual(process.env.REAL_TRANSACTIONS_ENABLED, "true");
const sql = postgres(database.href);
const browser = await chromium.launch(browserLaunchOptions());
const tag = randomUUID();
const guest = await browser.newPage({ viewport: { width: 390, height: 844 } });
const finance = await browser.newPage();
for (const page of [guest, finance]) page.setDefaultNavigationTimeout(90000);
const blobs = [];
let orderId;
let donationId;
let staffId;
let ticketId;
let classSettings = [];
let eventSettings = [];
try {
  const session = randomUUID();
  const [staff] =
    await sql`INSERT INTO users(name,email,password_hash,role) VALUES ('QRIS test',${tag + "@example.test"},'unused','FINANCE') RETURNING id`;
  staffId = staff.id;
  await sql`INSERT INTO sessions VALUES (${createHash("sha256").update(session).digest("hex")},${staff.id},now()+interval '1 hour')`;
  await finance
    .context()
    .addCookies([{ name: "sof_session", value: session, url: base.origin }]);
  classSettings =
    await sql`SELECT id,mode,sale_enabled FROM ticket_classes WHERE name IN ('VVIP','Simfoni Setia')`;
  eventSettings =
    await sql`SELECT id,streaming_ready FROM events WHERE id IN (SELECT event_id FROM ticket_classes WHERE id IN ${sql(classSettings.map((c) => c.id))})`;
  const classes =
    await sql`UPDATE ticket_classes SET sale_enabled=true WHERE id IN ${sql(classSettings.map((c) => c.id))} RETURNING id,mode`;
  await sql`UPDATE events SET streaming_ready=true WHERE id IN ${sql(eventSettings.map((e) => e.id))}`;
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = Buffer.from(await pdf.save());
  const blob = await put("qris-test/" + tag + ".pdf", bytes, {
    access: "private",
  });
  blobs.push(blob.url);
  const [ticket] =
    await sql`INSERT INTO ticket_inventory(class_id,file_key,file_hash,barcode,status) VALUES (${classes.find((c) => c.mode === "VENUE").id},${blob.url},${tag},${tag},'AVAILABLE') RETURNING id`;
  ticketId = ticket.id;
  await guest.goto(base.origin + "/checkout");
  await guest.evaluate(
    (ids) =>
      localStorage.setItem(
        "sof_cart_v1",
        JSON.stringify(Object.fromEntries(ids.map((id) => [id, 1]))),
      ),
    classes.map((c) => c.id),
  );
  await guest.reload();
  for (const [key, value] of Object.entries({
    name: "QRIS Test",
    phone: "081200000000",
    email: "test@example.test",
  }))
    await guest.locator('form.buyer-form [name="' + key + '"]').fill(value);
  await guest
    .locator(
      'form.buyer-form button[type="submit"],form.buyer-form fieldset button',
    )
    .last()
    .click();
  await guest.waitForURL("**/orders/**");
  const tracking = guest.url();
  orderId = new URL(tracking).pathname.split("/").pop();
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
  await mkdir("artifacts/screenshots", { recursive: true });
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
      path: "artifacts/screenshots/qris-" + width + ".png",
      fullPage: true,
    });
  }
  const stranger = await browser.newPage();
  await stranger.goto(base.origin + "/orders/" + orderId);
  assert.equal(
    await stranger.locator(".order-sheet,.qris-payment-card").count(),
    0,
  );
  assert.doesNotMatch(
    await stranger.locator("main").innerText(),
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
  await finance.getByText("Tolak bukti pembayaran", { exact: true }).click();
  await finance
    .locator("[name=rejectionReason]")
    .fill("Mohon cocokkan nominal.");
  await finance.locator(".reject-payment-form button").click();
  await finance.waitForURL("**&result=reject");
  await guest.goto(tracking);
  assert.match(
    await guest.locator(".payment-status.rejected").innerText(),
    /cocokkan/,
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
  await finance
    .locator("[name=merchantPaidAt]")
    .fill(new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 16));
  await finance.locator("[name=merchantConfirmed]").check();
  await finance
    .getByRole("button", { name: "Setujui pembayaran", exact: true })
    .click();
  await finance.waitForURL("**&result=approve");
  await guest.goto(tracking);
  assert.equal(
    (await sql`SELECT status FROM orders WHERE id=${orderId}`)[0].status,
    "CONFIRMED",
  );
  assert.equal(
    (
      await sql`SELECT count(*)::int n FROM delivery_jobs WHERE order_id=${orderId} AND status='PENDING'`
    )[0].n,
    2,
  );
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
    path: "artifacts/screenshots/qris-confirmation.png",
    fullPage: true,
  });
  await finance.screenshot({
    path: "artifacts/screenshots/qris-admin.png",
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
    "Mixed checkout, private tracking, rejection, resubmission, approval, outbox, original PDF and owner checks passed.",
  );
  await guest.goto(base.origin + "/donate");
  const donor = guest.locator("form.panel");
  for (const [key, value] of Object.entries({
    name: "Test Donor",
    phone: "081200000000",
    amount: "100000",
  }))
    await donor.locator('[name="' + key + '"]').fill(value);
  await donor.locator("button").click();
  await guest.waitForURL("**/donations/**");
  donationId = new URL(guest.url()).pathname.split("/").pop();
  await guest
    .locator("input[type=file]")
    .setInputFiles("public/payment/ID1026651208708.png");
  await guest.locator(".proof-upload-panel button").click();
  await guest.waitForSelector(".payment-status.waiting");
  await finance.goto(
    base.origin + "/admin/transactions/" + donationId + "?kind=DONATION",
  );
  await finance.locator("[name=receivedAmount]").fill("100000");
  await finance.locator("[name=qrisReference]").fill("donation-" + tag);
  await finance
    .locator("[name=merchantPaidAt]")
    .fill(new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 16));
  await finance.locator("[name=merchantConfirmed]").check();
  await finance
    .getByRole("button", { name: "Setujui pembayaran", exact: true })
    .click();
  await guest.waitForSelector(".payment-status.success", { timeout: 45000 });
  console.log(
    "Donation without email, proof, merchant verification and automatic customer status refresh passed.",
  );
} finally {
  if (donationId)
    for (const proof of await sql`SELECT receipt_file_key FROM payment_submissions WHERE source_type='DONATION' AND source_id=${donationId}`)
      blobs.push(proof.receipt_file_key);
  if (orderId)
    for (const proof of await sql`SELECT receipt_file_key FROM payment_submissions WHERE source_type='ORDER' AND source_id=${orderId}`)
      blobs.push(proof.receipt_file_key);
  await browser.close();
  const ids = [orderId, donationId].filter(Boolean);
  if (ids.length) {
    await sql`DELETE FROM bank_receipts WHERE source_id IN ${sql(ids)}`;
    await sql`DELETE FROM payment_submissions WHERE source_id IN ${sql(ids)}`;
    await sql`DELETE FROM audit_logs WHERE resource_id IN ${sql(ids)}`;
  }
  if (orderId) {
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
  if (staffId) {
    await sql`DELETE FROM sessions WHERE user_id=${staffId}`;
    await sql`DELETE FROM users WHERE id=${staffId}`;
  }
  for (const row of classSettings)
    await sql`UPDATE ticket_classes SET sale_enabled=${row.sale_enabled} WHERE id=${row.id}`;
  for (const row of eventSettings)
    await sql`UPDATE events SET streaming_ready=${row.streaming_ready} WHERE id=${row.id}`;
  await sql`DELETE FROM qris_reference_claims WHERE reference_key IN ${sql([tag, "donation-" + tag].map((value) => value.replaceAll("-", "").toUpperCase()))}`;
  await sql.end();
  if (blobs.length) await del(blobs);
}
