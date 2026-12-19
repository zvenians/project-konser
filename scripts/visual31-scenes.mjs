import { localOnly, checkScreenshot } from "./visual31-checks.mjs";
import { chromium } from "playwright";
import { browserLaunchOptions } from "./browser-launch.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
const token = () => randomBytes(32).toString("base64url");
const hash = (s) => createHash("sha256").update(s).digest("hex");

export async function capture({ sql, url, out, safe }) {
  const [ticket] =
    await sql`select * from ticket_classes where mode='LIVESTREAM' and sale_enabled order by price limit 1`;
  const { id, event_id: event, price } = ticket;
  const staff = token();
  const [user] =
    await sql`insert into users(name,email,password_hash,role) values('Admin Visual','admin@example.test','unused','ADMIN') returning id`;
  await sql`insert into sessions(token_hash,user_id,expires_at) values(${hash(staff)},${user.id},now()+interval '1 hour')`;
  await sql`update site_settings set value=value||'{"live":true,"leaderboard":true,"appreciation":true}' where key='giving'`;
  for (const [i, name] of ["Tim Biru", "Tim Hijau", "Tim Merah"].entries()) {
    const email = "team" + i + "@example.test";
    const gifts =
      await sql`insert into donations(campaign_id,event_id,donor_digest,source,donor_name,donor_email,amount,price_mode,program_slug,contribution_tier,anonymous,publish,status,verified_at)
 select id,event_id,${hash(email)},'LIVE',${name},${email},${150000 - i * 50000},'CUSTOM_AMOUNT','live','Donasi Livestream',false,true,'PENDING',null from donation_campaigns where event_id=${event} limit 1 returning id`;
    assert.equal(gifts.length, 1);
    await sql`update donations set status='VERIFIED',verified_at=now() where id=${gifts[0].id}`;
  }
  await sql`UPDATE site_settings SET value=${sql.json({state:"LIVE",viewerAccess:true,provider:"simulation",scheduledStart:new Date(Date.now()-3600000).toISOString(),scheduledEnd:new Date(Date.now()+7200000).toISOString()})} WHERE key='stream'`;
  const browser = await chromium.launch(browserLaunchOptions({ env: safe }));
  try {
    async function run(width) {
      const device = width === 390 ? "mobile" : "desktop";
      const email = device + "@example.test";
      const claim = token();
      await sql`insert into claim_sessions(token_hash,destination_hash,scope,expires_at,stream_event,stream_demo) values(${hash(claim)},${hash(email)},'LIVESTREAM',now()+interval '1 hour',${event},false)`;
      const orders = {};
      for (const [name, status] of Object.entries({
        proof: "PENDING",
        review: "PAYMENT_REVIEW",
        expired: "EXPIRED",
        success: "CONFIRMED",
      })) {
        const key = token();
        const [o] =
          await sql`insert into orders(idempotency_key,buyer_name,buyer_email,total,status,expires_at,guest_token_hash) values(${randomUUID()},'Tim Visual',${email},${price},${status},now()+${name === "expired" ? -1 : 23}*interval '1 hour',${hash(key)}) returning id`;
        await sql`insert into order_items(order_id,class_id,quantity,unit_price,purchased_event,purchased_mode,purchased_name,email_only) values(${o.id},${id},1,${price},${event},'LIVESTREAM',${ticket.name},true)`;
        if (name === "success")
          await sql`insert into stream_entitlements(event_id,order_id,active) values(${event},${o.id},true)`;
        if (name === "review")
          await sql`insert into payment_submissions(source_type,source_id,receipt_file_key,receipt_name,receipt_mime,receipt_size) values('ORDER',${o.id},'local-test','sample.png','image/png',1234)`;

        orders[name] = "/orders/" + o.id + "?access=" + key;
      }
      const ctx = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 1000 },
        reducedMotion: "reduce",
        timezoneId: "Asia/Jakarta",
        serviceWorkers: "block",
      });
      await ctx.route("**/*", (r) =>
        localOnly(r.request().url()) ? r.continue() : r.abort(),
      );
      const page = await ctx.newPage();
      page.setDefaultTimeout(30000);
      page.on("pageerror", () => console.warn(device, "page error"));
      page.on("response", (r) => {
        if (r.status() >= 400)
          console.warn(device, r.status(), r.request().resourceType());
      });
      async function open(path) {
        const res = await page.goto(url + path, {
          waitUntil: "domcontentloaded",
          timeout: 90000,
        });
        assert.equal(res.status(), 200);
        await page.evaluate(() => document.fonts.ready);
      }
      async function shot(name, selector, fullPage = true) {
        const target = selector ? page.locator(selector).first() : page;
        if (selector) await target.waitFor();
        if(selector) await target.scrollIntoViewIfNeeded();
        await page.waitForTimeout(1000);
        const bytes = await target.screenshot({
          animations: "disabled",
          ...(!selector && { fullPage }),
        });
        checkScreenshot(bytes, width);
        await writeFile(join(out, device + "-" + name + ".png"), bytes, {
          flag: "w",
        });
        console.log(device, name);
      }
      await open("/");
      await page.locator("#event-title").waitFor();
      await shot("hero", null, false);
      for (const s of ["tickets", "livestream", "contributions"])
        await shot(s, "#" + s);
      await page.evaluate(
        (id) =>
          localStorage.setItem("sof_cart_v1", JSON.stringify({ [id]: 1 })),
        id,
      );
      await open("/checkout");
      await page.getByText(ticket.name, { exact: false }).first().waitFor();
      await shot("checkout");
      for (const [name, path] of Object.entries(orders)) {
        await open(path);
        if(out.endsWith("after")) {
          const button = page.getByRole("button",{name:/buka pesanan|open private order|open order/i});
          await button.click();
          await page.waitForURL(u=>!u.search);
        }
        await page.locator("h1").filter({hasNotText:/menyiapkan|preparing/i}).first().waitFor();
        assert.match(
          await page.locator("h1").first().innerText(),
          {
            proof: /pesanan|reservasi|bayar|order/i,
            review: /verifikasi|review|periksa/i,
            expired: /habis|expired|kedaluwarsa|berakhir/i,
            success: /verifikasi|verified|berhasil/i,
          }[name],
        );
        if (name === "proof")
          await page
            .locator("input[name=proof]")
            .waitFor({ state: "attached" });
        await shot(name);
        if (name === "expired") {
          await page.locator("details.proof-upload-panel summary").click();
          await page.locator("[name=buyer]").waitFor();
          await shot("recovery");
          const o = {id:new URL(path,url).pathname.split("/").pop()};
          await sql`insert into payment_exceptions(source_type,source_id,kind,expected_amount,received_amount,reason,created_by) values('ORDER',${o.id},'LATE',${price},${price},'Simulasi pembayaran terlambat',${user.id})`;
        }
      }
      await ctx.addCookies([{ name: "sof_session", value: staff, url }]);
      await open("/admin/reconciliation");
      await page
        .getByText(/Simulasi pembayaran terlambat/)
        .first()
        .waitFor({ state: "attached" });
      const row = page
        .locator("details")
        .filter({ hasText: /Simulasi pembayaran terlambat/ })
        .first();
      if (!(await row.evaluate((el) => el.open)))
        await row.locator("summary").first().click();
      await shot("admin-reconciliation");
      await ctx.clearCookies();
      await ctx.addCookies([{ name: "sof_stream_claim", value: claim, url }]);
      await open("/livestream");
      await page.locator(".lgift .give").first().waitFor();
      await shot("live-room");
      await page
        .locator(".lgift summary")
        .filter({ hasText: /Apresiasi|recognition/i })
        .click();
      await page
        .locator(".lgift ol li")
        .filter({ hasText: "Tim Biru" })
        .first()
        .waitFor();
      await shot("leaderboard", ".lgift");
      await page.locator(".lgift .give").first().click();
      await page.locator(".lgift dialog [name=name]").waitFor();
      await shot("live-donation", null, false);
    }
    if(out.endsWith("after")) await (await import("./countdown-browser.mjs")).checkCountdown(browser);
    const results = await Promise.allSettled([run(1440), run(390)]);
    for (const r of results) if (r.status === "rejected") throw r.reason;
  } finally {
    await browser.close();
  }
}
