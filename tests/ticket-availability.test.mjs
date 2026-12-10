import test from "node:test";
import assert from "node:assert/strict";
import { ticketAvailability } from "../lib/ticket-availability.ts";
const mapped = {
  mode: "LIVESTREAM",
  sale_enabled: true,
  pdf_class_id: "gold",
  pdf_units_per_unit: 1,
  venue_admission: true,
  inventory_available: 5,
  purchase_limit: null,
  stream_reserved: 0,
};
test("mapped presale package is independent from live video and another unmapped package", () => {
  assert.deepEqual(ticketAvailability(mapped, true), {
    available: 5,
    active: true,
    soldOut: false,
    blockers: [],
  });
  const other = ticketAvailability({ ...mapped, pdf_class_id: null }, true);
  assert.equal(other.active, false);
  assert.equal(other.soldOut, false);
  assert.ok(other.blockers.includes("pdf_category_missing"));
  assert.equal(ticketAvailability(mapped, true).active, true);
});
test("shared PDF quantities and package limits give consistent stock and explicit reasons", () => {
  assert.equal(
    ticketAvailability({ ...mapped, pdf_units_per_unit: 2 }, true).available,
    2,
  );
  assert.equal(
    ticketAvailability(
      { ...mapped, purchase_limit: 3, stream_reserved: 2 },
      true,
    ).available,
    1,
  );
  const limit = ticketAvailability(
    { ...mapped, purchase_limit: 3, stream_reserved: 3 },
    true,
  );
  assert.equal(limit.soldOut, true);
  assert.ok(limit.blockers.includes("purchase_limit_reached"));
  const closed = ticketAvailability(
    { ...mapped, sale_enabled: false, inventory_available: 0 },
    true,
  );
  assert.equal(closed.soldOut, false);
  assert.equal(
    ticketAvailability({ ...mapped, venue_admission: false }, true).active,
    true,
  );
  for (const value of [null, 0, -1, 1.5, 101])
    assert.equal(
      ticketAvailability({ ...mapped, pdf_units_per_unit: value }, true).active,
      false,
    );
  assert.equal(
    ticketAvailability({ ...mapped, inventory_available: 0 }, true).soldOut,
    true,
  );
  assert.equal(ticketAvailability(mapped, false).active, false);
});
