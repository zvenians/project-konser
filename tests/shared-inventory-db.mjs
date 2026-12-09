import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import postgres from "postgres";
import { reservePdfPool } from "../lib/shared-inventory.ts";
import { isolatedModule } from "./helpers/isolated-module.mjs";
import { hasCapability } from "../lib/permissions.ts";

const name = "sof_shared_" + randomUUID().replaceAll("-", "");
const admin = postgres("postgres://postgres@127.0.0.1:58431/postgres", {
  max: 1,
});
let sql;
try {
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const url = `postgres://postgres@127.0.0.1:58431/${name}`;
  const migrate = spawnSync(process.execPath, ["scripts/migrate.mjs"], {
    env: { ...process.env, DATABASE_URL: url, DB_TARGET: "development" },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(migrate.status, 0, migrate.stderr);
  sql = postgres(url, { max: 4, onnotice() {} });
  const [pool] =
    await sql`SELECT * FROM ticket_classes WHERE mode='VENUE' ORDER BY price DESC LIMIT 1`;
  assert.equal(pool.pdf_class_id, pool.id);
  assert.equal(pool.pdf_units_per_unit, 1);
  const [inserted]=await sql`INSERT INTO ticket_classes(event_id,name,mode,price,capacity) VALUES(${pool.event_id},'Isolated venue insert','VENUE',100000,1) RETURNING id,pdf_class_id`;
  assert.equal(inserted.id,inserted.pdf_class_id);
  const [streams] =
    await sql`SELECT count(*)::int AS total FROM ticket_classes WHERE mode='LIVESTREAM' AND (pdf_class_id IS NOT NULL OR pdf_units_per_unit IS NOT NULL OR venue_admission IS NOT NULL)`;
  assert.equal(streams.total, 0, "Unknown official mappings remain unknown");
  await assert.rejects(
    sql.begin((tx) =>
      reservePdfPool(
        tx,
        { pdf_class_id: null, pdf_units_per_unit: null, venue_admission: null },
        1,
      ),
    ),
    /PDF_MAPPING_UNCONFIRMED/,
  );
  for (let index = 0; index < 3; index++) {
    const id = randomUUID();
    await sql`INSERT INTO ticket_inventory(id,class_id,file_key,file_hash,barcode,status) VALUES(${id},${pool.id},${"r2:test/" + id},${id.replaceAll("-", "").repeat(2)},${"SOF-UAT:" + id},'AVAILABLE')`;
  }
  const venue = {
    pdf_class_id: pool.id,
    pdf_units_per_unit: 1,
    venue_admission: true,
  };
  const testStream = { ...venue, venue_admission: false };
  await sql.begin(async (tx) => {
    const first = await reservePdfPool(tx, venue, 1);
    const second = await reservePdfPool(tx, testStream, 1);
    assert.notEqual(
      first[0],
      second[0],
      "Mixed packages cannot reserve the same PDF",
    );
  });
  const outcomes = await Promise.allSettled(
    [venue, testStream].map((mapping) =>
      sql.begin((tx) => reservePdfPool(tx, mapping, 1)),
    ),
  );
  assert.equal(
    outcomes.filter((row) => row.status === "fulfilled").length,
    1,
    "Two attendance types compete for the same last PDF",
  );
  assert.equal(outcomes.filter((row) => row.status === "rejected").length, 1);
  await sql`UPDATE ticket_inventory SET status='AVAILABLE' WHERE status='RESERVED'`;
  const [retired] =
    await sql`UPDATE ticket_inventory SET status='VOIDED' WHERE id=(SELECT id FROM ticket_inventory LIMIT 1) RETURNING id`;
  await assert.rejects(
    sql.begin((tx) => reservePdfPool(tx, venue, 3)),
    /STOCK_UNAVAILABLE/,
  );
  const ids = await sql.begin((tx) => reservePdfPool(tx, testStream, 2));
  assert.ok(!ids.includes(retired.id), "Voided QR never returns to stock");
  const [user] =
    await sql`INSERT INTO users(email,name,password_hash,role) VALUES('admin@isolated.test','Admin','unused','ADMIN') RETURNING id`;
  const [order] =
    await sql`INSERT INTO orders(idempotency_key,total,expires_at) VALUES(${randomUUID()},100000,now()+interval '1 hour') RETURNING id`;
  await sql`UPDATE orders SET status='PAYMENT_REVIEW' WHERE id=${order.id}`;
  await sql`UPDATE orders SET status='PAYMENT_REVIEW' WHERE id=${order.id}`;
  await sql`UPDATE orders SET status='CONFIRMED' WHERE id=${order.id}`;
  const [events] =
    await sql`SELECT count(*)::int AS total FROM ops_notifications WHERE source_id=${order.id}`;
  assert.equal(
    events.total,
    3,
    "Duplicate database updates do not duplicate notifications",
  );
  await sql`INSERT INTO audit_logs(actor_id,action,resource_id) VALUES(${user.id},'CHECK_IN_INVALID',${randomUUID()})`;
  for (const role of ["ADMIN", "FINANCE", "CHECK_IN", "STREAM_OPERATOR"]) {
    const feed = isolatedModule("../lib/ops-notifications.ts", {
      "server-only": {},
      "@/lib/auth": {
        currentUser: async () => ({ id: user.id, role, is_demo: false }),
      },
      "@/lib/permissions": { hasCapability },
      "@/lib/db": { db: () => sql },
    });
    const result = await feed.notificationFeed();
    assert.equal(
      result.rows.some((row) => row.kind === "ORDER"),
      ["ADMIN", "FINANCE"].includes(role),
    );
    assert.equal(
      result.rows.some((row) => row.kind === "CHECK_IN"),
      ["ADMIN", "CHECK_IN"].includes(role),
    );
    if (role === "FINANCE") {
      await sql`INSERT INTO ops_notification_reads(user_id,notification_id) SELECT ${user.id},id FROM ops_notifications WHERE capability='finance'`;
      assert.equal((await feed.notificationFeed()).unread, 0);
    }
  }
  console.log(
    "PASS: all migrations; mixed shared allocations; concurrent last-ticket purchase; unmapped denial; voided preservation; real notification triggers, deduplication, read persistence and four-role visibility.",
  );
} finally {
  await sql?.end();
  await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
  await admin.end();
}
