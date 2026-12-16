import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import ts from "typescript";
import { z } from "zod";
import * as giving from "../lib/giving.ts";
import { hasCapability } from "../lib/permissions.ts";

function load(path, imports) {
  const { outputText } = ts.transpileModule(
    readFileSync(new URL("../" + path, import.meta.url), "utf8"),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    },
  );
  const exports = {};
  new Function("exports", "require", outputText)(exports, (key) => {
    assert.ok(key in imports, key);
    return imports[key];
  });
  return exports;
}
function fixture(role = "ADMIN", changed = true) {
  const calls = [];
  const actor = { id: randomUUID() };
  const tx = async (strings, ...values) => {
    const sql = strings.join("?");
    calls.push({ sql, values });
    if (sql.includes("SELECT value")) return [{ value: giving.DEFAULT_GIVING }];
    return changed ? [{ id: randomUUID() }] : [];
  };
  tx.json = (x) => x;
  const guard = (cap) => async () => {
    if (!hasCapability(role, cap)) throw Error("denied");
    return actor;
  };
  const imports = {
    zod: { z },
    "@/lib/giving": giving,
    "@/lib/auth": {
      requireAdmin: guard("settings"),
      requireFinance: guard("finance"),
    },
    "@/lib/db": { db: () => ({ begin: (work) => work(tx) }) },
    "@/lib/demo-config": { demoModeEnabled: () => false },
    "next/cache": { revalidatePath() {} },
    "next/server": { NextResponse: Response },
    "@/app/admin/reports/ledger": {
      channel: (s) => s,
      donationDetails: async (...args) => {
        calls.push(args);
        return [
          {
            donor_name: "=danger",
            donor_email: "private@example.org",
            anonymous: true,
            received: 500,
            donor_digest: "not-for-export",
          },
        ];
      },
    },
  };
  return {
    ...load("app/admin/donations/actions.ts", imports),
    ...load("app/api/admin/reports/route.ts", imports),
    actor,
    calls,
  };
}
function form(data = {}) {
  const f = new FormData();
  for (const [k, v] of Object.entries({
    min: 1,
    max: 10000000,
    seconds: 6,
    description: "Donasi",
    descriptionEn: "Give",
    reminderHours: "1, 6",
    reminders: "on",
    reason: " update ",
    ...data,
  }))
    f.set(k, v);
  return f;
}
test("finance cannot mutate settings or donation flags", async () => {
  const f = fixture("FINANCE");
  for (const fn of [f.saveGiving, f.flagDonation])
    await assert.rejects(fn("", form()), /denied/);
  assert.equal(f.calls.length, 0);
});
test("invalid ranges, hours and blank reasons never write", async () => {
  const f = fixture();
  for (const v of [
    { min: 0 },
    { max: 10000001 },
    { min: 3, max: 2 },
    { min: 1.5 },
    { seconds: 9 },
    { seconds: 4 },
    { reason: " " },
    { reminderHours: "1,1" },
    { reminderHours: "0" },
    { reminderHours: "24" },
    { reminderHours: "" },
  ])
    assert.equal(await f.saveGiving("", form(v)), "invalid");
  assert.equal(f.calls.length, 0);
});
test("settings include sorted reminder hours with actor, reason and prior state", async () => {
  const f = fixture();
  assert.equal(await f.saveGiving("", form()), "saved");
  const [actor, details] = f.calls.at(-1).values;
  assert.equal(actor, f.actor.id);
  assert.equal(details.reason, "update");
  assert.deepEqual(details.before, giving.DEFAULT_GIVING);
  assert.deepEqual(details.after.reminderHours, [6, 1]);
  assert.equal(details.after.reminders, true);
  assert.equal(details.after.live, false);
  assert.deepEqual(f.calls[2].values[0], details.after);
});
test("verified flags are scoped, reversible, audited and never initiate refunds", async () => {
  for (const operation of ["hide", "show", "exclude", "restore"]) {
    const id = randomUUID(),
      f = fixture();
    assert.equal(await f.flagDonation("", form({ operation, id })), "saved");
    const [write, log] = f.calls;
    assert.match(write.sql, /is_demo=\?.*status='VERIFIED'/);
    assert.match(
      write.sql,
      ["hide", "show"].includes(operation)
        ? /SET moderated=.*source='LIVE'/
        : /SET excluded_at=/,
    );
    assert.doesNotMatch(write.sql, /SET (status|amount|publish)/);
    assert.match(log.sql, /INSERT INTO audit_logs/);
    assert.deepEqual(log.values.slice(0, 3), [
      f.actor.id,
      "DONATION_" + operation.toUpperCase(),
      id,
    ]);
    assert.equal(log.values[3].reason, "update");
  }
  const stale = fixture("ADMIN", false);
  assert.equal(
    await stale.flagDonation(
      "",
      form({ operation: "exclude", id: randomUUID() }),
    ),
    "stale",
  );
  assert.equal(stale.calls.length, 1);
});
test("private filtered CSV is finance-only and escapes spreadsheet formulas", async () => {
  const request = new Request(
    "https://example.org/api/admin/reports?kind=donations&source=live&q=test",
  );
  const denied = fixture("CUSTOMER");
  assert.equal((await denied.GET(request)).status, 403);
  assert.equal(denied.calls.length, 0);
  const f = fixture("FINANCE"),
    response = await f.GET(request);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(f.calls[0], [false, "live", "test", ""]);
  const csv = await response.text();
  assert.match(csv, /'=danger/);
  assert.match(csv, /private@example.org/);
  assert.doesNotMatch(csv, /not-for-export/);
});
