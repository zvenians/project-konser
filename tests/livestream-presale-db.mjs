import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import postgres from "postgres";
import { isolatedModule } from "./helpers/isolated-module.mjs";
import * as policy from "../lib/readiness-policy.ts";
import * as catalog from "../lib/event.ts";
import { normalizeStreamConfig } from "../lib/streaming.ts";
import {settingValue} from "../lib/settings.ts";
import { ticketAvailability } from "../lib/ticket-availability.ts";
import { reservePdfPool } from "../lib/shared-inventory.ts";
import { z } from "zod";
const name = "sof_presale_" + randomUUID().replaceAll("-", "");
const root = postgres("postgres://postgres@127.0.0.1:58431/postgres", {
  max: 1,
});
let sql;
try {
  await root.unsafe(`CREATE DATABASE ${name}`);
  const url = "postgres://postgres@127.0.0.1:58431/" + name;
  const run = spawnSync(process.execPath, ["scripts/migrate.mjs"], {
    env: { ...process.env, DATABASE_URL: url, DB_TARGET: "development" },
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(run.status, 0, run.stderr);
  sql = postgres(url, { max: 4, onnotice() {} });
  const migration = await readFile(
    "db/migrations/043-livestream-presales.sql",
    "utf8",
  );
  await sql.unsafe(migration);
  await sql.unsafe(migration);
  const [actor] =
    await sql`INSERT INTO users(email,name,password_hash,role)VALUES('presale@example.test','Test admin','unused','ADMIN')RETURNING id`;
  const venues = await sql`SELECT * FROM ticket_classes WHERE mode='VENUE'`;
  const files = [];
  for (const tier of venues)
    for (let i = 0; i < tier.capacity; i++) {
      const id = randomUUID();
      files.push({
        id,
        class_id: tier.id,
        status: "AVAILABLE",
        barcode: "LOCAL-PRESALE:" + id,
        file_key: "r2:uat/" + id + ".pdf",
        file_hash: createHash("sha256").update(id).digest("hex"),
        verified_at: new Date(),
      });
    }
  await sql`INSERT INTO ticket_inventory ${sql(files)}`;
  await sql`UPDATE production_readiness SET verified=true,expires_at=now()+interval '1 day',evidence='ISOLATED SQL fixture, not production evidence' WHERE key NOT IN ('livestream_sales_approval','livestream_capacity','livestream_playback_3h')`;
  const ready = isolatedModule(
    "../lib/production-readiness.ts",
    {
      "server-only": {},
      "@/lib/db": { db: () => sql },
      "@/lib/providers": { realTransactionsEnabled: () => true },
      "@/lib/readiness-policy": policy,
      "@/lib/event": catalog,
      "@/lib/private-storage": { storageConfigured: () => true },
      "@/lib/uat-policy": { isUatMode: () => false },
      "@/lib/streaming":{ normalizeStreamConfig }, "@/lib/settings":{settingValue},
    },
    {
      process: {
        env: {
          PAYMENT_PROVIDER: "static_qris",STREAM_ACCESS_CODE_SECRET:"x".repeat(32),
          BREVO_API_KEY: "fixture",
          BREVO_SENDER_EMAIL: "fixture@example.test",
          DIKONTAK_API_TOKEN: "fixture",
          DIKONTAK_WEBHOOK_SECRET: "fixture",
        },
      },
    },
  );
  assert.ok(
    (await ready.productionReadiness("LIVESTREAM")).missing.includes(
      "livestream_sales_approval",
    ),
  );
  await sql`UPDATE production_readiness SET verified=true,expires_at=now()+interval '1 day',evidence='ISOLATED organizer approval fixture only' WHERE key='livestream_sales_approval'`;
  assert.equal(
    (await ready.productionReadiness("LIVESTREAM")).ready,
    true,
    "Unmapped packages do not block common sales readiness",
  );
  const playback = await ready.productionReadiness("LIVESTREAM", "playback");
  assert.equal(playback.ready, false);
  for (const key of [
    "livestream_capacity",
    "livestream_playback_3h",
    "streaming_configuration",

  ])
    assert.ok(playback.missing.includes(key));
  let authorized = true;
  const refreshed = [];
  const actions = isolatedModule("../lib/livestream-package-actions.ts", {
    zod: { z },
    "next/cache": { revalidatePath: (p) => refreshed.push(p) },
    "@/lib/auth": {
      requireAdmin: async () => {
        if (!authorized) throw Error("forbidden");
        return { id: actor.id, is_demo: false };
      },
    },
    "@/lib/db": { db: () => sql },
    "@/lib/production-readiness": ready,
    "@/lib/event": catalog,
    "@/lib/ticket-availability": { ticketAvailability },
  });
  // The remaining fixtures exercise pre-045 PDF bundles, never current digital sales.
  await sql`UPDATE ticket_classes SET email_only=false WHERE mode='LIVESTREAM'`
  const streams =
    await sql`SELECT * FROM ticket_classes WHERE mode='LIVESTREAM' ORDER BY price DESC`;
  // Two unknown official mappings are hypothetical fixtures in this disposable database only.
  const mapping = {
    "Simfoni Iman": "VVIP",
    "Simfoni Agung": "VIP",
    "Simfoni Pujian": "GOLD",
    "Simfoni Syukur": "SILVER",
    "Simfoni Setia": "REGULER",
    "Simfoni Harapan": "GOLD",
    "Simfoni Kasih": "REGULER",
  };
  const form = (row, pool, change = {}) => {
    const f = new FormData();
    for (const [k, v] of Object.entries({
      classId: row.id,
      pdfClassId: pool.id,
      pdfUnits: "1",
      venueAdmission: "true",
      purchaseLimit: "",
      enabled: "on",
      evidence: "DISPOSABLE DATABASE fixture; not organizer terms",
      confirmed: "on",
      ...change,
    }))
      f.set(k, v);
    return f;
  };
  const [legacy] =
    await sql`INSERT INTO orders(idempotency_key,status,total,is_demo,expires_at) VALUES(${randomUUID()},'CONFIRMED',1,true,now()+interval '1 hour')RETURNING id`;
  const agung = streams.find((s) => s.name === "Simfoni Agung");
  await sql`INSERT INTO order_items(order_id,class_id,quantity,unit_price)VALUES(${legacy.id},${agung.id},1,1000000)`;
  for (const row of streams) {
    const pool = venues.find((p) => p.name === mapping[row.name]);
    const result = await actions.configureLivestreamPackage(
      {},
      form(row, pool),
    );
    assert.equal(result.code, "SAVED", row.name);
  }
  const raceRow = streams[0],
    racePool = venues.find((p) => p.name === mapping[raceRow.name]);
  const lockIds = [raceRow.id, racePool.id].sort();
  const race = await Promise.all([
    sql.begin(async (tx) => {
      await tx`SET LOCAL lock_timeout='2s'`;
      await tx`SELECT id FROM ticket_classes WHERE id IN ${tx(lockIds)} ORDER BY id FOR UPDATE`;
      await tx`SELECT pg_sleep(0.05)`;
    }),
    actions.configureLivestreamPackage({}, form(raceRow, racePool)),
  ]);
  assert.equal(
    race[1].code,
    "SAVED",
    "Package edits and mixed-cart class locks must use the same order",
  );
  assert.equal(
    (
      await actions.configureLivestreamPackage(
        {},
        form(streams[0], venues[0], { venueAdmission: "unconfirmed-value" }),
      )
    ).code,
    "INVALID",
  );
  authorized = false;
  assert.notEqual(
    (await actions.configureLivestreamPackage({}, form(streams[0], venues[0])))
      .code,
    "SAVED",
  );
  authorized = true;
  const [fresh] =
    await sql`SELECT * FROM ticket_classes WHERE id=${streams[0].id}`;
  const reservedOrders = [];
  for (const row of streams) {
    const [pack] = await sql`SELECT * FROM ticket_classes WHERE id=${row.id}`;
    assert.equal(
      ticketAvailability(
        { ...pack, inventory_available: 77, stream_reserved: 0 },
        true,
      ).active,
      true,
    );
    await sql.begin(async (tx) => {
      const ids = await reservePdfPool(tx, pack, 1);
      const [o] =
        await tx`INSERT INTO orders(idempotency_key,status,total,expires_at)VALUES(${randomUUID()},'PENDING',${pack.price},now()-interval '1 minute')RETURNING id`;
      const [i] =
        await tx`INSERT INTO order_items(order_id,class_id,quantity,unit_price)VALUES(${o.id},${pack.id},1,${pack.price})RETURNING id`;
      await tx`INSERT INTO ticket_allocations(ticket_id,item_id)VALUES(${ids[0]},${i.id})`;
      await tx`INSERT INTO stream_entitlements(event_id,order_id,active)VALUES(${pack.event_id},${o.id},false)`;
      reservedOrders.push(o.id);
    });
  }
  assert.equal(
    (
      await sql`SELECT count(*)::int n FROM ticket_inventory WHERE status='RESERVED'`
    )[0].n,
    7,
  );
  const locked = await actions.configureLivestreamPackage(
    {},
    form(
      fresh,
      venues.find((p) => p.id !== fresh.pdf_class_id),
    ),
  );
  assert.equal(locked.code, "ACTIVE_ORDERS");
  await assert.rejects(
    sql`UPDATE ticket_classes SET venue_admission=false WHERE id=${fresh.id}`,
    /mapping is locked/,
  );
  const { expireReservations } = isolatedModule("../lib/orders.ts", {
    "server-only": {},
    "@/lib/db": { db: () => sql },
    "@/lib/demo-config": { demoModeEnabled: () => false },
  });
  await expireReservations();
  await expireReservations();
  assert.equal(
    (
      await sql`SELECT count(*)::int n FROM ticket_inventory WHERE status='AVAILABLE'`
    )[0].n,
    985,
  );
  assert.equal(
    (
      await sql`SELECT count(*)::int n FROM orders WHERE id=ANY(${reservedOrders}::uuid[]) AND status='EXPIRED'`
    )[0].n,
    7,
  );
  assert.equal(
    (await sql`SELECT count(*)::int n FROM ticket_allocations`)[0].n,
    0,
  );
  const pool = venues[0];
  const all =
    await sql`SELECT id FROM ticket_inventory WHERE class_id=${pool.id} ORDER BY id`;
  await sql`UPDATE ticket_inventory SET status='VOIDED' WHERE class_id=${pool.id} AND id<>${all[0].id}`;
  const requests = await Promise.allSettled([
    sql.begin((tx) =>
      reservePdfPool(
        tx,
        { pdf_class_id: pool.id, pdf_units_per_unit: 1, venue_admission: true },
        1,
      ),
    ),
    sql.begin((tx) =>
      reservePdfPool(
        tx,
        { pdf_class_id: pool.id, pdf_units_per_unit: 1, venue_admission: true },
        1,
      ),
    ),
  ]);
  assert.equal(requests.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(requests.filter((r) => r.status === "rejected").length, 1);
  assert.equal(
    (
      await sql`SELECT count(*)::int n FROM audit_logs WHERE action='CONFIGURE_LIVESTREAM_PACKAGE'`
    )[0].n,
    8,
  );
  assert.equal(
    (await sql`SELECT count(*)::int n FROM ticket_inventory`)[0].n,
    985,
  );
  console.log(
    "PASS real isolated PostgreSQL: 043 replay, all seven technical package configurations (two hypothetical test mappings only), presales with no video, blocked unverified playback, real admin actions, role denial, legacy demo preservation, mapping lock, seven shared reservations, idempotent expiry, exact 985 capacity and concurrent last-PDF exclusion. No external provider call or production stock used.",
  );
} finally {
  await sql?.end();
  await root.unsafe(`DROP DATABASE IF EXISTS ${name}`);
  await root.end();
}
