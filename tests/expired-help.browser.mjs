// Run with node scripts/visual31.mjs after --payment-help (disposable cluster).
import { chromium } from "playwright";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { localOnly } from "../scripts/visual31-checks.mjs";
import { browserLaunchOptions } from "../scripts/browser-launch.mjs";
import { join } from "node:path";
import assert from "node:assert/strict";
import sharp from "sharp";
const key = () => randomBytes(32).toString("base64url");
const hash = (s) => createHash("sha256").update(s).digest("hex");
export async function capture({ sql, url, out, safe }) {
  const [target] =
    await sql`select current_database() db, inet_server_port() port`;
  assert.match(target.db, /^visual31_[0-9a-f]{16}$/);
  assert.equal(target.port, 58431);
  assert.ok(localOnly(url));
  const browser = await chromium.launch(browserLaunchOptions({ env: safe }));
  try {
    const [klass] =
      await sql`SELECT * FROM ticket_classes WHERE mode='LIVESTREAM' AND sale_enabled LIMIT 1`;
    const [campaign] = await sql`SELECT id FROM donation_campaigns limit 1`;
    const proof = await sharp({
      create: { width: 80, height: 80, channels: 3, background: "#fafafa" },
    })
      .png()
      .toBuffer();
    for (const [width, locale] of [
      [390, "id"],
      [1440, "en"],
    ]) {
      const ctx = await browser.newContext({
        viewport: { width, height: 850 },
        timezoneId: "America/Los_Angeles",
      });
      await ctx.route("**/*", (r) =>
        localOnly(r.request().url()) ? r.continue() : r.abort(),
      );
      const token = key(),
        donationKey = key(),
        id = randomUUID(),
        donation = randomUUID();
      await sql`INSERT INTO orders(id,idempotency_key,buyer_name,buyer_email,total,status,created_at,expires_at,guest_token_hash)
        VALUES(${id},${randomUUID()},'Tim Visual','visual@example.test',${klass.price},'EXPIRED',now()-interval '26 hours',now()-interval '2 hours',${hash(token)})`;
      await sql`INSERT INTO order_items(order_id,class_id,quantity,unit_price,purchased_event,purchased_mode,purchased_name,email_only)
        VALUES(${id},${klass.id},1,${klass.price},${klass.event_id},'LIVESTREAM',${klass.name},true)`;
      await sql`INSERT INTO donations(id,campaign_id,idempotency_key,donor_name,guest_token_hash,amount,status,program_slug,price_mode,contribution_tier,created_at,expires_at)
        VALUES (${donation},${campaign.id},${randomUUID()},'Tim Visual',${hash(donationKey)},150000,'PENDING','persembahan-sukacita','CUSTOM_AMOUNT','Persembahan Sukacita',now()-interval '26 hours',now()-interval '2 hours')`;
      await ctx.addCookies([
        { name: "sof_guest_order", value: token, url },
        { name: "sof_guest_donation", value: donationKey, url },
        { name: "sof_locale", value: locale, url },
      ]);
      const page = await ctx.newPage();
      page.setDefaultNavigationTimeout(90000);
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.name));
      page.setDefaultTimeout(60000);
      const clock = page.waitForResponse(
        (r) => r.url().endsWith("/api/reservation-time"),
        { timeout: 60000 },
      );
      page.on("response", (r) => {
        if (r.request().method() === "POST") console.log("POST", r.status());
      });
      await page.goto(url + "/orders/" + id, { waitUntil: "domcontentloaded" });
      console.log("Order page loaded", width);
      const form = page.locator("details.proof-upload-panel");
      await form.locator("summary").click();
      await clock;
      const field = (name) => form.locator('[name="' + name + '"]');
      await field("buyer").fill("Tim Visual");
      await field("contact").fill("visual@example.test");
      await field("receivedAmount").fill(String(klass.price));
      await field("paymentZone").selectOption("WITA");
      const [tm] =
        await sql`SELECT to_char((now()-interval '3 hours') at time zone 'Asia/Makassar','YYYY-MM-DD"T"HH24:MI') wall`;
      await field("merchantPaidAt").fill(tm.wall);
      await field("qrisReference").fill("TEST-" + width);
      await field("proof").setInputFiles({
        name: "fixture.png",
        mimeType: "image/png",
        buffer: proof,
      });
      await field("note").fill("Please check my payment.");
      await field("merchantConfirmed").check();
      await form.locator("button").last().click();
      await page
        .getByText(
          /panitia sedang memeriksa|committee is checking|laporan.*diperiksa|under review/i,
        )
        .first()
        .waitFor({ timeout: 45000 });
      const [check] =
        await sql`SELECT count(*) n FROM payment_help_requests WHERE order_id=${id} AND reported_zone='WITA' AND reported_amount=${klass.price}
        AND merchant_paid_at=(${tm.wall}::timestamp AT TIME ZONE 'Asia/Makassar')`;
      assert.equal(Number(check.n), 1);
      await page.reload({ waitUntil: "domcontentloaded" });
      assert.equal(await field("buyer").count(), 0);
      await page.goto(url + "/donations/" + donation);
      console.log("Donation page loaded", width);
      const help = page.locator("section.proof-upload-panel");
      await page.waitForTimeout(1200);
      await help.locator("summary").click();
      assert.equal(await page.locator(".qris-payment-card").count(), 0);
      await help.locator("[name=amount]").fill("150000");
      await help.screenshot({
        path: join(out, "donation-help-" + width + ".png"),
      });
      const posted = page.waitForResponse(
        (r) => r.url().endsWith("/help") && r.request().method() === "POST",
      );
      await help.locator("button").click();
      const response = await posted;
      console.log("Donation report response", response.status());
      assert.equal(response.status(), 200);
      await help.locator('[role="status"]').waitFor({ timeout: 45000 });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page
        .getByText(/diperiksa|under review|checking|ditinjau/i)
        .first()
        .waitFor({ timeout: 45000 });
      const [result] =
        await sql`SELECT count(*) n FROM payment_exceptions WHERE source_type='DONATION' AND source_id=${donation} AND status='OPEN'`;
      assert.equal(Number(result.n), 1);
      assert.deepEqual(errors, []);
      await ctx.close();
      console.log(
        "PASS",
        locale,
        width,
        "private guest order report, WITA conversion, expired donation help, persisted on reload",
      );
    }
  } finally {
    await browser.close();
  }
}
