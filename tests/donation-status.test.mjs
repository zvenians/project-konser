import test from "node:test";
import assert from "node:assert/strict";
import * as react from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { z } from "zod";
import { isolatedModule } from "./helpers/isolated-module.mjs";
import * as giving from "../lib/giving.ts";

const id = "aaaaaaaa-1111-4111-8111-111111111111";
const gift = {
  id,
  amount: 150000,
  contribution_tier: giving.CUSTOM_NAME,
  status: "PENDING",
  expires_at: new Date("2027-03-07T17:00:00Z"),
  server_now: new Date("2027-03-07T16:59:10Z"),
};
const ui = {
  react,
  "react/jsx-runtime": jsx,
  "next/link": { default: "a" },
  "next/navigation": { useRouter: () => ({}) },
  "@/lib/giving": giving,
  "./donation-payment.module.css": { default: {} },
  "react-dom": await import("react-dom"),
};
async function publicPage(row = {}, submission, locale = "id") {
  const imports = {
    ...ui,
    zod: { z },
    "@/components/status-refresh": { StatusRefresh: () => null },
    "@/components/qris-payment": { QrisPayment: () => "QRIS" },
    "@/app/actions": { submitDonationProofWithFeedback: async () => {} },
    "@/lib/buyer-access": { paymentProofError: () => null },
    "@/lib/uat-policy": { isUatMode: () => false },
    "@/lib/uat-delivery-reconciliation": {},
    "@/lib/auth": { currentUser: () => null },
    "@/lib/buyer-order": {
      orderAccessToken: () => null,
      orderAccessHash: () => null,
    },
    "@/lib/db": {
      db: () => async (strings) => {
        if (strings.join("").includes("FROM donations"))
          return [{ ...gift, ...row }];
        if (strings.join("").includes("FROM payment_submissions"))
          return [submission];
        return [];
      },
    },
    "@/lib/guest": { guestDonationTokenHash: () => "fixture" },
    "@/lib/i18n": { getLocale: () => locale },
    "@/lib/demo-config": { demoModeEnabled: () => false },
    "@/lib/delivery-labels": {},
    get "@/components/donation-payment"() {
      return isolatedModule("../components/donation-payment.tsx", ui);
    },
  };
  const page = isolatedModule("../app/donations/[id]/page.tsx", imports);
  return renderToStaticMarkup(
    await page.default({ params: { id }, searchParams: {} }),
  );
}
test("expired gifts offer help before a new unpaid gift and keep the reference", async () => {
  for (const contribution_tier of [giving.CUSTOM_NAME, "Pilar Iman"]) {
    const html = await publicPage({ expired: true, contribution_tier });
    assert.match(html, /AAAAAAAA/);
    assert.match(
      html,
      /Sudah transfer[\s\S]*Minta bantuan[\s\S]*Belum transfer[\s\S]*Buat donasi baru/i,
    );
    assert.doesNotMatch(html, /QRIS|type="file"/);
  }
});
test("active proof shows a server-based deadline and one QRIS", async () => {
  const html = await publicPage();
  assert.match(html, /8 Mar\w* 2027.*00[.:]00.*WIB/);
  assert.match(html, /00:00:50/);
  assert.equal(html.match(/QRIS/g)?.length, 1);
  assert.match(html, /type="file"/);
});
test("rejected proof explains resubmission without another payment and stops at three", async () => {
  for (const rejections of [1, 2, 3]) {
    const html = await publicPage(
      { status: "REJECTED" },
      { status: "REJECTED", rejections, rejection_reason: "Buram" },
    );
    assert.doesNotMatch(html, /QRIS/);
    assert.match(html, /Buram/);
    assert.equal(html.includes('type="file"'), rejections < 3);
    if (rejections === 3) assert.match(html, /Minta bantuan/i);
  }
});
test("submitted proof beats expiry, exclusion beats receipt, confirmed gifts retain PDF", async () => {
  const review = await publicPage({ expired: true }, { status: "SUBMITTED" });
  assert.match(review, /Menunggu Verifikasi/);
  assert.doesNotMatch(review, /QRIS|kedaluwarsa|type="file"/);
  const paid = { status: "VERIFIED", verified_at: new Date(), expired: true };
  assert.match(await publicPage(paid), /\/receipt/);
  assert.doesNotMatch(
    await publicPage({ ...paid, excluded_at: new Date() }),
    /\/receipt|QRIS|type="file"/,
  );
});
test("an open donation report remains trackable and never asks for a second payment", async () => {
  const html = await publicPage(
    { expired: true, help_status: "OPEN", help_ref: "12345678" },
    undefined,
    "en",
  );
  assert.match(html, /12345678/);
  assert.match(html, /under review/i);
  assert.doesNotMatch(html, /QRIS|Contribute again|new donation/i);
});
test("history shows the same WIB date across a midnight boundary", () => {
  const original = process.env.TZ;
  try {
    for (const tz of [
      "Asia/Jakarta",
      "Asia/Makassar",
      "Asia/Jayapura",
      "America/Los_Angeles",
    ]) {
      process.env.TZ = tz;
      assert.match(
        giving.givingTime?.("2027-03-07T17:05:00Z", "en") ?? "",
        /8 Mar\w* 2027.*00:05 WIB/,
      );
      assert.match(
        giving.givingTime?.("2027-03-07T16:59:00Z", "id") ?? "",
        /7 Mar\w* 2027.*23[.:]59 WIB/,
      );
    }
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});
test("only unambiguous rupiah grouping normalizes in the form, wire amounts remain strict", () => {
  for (const raw of ["150.000", "Rp150.000", "Rp 150.000", "150000"]) {
    assert.equal(giving.normalizeGiftInput?.(raw), "150000");
  }
  for (const raw of [
    "",
    "0",
    "-150000",
    "1.2",
    "1,50",
    "1e3",
    "Rp1.00",
    "01",
    "1.000.01",
    "10000001",
    "999999999999999999",
  ]) {
    assert.equal(
      giving.validAmount(giving.normalizeGiftInput(raw)),
      false,
      raw,
    );
  }
  for (const [raw, expected] of [
    ["99", false],
    ["100", true],
    ["1000", true],
    ["1001", false],
    ["1.000", false],
  ])
    assert.equal(giving.validAmount(raw, 100, 1000), expected);
});
test("catch-up counts eligible gifts beyond the visible window without replaying on resume", () => {
  const feed = {
    cursor: "1000",
    recent: Array.from({ length: 100 }, (_, i) => ({ id: String(1000 - i) })),
    newCount: 248,
  };
  assert.equal(giving.giftUpdates?.(feed, "750", false)?.count, 248);
  assert.deepEqual(giving.giftUpdates(feed, "750", true), {
    count: 248,
    queue: [],
  });
  assert.deepEqual(giving.giftUpdates(feed, undefined, false), {
    count: 0,
    queue: [],
  });
  assert.deepEqual(
    giving.giftUpdates({ ...feed, newCount: 0 }, "1000", false),
    { count: 0, queue: [] },
  );
  assert.deepEqual(
    giving
      .giftUpdates({ ...feed, newCount: 2 }, "998", false)
      .queue.map((g) => g.id),
    ["999", "1000"],
  );
});
