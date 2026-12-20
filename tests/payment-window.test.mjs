import test from "node:test";
import assert from "node:assert/strict";
import * as q from "../lib/qris-review.ts";
const now = Date.parse("2027-03-07T17:00:10Z");
function parse(time, zone = "WIB", clock = now, buyer = false) {
  const f = new FormData();
  for (const [k, v] of Object.entries({
    receivedAmount: "100000",
    qrisReference: "REF12345",
    merchantPaidAt: time,
    merchantConfirmed: "on",
    paymentZone: zone,
  }))
    f.set(k, v);
  return q.parseMerchantPayment(f, clock, buyer).paidAt.toISOString();
}
test("receipt time and next merchant minute across midnight", () => {
  assert.equal(parse("2027-03-07T23:59"), "2027-03-07T16:59:00.000Z");
  assert.equal(parse("2027-03-08T00:00"), "2027-03-07T17:00:00.000Z");
  for (const t of [
    "2027-03-08T00:01",
    "2027-03-08T00:02",
    "2027-02-29T20:00",
    "2027-03-08T00:00:05",
    "0000-01-01T00:00",
    "2026-04-31T19:00",
    "2026-05-01T24:00",
  ])
    assert.throws(() => parse(t), /INVALID_TIME/);
  for (const z of ["WITA", "WIT", "UTC", ""])
    assert.throws(() => parse("2027-03-07T23:59", z), /INVALID_TIME/);
  assert.equal(
    parse("2027-03-08T00:15", "WITA", now, true),
    "2027-03-07T16:15:00.000Z",
  );
  assert.equal(
    parse("2028-02-29T00:00", "WIT", Date.UTC(2029, 0), true),
    "2028-02-28T15:00:00.000Z",
  );
  assert.equal(parse("2027-01-01T00:10", "WIB"), "2026-12-31T17:10:00.000Z");
});
test("minute interval straddling creation or expiry requires verified statement", () => {
  const paid = new Date(now - 10000);
  for (const d of [-61, -60, -59, -1, 0, 1, 59, 60]) {
    const limit = new Date(+paid + d * 1000);
    const check = (early, confirmed = false) =>
      q.assertPaymentWindow(
        paid,
        early ? limit : new Date(0),
        early ? null : limit,
        new Date(now),
        confirmed,
      );
    if (d <= 0) check(true);
    else if (d < 60) {
      assert.throws(() => check(true), /BOUNDARY/);
      check(true, true);
    } else assert.throws(() => check(true, true), /INVALID_TIME/);
    if (d < 0) assert.throws(() => check(false, true), /LATE_PAYMENT/);
    else if (d < 60) {
      assert.throws(() => check(false), /BOUNDARY/);
      check(false, true);
    } else check(false);
  }
  assert.throws(
    () =>
      q.assertPaymentWindow(paid, new Date(0), null, new Date(+paid - 1), true),
    /INVALID_TIME/,
  );
});
