import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { validatePaymentProof } from "../lib/payment-proof.ts";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("public payment flow uses static QRIS and private proof submission", async () => {
  const [actions, orderPage, qris] = await Promise.all([
    read("../app/actions.ts"),
    read("../app/orders/[id]/page.tsx"),
    read("../components/qris-payment.tsx"),
  ]);
  assert.match(actions, /submitPaymentProof/);
  assert.match(actions, /access:\s*["']private["']/);
  assert.match(actions, /PAYMENT_REJECTED/);
  assert.match(orderPage, /QrisPayment/);
  assert.match(qris, /qris-payment-card/);
  assert.match(qris, /ID1026651208708\.png/);
  assert.doesNotMatch(orderPage, /Lanjutkan pembayaran Midtrans/);
});

test("finance review requires merchant reference and rejection reason", async () => {
  const [actions, admin, review] = await Promise.all([
    read("../app/actions.ts"),
    read("../app/admin/page.tsx"),
    read("../components/payment-review-actions.tsx"),
  ]);
  assert.match(actions, /rejectPayment/);
  assert.match(actions, /qrisReference/);
  assert.match(actions, /rejectionReason/);
  assert.match(admin, /PaymentReviewActions/);
  assert.match(review, /proof-preview/);
  assert.match(review, /Konfirmasi persetujuan/);
});

test("Dikontak adapter is configuration driven and never fabricates success", async () => {
  const providers = await read("../lib/providers.ts");
  assert.match(providers, /DIKONTAK_API_BASE_URL/);
  assert.match(providers, /DIKONTAK_TEMPLATE_ORDER/);
  assert.match(providers, /DIKONTAK_TEMPLATE_OTP/);
  assert.doesNotMatch(providers, /status:\s*["']delivered["']/i);
});

test("payment proof validates actual image signatures", async () => {
  const png = new File([Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,0])], "proof.png", { type: "image/png" });
  assert.equal(await validatePaymentProof(png), png);
  const disguised = new File(["not an image"], "proof.png", { type: "image/png" });
  await assert.rejects(validatePaymentProof(disguised), /tidak sesuai format gambar/);
});
