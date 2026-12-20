import test from "node:test";
import * as crypto from "node:crypto";
import assert from "node:assert/strict";
import * as scheduleModule from "../lib/schedule.ts";
import { isolatedModule } from "./helpers/isolated-module.mjs";
const { paymentMail } = isolatedModule("../lib/payment-mail.ts", {
  "@/lib/schedule": scheduleModule,
});
const origin = "https://example.test";
test("Cron requires bearer auth and drains jobs even when expiry fails", async () => {
  const secret = "x".repeat(32);
  const calls = [];
  const route = isolatedModule(
    "../app/api/cron/delivery/route.ts",
    {
      "next/server": { NextResponse: Response },
      "@/lib/delivery-monitor": { recordCronRun: async () => {} },
      "@/lib/delivery-events": isolatedModule("../lib/delivery-events.ts", {
        "server-only": {},
        "node:crypto": crypto,
        "@/lib/db": {},
      }),
      "@/lib/orders": {
        expireReservations: async (...args) => {
          calls.push(args);
          throw Error("offline");
        },
      },
      "@/lib/delivery-worker": {
        schedulePaymentMail: async () => 0,
        processDeliveryJobs: async () => ({ processed: 2 }),
      },
      "@/lib/diagnostic-policy": {},
      "@/lib/delivery-diagnostics": {},
      "@/lib/uat-delivery-reconciliation": {
        reconcileUatDeliveries: async () => {},
      },
    },
    { process: { env: { CRON_SECRET: secret } } },
  );
  const get = (authorization) =>
    route.GET(new Request(origin, { headers: { authorization } }));
  assert.equal((await get(secret)).status, 401);
  assert.equal((await get("Bearer invalid")).status, 401);
  assert.deepEqual(calls, []);
  const response = await get("Bearer " + secret);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).processed, 2);
  assert.deepEqual(calls, [[null, "delivery"]]);
});
const details = {
  id: "12345678-1234",
  name: '<a href="bad">Test</a>',
  locale: "id",
  expires_at: new Date("2026-02-04T00:00:00Z"),
  amount: 12345,
  items: "Test × 1",
  quantity: 1,
};
const render = (topic, extra = {}) =>
  paymentMail(
    topic,
    { ...details, ...extra },
    origin,
    origin + "/private?a=1&b=2",
  );
test("Every payment event renders bilingual escaped HTML and text", () => {
  for (const topic of [
    "CHECKOUT",
    "ORDER_PROOF",
    "ORDER_REJECTED",
    "ORDER_EXPIRED",
    "RESTORED",
    "HELP",
    "REMINDER",
    "DONATION_CREATED",
    "DONATION_PROOF",
    "DONATION_REJECTED",
    "DONATION_EXPIRED",
    "DONATION_FULFILLMENT",
  ]) {
    const id = render(topic),
      en = render(topic, { locale: "en" });
    assert.notEqual(id.subject, en.subject);
    assert.match(id.text, /Minggu, 0?7 Maret 2027/);
    assert.match(en.html, /Sunday, March 0?7, 2027/);
    assert.match(en.text, /19.00–22.00 WIB/);
    for (const msg of [id, en]) {
      assert.match(msg.html, /&lt;a/);
      assert.doesNotMatch(msg.html + msg.text, /undefined|Invalid Date/);
      assert.doesNotMatch(msg.html, /<a href="bad"/);
      assert.match(msg.text, /Symphony of Faith/);
    }
  }
  assert.match(render("CHECKOUT").text, /07.00 WIB/);
  assert.match(render("CHECKOUT").html, /a=1&amp;b=2/);
  assert.notEqual(
    render("REMINDER").subject,
    render("REMINDER", { lastReminder: true }).subject,
  );
  assert.throws(() =>
    paymentMail("CHECKOUT", details, origin, "https://example.test.evil.test"),
  );
});
test("Expired and rejected ticket actions use private recovery only", () => {
  for (const locale of ["id", "en"]) {
    const expired = render("ORDER_EXPIRED", { locale });
    assert.equal(expired.text.split(origin + "/private?a=1&b=2").length, 3);
    assert.doesNotMatch(expired.html + expired.text, /checkout|12345678-1234/);
    const capped = render("ORDER_REJECTED", { locale, rejectionCount: 3 });
    assert.match(capped.text, /WIB/);
    assert.match(capped.text, /Minta bantuan|Request payment help/);
    assert.doesNotMatch(capped.text, /Upload corrected|Unggah ulang/);
    const fallback = paymentMail(
      "ORDER_EXPIRED",
      { ...details, locale },
      origin,
    );
    assert.doesNotMatch(fallback.html, /<a href=/);
  }
});
test("Donation receipt preserves program and anonymity, never includes free-form review notes", () => {
  const gift = render("DONATION_FULFILLMENT", {
    contribution_tier: "Persembahan Sukacita",
  });
  assert.equal(gift.subject, "Terima kasih atas persembahanmu!");
  assert.match(gift.text, /Persembahan Sukacita/);
  assert.match(gift.text, /Rp12.345/);
  const live = { source: "LIVE", publish: true };
  assert.match(render("DONATION_FULFILLMENT", live).text, /apresiasi/);
  for (const extra of [
    { anonymous: true },
    { moderated: true },
    { publish: false },
  ])
    assert.doesNotMatch(
      render("DONATION_FULFILLMENT", { ...live, ...extra }).text,
      /apresiasi/,
    );
  assert.match(
    render("DONATION_REJECTED", { reasonCode: "BLUR" }).text,
    /Gambar bukti kurang jelas/,
  );
  assert.doesNotMatch(
    render("DONATION_REJECTED", {
      rejection_reason: "PRIVATE",
      rejectionCount: 3,
    }).text,
    /PRIVATE|Unggah ulang/,
  );
});
test("Brevo preserves headroom for access and tickets, favors final over early reminder", async () => {
  const quota = isolatedModule("../lib/brevo-quota.ts", {
    "server-only": {},
    "@/lib/db": {},
    "./brevo-quota-policy.ts": {
      brevoQuotaConfiguration: () => ({ dailyLimit: 300, otpReserve: 30 }),
    },
  });
  const offsets = [];
  const tx = async (strings, ...values) => {
    if (strings.join("").includes("OFFSET")) offsets.push(values[0]);
    return [{ retry_at: new Date() }];
  };
  for (const args of [
    [true],
    [false, true],
    [false],
    [false, false, "final"],
    [false, false, "early"],
  ])
    await quota.reserveBrevoAttempt(tx, "fixture", ...args);
  assert.deepEqual(offsets, [299, 284, 269, 242, 215]);
});
