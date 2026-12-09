import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";
import { cleanupUnreferencedTicketImports } from "../lib/ticket-import-cleanup.ts";

const require = createRequire(import.meta.url);
const classId = "11111111-1111-4111-8111-111111111111";
const bytes = Buffer.from("%PDF-" + "x".repeat(100));
const hash = createHash("sha256").update(bytes).digest("hex");

function fixture(batch, { outcome = "success", capacity = 77, count = 0, duplicate = false, uploadFailure = false } = {}) {
  const puts = [], deletes = [], writes = [], locks = [];
  let transactions = 0;
  const sql = async (strings) => strings.join("").includes("FROM ticket_classes")
    ? [{ id: classId, capacity }]
    : duplicate ? [{ id: "existing-original" }] : [];
  sql.begin = async (...args) => {
    const reconcile = ++transactions > 1 || uploadFailure;
    if (reconcile) {
      assert.equal(args[0], "isolation level read committed");
      if (outcome === "unavailable") throw new Error("database offline");
    }
    const result = await args.at(-1)(async (strings, ...values) => {
      const query = strings.join("?");
      if (query.includes("FOR UPDATE")) {
        locks.push({ reconcile, query, values });
        return reconcile ? [{ id: classId }] : [{ capacity }];
      }
      if (reconcile) {
        assert.match(query, /ticket_inventory WHERE file_key=\?/);
        assert.match(query, /ticket_pdf_revisions/);
        assert.match(query, /previous_file_key=\? OR replacement_file_key=\?/);
        assert.equal(values.every((key) => key === values[0]), true);
        return ["inventory", "previous revision", "replacement revision"].includes(outcome)
          ? [{ id: "retained-reference" }] : [];
      }
      if (query.includes("count(*)")) {
        assert.match(query, /is_demo=false AND status<>'VOIDED'/);
        assert.equal(locks.length, 1);
        return [{ total: count }];
      }
      writes.push({ query, values });
      return query.includes("RETURNING id") ? [{ id: "batch" }] : [];
    });
    if (!reconcile && outcome !== "success") throw new Error("connection lost at COMMIT");
    return result;
  };
  const imports = {
    "node:crypto": require("node:crypto"),
    zod: require("zod"),
    "csv-parse/sync": require("csv-parse/sync"),
    "next/server": { NextResponse: Response },
    "@/lib/auth": { requireAdmin: async () => ({ id: classId }), currentUser: async () => ({ id: classId, role: "ADMIN" }) },
    "@/lib/db": { db: () => sql },
    "@/lib/demo-config": { demoModeEnabled: () => false },
    "@/lib/ticket-import-cleanup": { cleanupUnreferencedTicketImports },
    "@/lib/private-storage": {
      putPrivateObject: async (key) => {
        if (uploadFailure && puts.length === 1) throw new Error("upload unavailable");
        assert.match(key, new RegExp(`^tickets/${classId}/[a-f0-9-]{36}\\.pdf$`));
        const stored = `r2:${key}`;
        puts.push(stored);
        return { key: stored };
      },
      deletePrivateObject: async (key) => { deletes.push(key); },
    },
  };
  const file = batch ? "app/api/admin/tickets/batch/route.ts" : "app/api/admin/tickets/route.ts";
  const output = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", output)((name) => {
    assert.ok(name in imports, `Unexpected import ${name}`);
    return imports[name];
  }, module, module.exports);
  const form = new FormData();
  form.set("classId", classId);
  if (batch) {
    const rows = ["filename,barcode,sha256", `one.pdf,barcode-one,${hash}`];
    form.append("files", new File([bytes], "one.pdf"));
    if (uploadFailure) {
      const second = Buffer.from("%PDF-" + "y".repeat(100));
      rows.push(`two.pdf,barcode-two,${createHash("sha256").update(second).digest("hex")}`);
      form.append("files", new File([second], "two.pdf"));
    }
    form.set("manifest", new File([rows.join("\n")], "manifest.csv"));
  } else {
    form.set("barcode", "barcode-one");
    form.set("file", new File([bytes], "one.pdf"));
  }
  return { run: () => module.exports.POST({ formData: async () => form }), puts, deletes, writes, locks };
}

