import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { z } from "zod";
import { isolatedModule } from "./helpers/isolated-module.mjs";

test("old QR and second order for one buyer stay independent across check-in, duplicates and refund", async () => {
  const identity = randomUUID();
  const tickets = ["feb-original", "second-order", "refunded", "closed"].map(
    (barcode, index) => ({
      id: randomUUID(),
      barcode,
      status: "SOLD",
      order_status: index === 2 ? "REFUNDED" : "CONFIRMED",
      venue_admission: true,
      order_id: randomUUID(),
      identity,
    }),
  );
  const state = {
    tickets,
    allocations: tickets.map(({ id, order_id }) => ({
      ticket_id: id,
      order_id,
    })),
    rights: [{ identity, slots: 5 }],
  };
  const before = structuredClone(state);
  const admitted = new Set();
  // Simulate only the database result of the window predicate. SQL boundaries
  // are exercised against PostgreSQL separately by tests/checkin-window-db.mjs.
  let admission_open = false;
  const tx = (parts, ...args) => {
    const sql = parts.join("?").trim();
    if (sql.startsWith("SELECT t.id")) {
      const ticket = tickets.find((t) => t.barcode === args[1]);
      return ticket ? [{ ...ticket, admission_open }] : [];
    }
    if (sql.startsWith("SELECT checked_in_at"))
      return admitted.has(args[0]) ? [{}] : [];
    if (sql.startsWith("INSERT INTO ticket_checkins"))
      return admitted.add(args[0]);
    if (sql.startsWith("INSERT INTO audit_logs")) return [];
    throw Error("Unexpected SQL");
  };
  tx.json = (value) => value;
  const { POST } = isolatedModule("../app/api/admin/check-in/route.ts", {
    "node:crypto": { randomUUID },
    "next/server": { NextResponse: Response },
    zod: { z },
    "@/lib/auth": {
      requireCheckIn: async () => ({ role: "CHECK_IN", id: randomUUID() }),
    },
    "@/lib/db": { db: () => ({ begin: (fn) => fn(tx) }) },
    "@/lib/demo-config": { demoModeEnabled: () => false },
    "@/lib/security-rate-limit": { consumeRateLimit: async () => true },
    "@/lib/database-policy": { isDatabaseUnavailable: () => false },
  });
  async function scan(barcode) {
    const response = await POST(
      new Request("http://localhost/api/admin/check-in", {
        method: "POST",
        body: JSON.stringify({ barcode }),
      }),
    );
    return [response.status, (await response.json()).code];
  }
  assert.deepEqual(await scan("feb-original"), [403, "CHECK_IN_CLOSED"]);
  admission_open = true;
  assert.deepEqual(await scan("feb-original"), [200, "SUCCESS"]);
  assert.deepEqual(await scan("feb-original"), [409, "ALREADY_USED"]);
  assert.deepEqual(await scan("refunded"), [403, "DENIED"]);
  assert.deepEqual(await scan("second-order"), [200, "SUCCESS"]);
  admission_open = false;
  assert.deepEqual(await scan("closed"), [403, "CHECK_IN_CLOSED"]);
  assert.deepEqual([...admitted], [tickets[0].id, tickets[1].id]);
  assert.deepEqual(state, before);
});
