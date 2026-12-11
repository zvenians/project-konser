import test from "node:test";
import assert from "node:assert/strict";
import {
  newStreamAccessCode,
  encryptStreamAccessCode,
  decryptStreamAccessCode,
} from "../lib/stream-access-code-crypto.ts";
import { ticketAvailability } from "../lib/ticket-availability.ts";

test("stream access codes have six digits and encrypted values are bound to the order", () => {
  const secret = "test-only-secret-with-at-least-thirty-two-characters";
  for (let i = 0; i < 20; i++) {
    const code = newStreamAccessCode();
    assert.match(code, /^\d{6}$/);
    const encrypted = encryptStreamAccessCode(code, secret, "order-a");
    assert.equal(decryptStreamAccessCode(encrypted, secret, "order-a"), code);
    assert.throws(() => decryptStreamAccessCode(encrypted, secret, "order-b"));
    assert.throws(() =>
      decryptStreamAccessCode(encrypted, secret + "wrong", "order-a"),
    );
  }
  assert.throws(() => encryptStreamAccessCode("123456", "short", "order-a"));
});

test("email-only packages do not depend on PDF stock or a category mapping", () => {
  const row = {
    mode: "LIVESTREAM",
    email_only: true,
    sale_enabled: true,
    pdf_class_id: null,
    pdf_units_per_unit: null,
    venue_admission: null,
    inventory_available: 0,
    purchase_limit: null,
  };
  assert.equal(ticketAvailability(row, true).active, true);
  assert.equal(ticketAvailability(row, false).active, false);
  assert.equal(
    ticketAvailability({ ...row, sale_enabled: false }, true).active,
    false,
  );
  assert.equal(
    ticketAvailability({ ...row, purchase_limit: 2, stream_reserved: 1 }, true)
      .available,
    1,
  );
  assert.equal(
    ticketAvailability({ ...row, purchase_limit: 2, stream_reserved: 2 }, true)
      .soldOut,
    true,
  );
  assert.equal(
    ticketAvailability({ ...row, mode: "VENUE" }, true).active,
    false,
  );
});