for (const batch of [false, true]) {
  const label = batch ? "batch" : "single";
  for (const outcome of ["inventory", "previous revision", "replacement revision", "rolled back", "unavailable"]) {
    test(`${label} import: uncertain commit with ${outcome}`, async () => {
      const f = fixture(batch, { outcome });
      assert.equal((await f.run()).status, 400);
      assert.equal(f.puts.length, 1);
      assert.deepEqual(f.deletes, outcome === "rolled back" ? f.puts : []);
      assert.equal(f.locks[0].reconcile, false);
      assert.match(f.locks[0].query, /ticket_classes WHERE id=\? AND mode='VENUE' FOR UPDATE/);
      assert.deepEqual(f.locks[0].values, [classId]);
      assert.equal(f.locks.length, outcome === "unavailable" ? 1 : 2);
    });
  }
  for (const capacity of [77, null, 0]) {
    test(`${label} import: full or unproven capacity (${capacity}) rejects before inventory insert`, async () => {
      const f = fixture(batch, { capacity, count: 77 });
      assert.equal((await f.run()).status, 400);
      assert.equal(f.writes.length, 0);
      assert.deepEqual(f.deletes, f.puts);
    });
  }
  test(`${label} import: successful import preserves review status and uploaded PDF`, async () => {
    const f = fixture(batch, { count: 76 });
    const response = await f.run();
    assert.equal(response.status, 201);
    assert.equal((await response.json()).status, "NEEDS_REVIEW");
    assert.equal(f.deletes.length, 0);
    assert.equal(f.writes.filter(({ query }) => query.includes("INSERT INTO ticket_inventory")).length, 1);
    assert.equal(f.locks.length, 1);
  });
}

test("single duplicate never uploads or deletes the original object", async () => {
  const f = fixture(false, { duplicate: true });
  assert.equal((await f.run()).status, 409);
  assert.deepEqual(f.puts, []);
  assert.deepEqual(f.deletes, []);
});

test("partial batch upload only cleans fresh uploaded keys", async () => {
  const f = fixture(true, { uploadFailure: true });
  assert.equal((await f.run()).status, 400);
  assert.equal(f.puts.length, 1);
  assert.deepEqual(f.deletes, f.puts);
  assert.equal(f.writes.length, 0);
});

test("cleanup waits for the writer and retains keys if any reference check is unavailable", async () => {
  let release;
  const settled = new Promise((resolve) => { release = resolve; });
  let reads = 0;
  const deletes = [];
  const database = () => ({ begin: async (_mode, run) => run(async (strings) => {
    if (strings.join("").includes("FOR UPDATE")) {
      await settled;
      return [{ id: classId }];
    }
    if (++reads === 2) throw new Error("query unavailable");
    return [];
  }) });
  const pending = cleanupUnreferencedTicketImports(database, classId, ["fresh-one", "fresh-two"], async (key) => { deletes.push(key); });
  await Promise.resolve();
  assert.equal(reads, 0);
  release();
  await pending;
  assert.equal(reads, 2);
  assert.deepEqual(deletes, []);
});

test("missing category or failed reconciliation completion retains fresh PDFs", async () => {
  for (const missing of [false, true]) {
    const deletes = [];
    const database = () => ({ begin: async (_mode, run) => {
      const result = await run(async (strings) => !missing && strings.join("").includes("FOR UPDATE") ? [{ id: classId }] : []);
      if (!missing) throw new Error("reconciliation outcome unknown");
      return result;
    } });
    await cleanupUnreferencedTicketImports(database, classId, ["fresh"], async (key) => { deletes.push(key); });
    assert.deepEqual(deletes, []);
  }
});
