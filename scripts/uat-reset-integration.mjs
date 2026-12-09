import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs/promises";
import { spawnSync } from "node:child_process";
import postgres from "postgres";

// Rehearse only in a new schema on the already-running local PostgreSQL instance.
const base = "postgres://postgres@127.0.0.1:58431/sof_uat_dec9";
const root = postgres("postgres://postgres@127.0.0.1:58431/postgres", {
  max: 1,
});
const schema = `uat_rehearsal_${randomUUID().replaceAll("-", "")}`;
let sql;
try {
  const found =
    await root`SELECT 1 FROM pg_database WHERE datname='sof_uat_dec9'`;
  if (!found.length) await root.unsafe("CREATE DATABASE sof_uat_dec9");
  const admin = postgres(base, { max: 1 });
  try {
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
  } finally {
    await admin.end();
  }
  const url = new URL(base);
  url.searchParams.set("search_path", schema);
  const child = spawnSync(process.execPath, ["scripts/migrate.mjs"], {
    env: {
      ...process.env,
      DATABASE_URL: url.href,
      DEMO_MODE: "false",
      DB_TARGET: "preview",
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(child.status, 0, child.stderr);
  sql = postgres(url.href, { max: 3, prepare: false, onnotice: () => {} });
  const body = await fs.readFile(
    "db/migrations/037-uat-stock-reserve.sql",
    "utf8",
  );
  await sql.unsafe(body);
  await sql.unsafe(body);
  await sql`INSERT INTO site_settings(key,value) VALUES ('uat_environment',
    '{"database":"sof_uat_dec9","bucket":"symphony-of-faith-preview","prefix":"uat/"}'::jsonb)`;
  const users = await sql`INSERT INTO users(email,name,password_hash,role)
    SELECT role||'@uat.example.test',role,'unused',role FROM unnest(ARRAY['ADMIN','FINANCE','CHECK_IN','STREAM_OPERATOR']) role RETURNING id,role`;
  const actor = users.find((u) => u.role === "ADMIN").id;
  const classes =
    await sql`SELECT id,capacity FROM ticket_classes WHERE mode='VENUE'`;
  for (const tier of classes) {
    for (let index = 0; index < tier.capacity * 3; index++) {
      const id = randomUUID();
      await sql`INSERT INTO uat_stock_reserve(id,class_id,file_key,file_hash,barcode,original_name,verified_at,activated_at)
        VALUES (${id},${tier.id},${`r2:uat/${id}.pdf`},${createHash("sha256").update(id).digest("hex")},${`SOF-UAT:${id}`},'Synthetic UAT fixture.pdf',now(),${index < tier.capacity ? new Date() : null})`;
    }
  }
  await sql`INSERT INTO ticket_inventory(id,class_id,file_key,file_hash,barcode,status,verified_at,original_name)
    SELECT id,class_id,file_key,file_hash,barcode,'AVAILABLE',verified_at,original_name FROM uat_stock_reserve WHERE activated_at IS NOT NULL`;
  const original = (await sql`SELECT id FROM ticket_inventory`).map(
    (t) => t.id,
  );
  const [order] =
    await sql`INSERT INTO orders(idempotency_key,status,total,expires_at) VALUES (${randomUUID()},'CONFIRMED',2000000,now()+interval '1 hour') RETURNING id`;
  const [ticket] = await sql`SELECT id,class_id FROM ticket_inventory LIMIT 1`;
  const [item] =
    await sql`INSERT INTO order_items(order_id,class_id,quantity,unit_price) VALUES (${order.id},${ticket.class_id},1,2000000) RETURNING id`;
  await sql`INSERT INTO ticket_allocations(ticket_id,item_id) VALUES (${ticket.id},${item.id})`;
  await sql`UPDATE ticket_inventory SET status='SOLD' WHERE id=${ticket.id}`;
  await sql`INSERT INTO ticket_checkins(ticket_id,checked_in_by) VALUES (${ticket.id},${actor})`;
  const [event] = await sql`SELECT id FROM events LIMIT 1`;
  const [entitlement] =
    await sql`INSERT INTO stream_entitlements(user_id,event_id,order_id,active) VALUES (${actor},${event.id},${order.id},true) RETURNING id`;
  await sql`INSERT INTO stream_viewer_sessions(user_id,event_id,entitlement_id,token_hash) VALUES (${actor},${event.id},${entitlement.id},${randomUUID()})`;
  for (const state of ["PENDING", "UNKNOWN", "PROCESSING"])
    await sql`INSERT INTO delivery_jobs(order_id,channel,kind,recipient,status,attempt_lease,submission_started_at)
    VALUES (${order.id},'EMAIL',${state},'synthetic@example.test',${state},${randomUUID()},${state === "PROCESSING" ? new Date() : null})`;
  const oldDispatches =
    await sql`SELECT id,dispatch_key,attempt_lease FROM delivery_jobs`;
  for (const user of users.filter((u) => u.role !== "ADMIN")) {
    await assert.rejects(
      sql`SELECT reset_uat_stock(${user.id}::uuid,${randomUUID()}::uuid)`,
      /UAT_ADMIN_REQUIRED/,
    );
  }
  const [unchanged] =
    await sql`SELECT count(*)::int AS n FROM ticket_inventory WHERE status<>'VOIDED'`;
  assert.equal(unchanged.n, 985);
  const request = randomUUID();
  // A worker with an uncommitted submission blocks reset, then receives a fenced dispatch key.
  let releaseWorker;
  let workerStarted;
  const start = new Promise((resolve) => {
    workerStarted = resolve;
  });
  const release = new Promise((resolve) => {
    releaseWorker = resolve;
  });
  const worker = sql.begin(async (tx) => {
    await tx`SELECT id FROM delivery_jobs WHERE status='PROCESSING' FOR UPDATE`;
    workerStarted();
    await release;
  });
  await start;
  let completed = false;
  const reset = sql.begin(async (tx) => {
    await tx`SET LOCAL statement_timeout='15s'`;
    const [row] =
      await tx`SELECT reset_uat_stock(${actor}::uuid,${request}::uuid) AS result`;
    completed = true;
    return row.result;
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(completed, false);
  releaseWorker();
  await worker;
  const result = await reset;
  assert.equal(result.available, 985);
  assert.equal(result.voided, 985);
  const [retry] =
    await sql`SELECT reset_uat_stock(${actor}::uuid,${request}::uuid) AS result`;
  assert.deepEqual(retry.result, result);
  for (const old of oldDispatches) {
    const stale =
      await sql`UPDATE delivery_jobs SET status='SENT' WHERE id=${old.id} AND dispatch_key=${old.dispatch_key} RETURNING id`;
    assert.equal(stale.length, 0);
  }
  const [state] = await sql`SELECT
    (SELECT count(*)::int FROM ticket_inventory WHERE id=ANY(${original}) AND status='VOIDED') AS old_voided,
    (SELECT count(*)::int FROM ticket_inventory WHERE id<>ALL(${original}) AND status='AVAILABLE') AS fresh,
    (SELECT count(*)::int FROM ticket_allocations) AS allocations,
    (SELECT count(*)::int FROM ticket_checkins) AS checkins,
    (SELECT count(*)::int FROM delivery_jobs WHERE status='FAILED' AND failure_class='PERMANENT' AND attempt_lease IS NULL) AS cancelled_jobs,
    (SELECT count(*)::int FROM stream_entitlements WHERE active) AS active_entitlements,
    (SELECT count(*)::int FROM stream_viewer_sessions WHERE active) AS active_viewers,
    (SELECT count(*)::int FROM orders WHERE status<>'CANCELLED') AS active_orders,
    (SELECT count(*)::int FROM audit_logs WHERE action='UAT_RESET') AS resets`;
  assert.deepEqual(state, {
    old_voided: 985,
    fresh: 985,
    allocations: 1,
    checkins: 1,
    cancelled_jobs: 3,
    active_entitlements: 0,
    active_viewers: 0,
    active_orders: 0,
    resets: 1,
  });
  const secondRequest = randomUUID();
  const [secondReset] =
    await sql`SELECT reset_uat_stock(${actor}::uuid,${secondRequest}::uuid) AS result`;
  assert.equal(secondReset.result.available, 985);
  const [secondState] =
    await sql`SELECT count(*) FILTER(WHERE status='AVAILABLE')::int AS available,count(*) FILTER(WHERE status='VOIDED')::int AS voided FROM ticket_inventory`;
  assert.deepEqual(secondState, { available: 985, voided: 1970 });
  const [sameSecond] =
    await sql`SELECT reset_uat_stock(${actor}::uuid,${secondRequest}::uuid) AS result`;
  assert.deepEqual(sameSecond.result, secondReset.result);
  await assert.rejects(
    sql`SELECT reset_uat_stock(${actor}::uuid,${randomUUID()}::uuid)`,
    /UAT_RESERVE_EMPTY/,
  );
  const [after] =
    await sql`SELECT count(*)::int AS n FROM ticket_inventory WHERE status='AVAILABLE'`;
  assert.equal(after.n, 985);
  console.log(
    "UAT rehearsal passed: idempotent DDL, role denial, fresh QR/IDs, history retention, two successive resets with 985 restored, reset retry, exhausted-reserve rollback, delivery submission race and stale acknowledgement fencing.",
  );
} finally {
  if (sql) await sql.end();
  await root.end();
}
