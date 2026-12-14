import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import {
  parseMerchantPayment,
  parseTransactionFilters,
  transactionFilterQuery,
} from "../lib/qris-review.ts";
import { validatePaymentProof } from "../lib/payment-proof.ts";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("public payment flow uses static QRIS and private proof submission", async () => {
  const [actions, orderPage, qris] = await Promise.all([
    read("../app/actions.ts"),
    read("../app/orders/[id]/page.tsx"),
    read("../components/qris-payment.tsx"),
  ]);
  assert.match(actions, /submitPaymentProof/);
  assert.match(actions, /import \{[^}]*putPrivateObject[^}]*\} from "@\/lib\/private-storage"/);
  assert.match(actions, /putPrivateObject\(\s*`payment-proofs\//);
  assert.match(actions, /deletePrivateObject\(blob\.key\)/);
  assert.doesNotMatch(actions, /from ["']@vercel\/blob["']/);
  assert.match(actions, /PAYMENT_REJECTED/);
  assert.match(orderPage, /QrisPayment/);
  assert.match(qris, /qris-payment-card/);
  assert.match(qris, /ID1026651208708\.png/);
  assert.doesNotMatch(orderPage, /Lanjutkan pembayaran Midtrans/);
});

test("merchant evidence requires actual amount, reference, valid WIB time and confirmation", () => {
  const form = new FormData();
  form.set("receivedAmount", "150000");
  form.set("qrisReference", "acq- 1234");
  form.set("merchantPaidAt", "2026-12-04T12:34");
  form.set("merchantConfirmed", "on");
  const now = Date.UTC(2026, 11, 4, 6);
  const payment = parseMerchantPayment(form, now);
  assert.equal(payment.bankReference, "acq- 1234");
  assert.equal(payment.receivedAmount, 150000);
  assert.equal(payment.paidAt.toISOString(), "2026-12-04T05:34:00.000Z");
  for (const [field, value, error] of [
    ["receivedAmount", "1e5", /INVALID_AMOUNT/],
    ["receivedAmount", "", /INVALID_AMOUNT/],
    ["qrisReference", "livin by mandiri", /INVALID_REFERENCE/],
    ["qrisReference", "----", /INVALID_REFERENCE/],
    ["merchantPaidAt", "2026-02-30T12:34", /INVALID_TIME/],
    ["merchantPaidAt", "2026-12-04T13:01", /INVALID_TIME/],
    ["merchantConfirmed", "", /UNCONFIRMED/],
  ]) {
    const mutated = new FormData();
    for (const [key, value] of form) mutated.set(key, value);
    mutated.set(field, value);
    assert.throws(() => parseMerchantPayment(mutated, now), error);
  }
});

test("transaction filter state round trips with validated dates and finite pagination", () => {
  const first = parseTransactionFilters({
    status: "ALL",
    kind: "DONATION",
    q: "Bank A & B",
    sort: "oldest",
    page: ["3", "4"],
    from: "2026-02-29",
    to: "2026-12-04",
  });
  assert.equal(first.from, "");
  assert.equal(first.page, 3);
  assert.deepEqual(
    parseTransactionFilters(
      Object.fromEntries(new URLSearchParams(transactionFilterQuery(first))),
    ),
    first,
  );
  assert.equal(
    parseTransactionFilters({ page: "99999999", kind: "../../" }).page,
    1,
  );
});

test("Dikontak adapter is configuration driven and never fabricates success", async () => {
  const providers = await read("../lib/providers.ts");
  assert.match(providers, /DIKONTAK_API_BASE_URL/);
  assert.match(providers, /DIKONTAK_TEMPLATE_ORDER/);
  assert.match(providers, /DIKONTAK_TEMPLATE_OTP/);
  assert.doesNotMatch(providers, /status:\s*["']delivered["']/i);
});

test("payment proof validates actual image signatures", async () => {
  const png = new File(
    [
      Uint8Array.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
      ]),
    ],
    "proof.png",
    { type: "image/png" },
  );
  assert.equal(await validatePaymentProof(png), png);
  const disguised = new File(["not an image"], "proof.png", {
    type: "image/png",
  });
  await assert.rejects(
    validatePaymentProof(disguised),
    /tidak sesuai format gambar/,
  );
});
