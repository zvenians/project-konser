import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { isDatabaseUnavailable } from "../lib/database-policy.ts";
import ts from "typescript";
import { z } from "zod";

const target = new URL(process.env.DATABASE_URL);
assert.equal(target.hostname, "127.0.0.1");
assert.equal(target.port, "58431");
assert.equal(target.pathname, "/sof_operations_test");
const sql = postgres(target.href, { max: 1, connect_timeout: 3 });
const schema = "checkin_proof_" + randomUUID().replaceAll("-", "");
const rollback = new Error("Rollback isolated check-in proof");
try {
  await assert.rejects(
    sql.begin(async (tx) => {
      await tx.unsafe(`CREATE SCHEMA ${schema}; SET LOCAL search_path TO ${schema},pg_catalog;
      CREATE TABLE events(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),starts_at timestamptz NOT NULL,ends_at timestamptz NOT NULL);
      CREATE TABLE ticket_classes(id uuid PRIMARY KEY,event_id uuid,mode text,venue_admission boolean DEFAULT true);
      CREATE TABLE ticket_inventory(id uuid PRIMARY KEY,class_id uuid,status text,barcode text,is_demo boolean DEFAULT false);
      CREATE TABLE orders(id uuid PRIMARY KEY,status text,is_demo boolean DEFAULT false);
      CREATE TABLE order_items(id uuid PRIMARY KEY,order_id uuid,class_id uuid,admits_venue boolean DEFAULT true,email_only boolean DEFAULT false,purchased_event uuid,reserved_pool uuid);
      CREATE TABLE ticket_allocations(ticket_id uuid PRIMARY KEY,item_id uuid);
      CREATE TABLE ticket_checkins(ticket_id uuid PRIMARY KEY,checked_in_by uuid,checked_in_at timestamptz DEFAULT now());
      CREATE TABLE audit_logs(actor_id uuid,action text,resource_id uuid,details jsonb);`);
      const [legacy] =
        await tx`INSERT INTO events(starts_at,ends_at) VALUES(now()-interval '1 hour',now()+interval '1 hour') RETURNING *`;
      const migration = (
        await readFile(
          new URL("../db/migrations/036-checkin-window.sql", import.meta.url),
          "utf8",
        )
      )
        .trim()
        .replace(/^BEGIN;\s*/i, "")
        .replace(/\s*COMMIT;$/i, "");
      await tx.unsafe(migration);
      const [seeded] = await tx`SELECT * FROM events WHERE id=${legacy.id}`;
      assert.equal(+seeded.checkin_opens_at, +legacy.starts_at);
      assert.equal(+seeded.checkin_closes_at, +legacy.ends_at);
      const [inserted] =
        await tx`INSERT INTO events(starts_at,ends_at) VALUES(now(),now()+interval '1 hour') RETURNING *`;
      assert.equal(+inserted.checkin_opens_at, +inserted.starts_at);
      assert.equal(+inserted.checkin_closes_at, +inserted.ends_at);
      const [explicit] =
        await tx`INSERT INTO events(starts_at,ends_at,checkin_opens_at,checkin_closes_at)
      VALUES(now()+interval '1 day',now()+interval '2 days',now(),now()+interval '1 hour') RETURNING *`;
      assert.notEqual(+explicit.checkin_opens_at, +explicit.starts_at);
      assert.notEqual(+explicit.checkin_closes_at, +explicit.ends_at);
      const [manual] =
        await tx`UPDATE events SET checkin_opens_at=now()-interval '3 hours',checkin_closes_at=now()+interval '4 hours'
      WHERE id=${legacy.id} RETURNING *`;
      await tx.unsafe(migration);
      const [rerun] = await tx`SELECT * FROM events WHERE id=${legacy.id}`;
      assert.equal(
        +rerun.checkin_opens_at,
        +manual.checkin_opens_at,
        "Direct SQL rerun preserves manually configured opening",
      );
      assert.equal(
        +rerun.checkin_closes_at,
        +manual.checkin_closes_at,
        "Direct SQL rerun preserves manually configured closing",
      );
      await tx`UPDATE events SET starts_at=now()+interval '1 day',ends_at=now()+interval '2 days' WHERE id=${legacy.id}`;
      const [independent] =
        await tx`SELECT * FROM events WHERE id=${legacy.id}`;
      assert.equal(+independent.checkin_opens_at, +manual.checkin_opens_at);
      assert.equal(+independent.checkin_closes_at, +manual.checkin_closes_at);
      for (const expression of [
        "checkin_opens_at",
        "checkin_opens_at-interval '1 second'",
        "'infinity'::timestamptz",
        "NULL",
      ])
        await assert.rejects(
          tx.savepoint((sp) =>
            sp.unsafe(
              `UPDATE events SET checkin_closes_at=${expression} WHERE id='${legacy.id}'`,
            ),
          ),
          { code: expression === "NULL" ? "23502" : "23514" },
        );

      const tier = randomUUID(),
        ticket = randomUUID(),
        order = randomUUID(),
        item = randomUUID(),
        actor = randomUUID();
      await tx`INSERT INTO ticket_classes(id,event_id,mode) VALUES(${tier},${legacy.id},'VENUE')`;
      await tx`INSERT INTO ticket_inventory(id,class_id,status,barcode) VALUES(${ticket},${tier},'SOLD','unchanged-original-qr-value')`;
      await tx`INSERT INTO orders(id,status) VALUES(${order},'CONFIRMED')`;
      await tx`INSERT INTO order_items VALUES(${item},${order},${tier},true,false,${legacy.id},${tier})`;
      await tx`INSERT INTO ticket_allocations VALUES(${ticket},${item})`;
      const source = await readFile(
        new URL("../app/api/admin/check-in/route.ts", import.meta.url),
        "utf8",
      );
      const code = ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
        },
      }).outputText;
      const imports = {
        "@/lib/database-policy":{isDatabaseUnavailable}, "node:crypto": { randomUUID },
        "next/server": { NextResponse: Response },
        zod: { z },
        "@/lib/auth": {
          requireCheckIn: async () => ({ id: actor, role: "CHECK_IN" }),
        },
        "@/lib/db": { db: () => ({ begin: (callback) => callback(tx) }) },
        "@/lib/demo-config": { demoModeEnabled: () => false },
        "@/lib/security-rate-limit": { consumeRateLimit: async () => true },
      };
      const exports = {};
      new Function("require", "exports", code)((name) => {
        assert.ok(name in imports);
        return imports[name];
      }, exports);
      const scan = async (barcode = "unchanged-original-qr-value") => {
        const response = await exports.POST(
          new Request("http://localhost/api/admin/check-in", {
            method: "POST",
            body: JSON.stringify({ barcode }),
          }),
        );
        return [response.status, (await response.json()).code];
      };
      await tx`UPDATE events SET checkin_opens_at=now(),checkin_closes_at=now()+interval '1 hour' WHERE id=${legacy.id}`;
      assert.deepEqual(
        await scan(),
        [200, "SUCCESS"],
        "Opening instant is inclusive, even before concert start",
      );
      assert.deepEqual(await scan(), [409, "ALREADY_USED"]);
      await tx`DELETE FROM ticket_checkins WHERE ticket_id=${ticket}`;
      await tx`UPDATE events SET checkin_opens_at=now()-interval '1 hour',checkin_closes_at=now() WHERE id=${legacy.id}`;
      assert.deepEqual(
        await scan(),
        [403, "CHECK_IN_CLOSED"],
        "Closing instant is exclusive",
      );
      assert.deepEqual(await scan("unknown-code"), [404, "INVALID"]);
      const [unused] =
        await tx`SELECT count(*)::int AS total FROM ticket_checkins`;
      assert.equal(unused.total, 0);
      await tx`UPDATE events SET checkin_opens_at=now()+interval '1 second',checkin_closes_at=now()+interval '1 hour' WHERE id=${legacy.id}`;
      assert.deepEqual(
        await scan(),
        [403, "CHECK_IN_CLOSED"],
        "Admission before opening is refused",
      );
      await tx`UPDATE events SET starts_at=now()-interval '2 days',ends_at=now()-interval '1 day',
      checkin_opens_at=now()-interval '1 hour',checkin_closes_at=now()+interval '1 hour' WHERE id=${legacy.id}`;
      assert.deepEqual(
        await scan(),
        [200, "SUCCESS"],
        "Open check-in remains usable after concert end",
      );
      throw rollback;
    }),
    (error) => error === rollback,
  );
  const [remaining] =
    await sql`SELECT count(*)::int AS total FROM pg_namespace WHERE nspname=${schema}`;
  assert.equal(remaining.total, 0);
  console.log(
    "PASS: migration defaults, idempotent direct SQL rerun preserves manual window, insert-only seeding, independent edits, constraints, exact boundaries, real route SQL and duplicate rejection; schema rolled back.",
  );
} finally {
  await sql.end();
}
