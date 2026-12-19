import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import postgres from "postgres";
import * as s3 from "@aws-sdk/client-s3";
import * as pdf from "pdf-lib";
import QRCode from "qrcode";
import { venueClasses } from "../lib/event.ts";
import { isolatedModule } from "./helpers/isolated-module.mjs";

const base = "postgres://postgres@127.0.0.1:58431/sof_uat_dec9";
const schema = "refill_" + randomUUID().replaceAll("-", "");
const admin = postgres(base, { max: 1, onnotice() {} });
let sql;
const previous = Object.fromEntries(
  [
    "R2_ACCOUNT_ID",
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
    "R2_PREVIEW_BUCKET_NAME",
  ].map((k) => [k, process.env[k]]),
);
try {
  await admin.unsafe(`CREATE SCHEMA ${schema}`);
  const url = new URL(base);
  url.searchParams.set("search_path", schema);
  const migration = spawnSync(process.execPath, ["scripts/migrate.mjs"], {
    env: {
      ...process.env,
      DATABASE_URL: url.href,
      DB_TARGET: "preview",
      DEMO_MODE: "false",
    },
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(migration.status, 0, migration.stderr);
  sql = postgres(url.href, { max: 3, onnotice() {} });
  await sql`INSERT INTO site_settings(key,value) VALUES ('uat_environment','{"database":"sof_uat_dec9","bucket":"symphony-of-faith-preview","prefix":"uat/"}'::jsonb)`;
  const [actor] =
    await sql`INSERT INTO users(email,name,password_hash,role) VALUES ('refill@example.test','Refill','unused','ADMIN') RETURNING id`;
  const classes =
    await sql`SELECT id,name,capacity FROM ticket_classes WHERE mode='VENUE'`;
  const stock = [];
  for (const tier of classes)
    for (let i = 0; i < tier.capacity - (tier.name === "GOLD" ? 25 : 0); i++) {
      const id = randomUUID();
      stock.push({
        id,
        class_id: tier.id,
        file_key: "r2:uat/" + id + ".pdf",
        file_hash: createHash("sha256").update(id).digest("hex"),
        barcode: "SOF-UAT:" + id,
        original_name: "Synthetic fixture.pdf",
        verified_at: new Date(),
      });
    }
  await sql`INSERT INTO uat_stock_reserve ${sql(stock)} RETURNING id`;
  await sql`UPDATE uat_stock_reserve SET verified_at=now()`;
  Object.assign(process.env, {
    R2_ACCOUNT_ID: "a".repeat(32),
    R2_ACCESS_KEY_ID: "test",
    R2_SECRET_ACCESS_KEY: "test",
    R2_PREVIEW_BUCKET_NAME: "symphony-of-faith-preview",
  });
  const bytesByKey = new Map(),
    puts = new Map();
  let failOnce = true,
    poison = false,
    active = 0,
    peak = 0,
    authorized = true;
  class MockS3 {
    async send(command) {
      const key = command.input.Key;
      if (command instanceof s3.PutObjectCommand) {
        assert.equal(command.input.IfNoneMatch, "*");
        assert.equal(command.input.Bucket, "symphony-of-faith-preview");
        if (failOnce) {
          failOnce = false;
          throw Error("temporary S3 outage");
        }
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        assert.equal(bytesByKey.has(key), false);
        bytesByKey.set(key, Buffer.from(command.input.Body));
        puts.set(key, (puts.get(key) ?? 0) + 1);
        return {};
      }
      const bytes = bytesByKey.get(key);
      if (!bytes) throw Object.assign(Error("missing"), { name: "NoSuchKey" });
      return {
        ContentType: "application/pdf",
        ContentLength: bytes.length,
        Body: {
          transformToByteArray: async () =>
            poison ? Buffer.from("corrupt") : bytes,
        },
      };
    }
  }
  const { createUatPdf } = isolatedModule("../lib/uat-ticket-pdf.ts", {
    "./schedule.ts":await import("../lib/schedule.ts"),
    "server-only": {},
    "pdf-lib": pdf,
    qrcode: { default: QRCode },
    "@/lib/event": { venueClasses },
  });
  const refill = isolatedModule("../lib/uat-refill.ts", {
    "server-only": {},
    "node:crypto": { createHash, randomUUID },
    "@aws-sdk/client-s3": { ...s3, S3Client: MockS3 },
    "@/lib/db": { db: () => sql },
    "@/lib/auth": {
      requireAdmin: async () => ({
        id: actor.id,
        role: authorized ? "ADMIN" : "FINANCE",
        is_demo: false,
      }),
    },
    "@/lib/uat-policy": { isUatMode: () => true },
    "@/lib/event": { venueClasses },
    "@/lib/uat-ticket-pdf": { createUatPdf },
  });
  await assert.rejects(
    refill.refillUatReserveChunk(),
    /UAT_REFILL_CHUNK_FAILED/,
  );
  const [first] =
    await sql`SELECT count(*)::int AS total,count(*) FILTER(WHERE verified_at IS NOT NULL)::int AS verified,count(*) FILTER(WHERE file_hash IS NOT NULL)::int AS hashed FROM uat_refill_items`;
  assert.deepEqual(first, { total: 25, verified: 19, hashed: 20 });
  const identities = (
    await sql`SELECT id FROM uat_refill_items ORDER BY id`
  ).map((x) => x.id);
  poison = true;
  await assert.rejects(
    refill.refillUatReserveChunk(),
    /UAT_REFILL_CHUNK_FAILED/,
  );
  poison = false;
  const done = await refill.refillUatReserveChunk();
  assert.equal(done.ready, true);
  assert.equal(done.reserve, 985);
  assert.deepEqual(
    (await sql`SELECT id FROM uat_refill_items ORDER BY id`).map((x) => x.id),
    identities,
  );
  assert.equal(bytesByKey.size, 25);
  assert.ok([...puts.values()].every((x) => x === 1));
  assert.ok(peak <= 4);
  const repeated = await refill.refillUatReserveChunk();
  assert.equal(repeated.reserve, 985);
  assert.equal(bytesByKey.size, 25);
  authorized = false;
  await assert.rejects(refill.refillUatReserveChunk(), /UAT_ADMIN_REQUIRED/);
  const [audit] =
    await sql`SELECT count(*)::int AS n FROM audit_logs WHERE action='UAT_REFILL'`;
  assert.equal(audit.n, 1);
  console.log(
    "PASS actual PostgreSQL + synthetic R2: partial outage checkpoint, corrupt read refusal, same-identity resume, conditional no-overwrite, four-worker limit, 985 reserve, idempotent completion and role guard. Provider delivery was not tested here.",
  );
} finally {
  for (const [k, v] of Object.entries(previous))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  await sql?.end();
  await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
}
