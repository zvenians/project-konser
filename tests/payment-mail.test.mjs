import test from "node:test";
import assert from "node:assert/strict";
import { paymentMail } from "../lib/payment-mail.ts";
import { isolatedModule } from "./helpers/isolated-module.mjs";
const origin = "https://example.test";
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
  assert.match(render("DONATION_REJECTED",{reasonCode:"BLUR"}).text,/Gambar bukti kurang jelas/);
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
