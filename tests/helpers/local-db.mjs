import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import postgres from "postgres";

export async function isolatedLocalDatabase(prefix, run) {
  const target = new URL(process.env.DATABASE_URL ?? "postgres://postgres@127.0.0.1:58431/sof_operations_test");
  assert.ok(["postgres:", "postgresql:"].includes(target.protocol));
  assert.equal(target.hostname, "127.0.0.1", "Only the isolated local PostgreSQL target is allowed");
  assert.equal(target.port, "58431");
  assert.equal(target.pathname, "/sof_operations_test");
  assert.equal(target.search, "", "Connection overrides are not allowed");
  assert.equal(target.hash, "");
  const sql = postgres(target.href, { max: 1, connect_timeout: 3 });
  const schema = prefix + "_" + randomUUID().replaceAll("-", "");
  assert.match(schema, /^[a-z_]+[a-f0-9]+$/);
  const rollback = new Error("Rollback isolated SQL proof");
  try {
    await assert.rejects(sql.begin(async tx => {
      await tx.unsafe(`CREATE SCHEMA ${schema}; SET LOCAL search_path TO ${schema},pg_catalog`);
      await run(tx);
      throw rollback;
    }), error => error === rollback);
    const [remaining] = await sql`SELECT count(*)::int AS count FROM pg_namespace WHERE nspname=${schema}`;
    assert.equal(remaining.count, 0, "Isolated schema must be rolled back");
  } finally {
    await sql.end();
  }
}
