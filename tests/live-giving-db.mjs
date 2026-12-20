// node --experimental-strip-types --test tests/live-giving-db.mjs
// Independent connections are required to exercise actual concurrent commits.
import test from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import * as crypto from "node:crypto";
import { readFileSync } from "node:fs";
import postgres from "postgres";
import { z } from "zod";
import { isolatedModule } from "./helpers/isolated-module.mjs";
import * as giving from "../lib/giving.ts";
import * as settings from "../lib/settings.ts";
import * as streaming from "../lib/streaming.ts";
import * as proof from "../lib/payment-proof.ts";
import * as cleanup from "../lib/payment-proof-cleanup.ts";

process.env.STREAM_ACCESS_CODE_SECRET = "test-only".repeat(5);
process.env.NEXT_PUBLIC_APP_URL = "https://example.test";
const tasks = [],
  mail = [];
const uuid = crypto.randomUUID;
const target = "postgres://postgres@127.0.0.1:58431/sof_operations_test";
const schema = "live_giving_" + uuid().replaceAll("-", "");
const sql = postgres(target, {
  max: 8,
  connect_timeout: 3,
  connection: { search_path: schema + ",pg_catalog", statement_timeout: 10000 },
  onnotice() {},
});
const migration = (name) =>
  readFileSync(
    new URL("../db/migrations/" + name + ".sql", import.meta.url),
    "utf8",
  );
async function setup() {
  await sql.begin(async (tx) => {
    const [check] =
      await tx`select current_database() as db,host(inet_server_addr()) as host,inet_server_port() as port`;
    assert.equal(check.db, "sof_operations_test");
    // Actions publishes the service on loopback, while PostgreSQL sees its Docker bridge.
    assert.equal(new URL(target).hostname, "127.0.0.1");
    if (process.env.CI === "true")
      assert.match(
        check.host,
        /^(?:127\.0\.0\.1|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)$/,
      );
    else assert.equal(check.host, "127.0.0.1");
    assert.equal(check.port, 58431);
    await tx`create schema ${tx(schema)}`;
    const [path] = await tx`select current_schema() as name`;
    assert.equal(path.name, schema);
    for (const table of [
      "events",
      "users",
      "orders",
      "order_items",
      "donations",
      "donation_campaigns",
      "site_settings",
      "bank_receipts",
      "payment_submissions",
      "payment_exceptions",
      "audit_logs",
      "claim_sessions",
      "stream_viewer_sessions",
      "stream_entitlements",
      "security_rate_limits",
    ]) {
      await tx`create table ${tx(table)} (like public.${tx(table)} including all)`;
    }
    // LIKE copies constraints but omits the order deadline trigger introduced in 050.
    if (
      (
        await tx`select 1 from information_schema.columns where table_schema=${schema} and table_name='orders' and column_name='original_deadline'`
      ).length
    )
      await tx`alter table orders alter column original_deadline set default now()`;
    const access = migration("047-access-identity-and-rights");
    await tx.unsafe(
      access.match(
        /CREATE OR REPLACE FUNCTION stream_email_digest[\s\S]*?;/i,
      )[0],
    );
    await tx.unsafe(
      access.match(/CREATE OR REPLACE VIEW stream_slots AS[^;]+;/i)[0],
    );
    for (const name of ["019-qris-merchant-ledger", "049-giving"]) {
      await tx.unsafe(
        migration(name)
          .replace(/^BEGIN;/i, "")
          .replace(/COMMIT;\s*$/i, ""),
      );
    }
  });
}
const context = new AsyncLocalStorage();
const deps = {
  "server-only": {},
  "node:crypto": crypto,
  "@/lib/db": { db: () => sql },
};
const guest = isolatedModule("../lib/guest.ts", {
  "@/lib/payment-mail-links": {},
  ...deps,
  "next/headers": {
    cookies: async () => ({
      get: (key) =>
        key === guest.claimCookieName("LIVESTREAM")
          ? { value: context.getStore().cookie }
          : undefined,
    }),
  },
});
const live = isolatedModule("../lib/live-giving.ts", {
  ...deps,
  "@/lib/guest": guest,
  "@/lib/demo-config": { demoModeEnabled: () => false },
  "@/lib/streaming": streaming,
});
const files = new Set();
let afterStore;
const route = isolatedModule("../app/api/livestream/giving/route.ts", {
  ...deps,
  zod: { z },
  "next/server": { after: (fn) => tasks.push(fn) },
  "@/lib/settings": settings,
  "@/lib/streaming": streaming,
  "@/lib/demo-config": { demoModeEnabled: () => false },
  "@/lib/providers": {
    productionProviders: { email: { send: async (msg) => mail.push(msg) } },
  },
  "@/lib/delivery-worker": { processDeliveryJobs: async () => {} },
  "@/lib/guest": guest,
  "@/lib/live-giving": live,
  "@/lib/giving": giving,
  "@/lib/giving-settings": isolatedModule("../lib/giving-settings.ts", {
    ...deps,
    "./giving": giving,
    "./settings": settings,
  }),
  "@/lib/security-rate-limit": isolatedModule(
    "../lib/security-rate-limit.ts",
    deps,
  ),
  "@/lib/payment-proof": proof,
  "@/lib/payment-proof-cleanup": cleanup,
  "@/lib/uat-policy": { isUatMode: () => false },
  "@/lib/production-readiness": { requireSalesReady: async () => {} },
  "@/lib/donation-receipts": {
    renderDonationReceipt: async (d) => Buffer.from(d.id),
  },
  "@/lib/private-storage": {
    putPrivateObject: async (key) => {
      files.add(key);
      await afterStore?.();
      return { key };
    },
    deletePrivateObject: async (key) => files.delete(key),
  },
});
async function buyer(event, email, devices = 1) {
  const [order] =
    await sql`insert into orders(buyer_email,idempotency_key,status,total,expires_at) values(${email},${uuid()},'CONFIRMED',100000,now()) returning id`;
  await sql`insert into order_items(order_id,class_id,quantity,unit_price,purchased_event,purchased_mode,purchased_name,email_only) values(${order.id},${uuid()},${devices},100000,${event},'LIVESTREAM','Stream',true)`;
  const [ent] =
    await sql`insert into stream_entitlements(order_id,event_id,active) values(${order.id},${event},true) returning id`;
  const sessions = [];
  for (let i = 0; i < devices; i++) {
    const cookie = uuid(),
      token = crypto.randomBytes(32).toString("base64url");
    const [claim] =
      await sql`insert into claim_sessions(scope,token_hash,destination_hash,expires_at,stream_event,stream_demo) values('LIVESTREAM',${guest.tokenDigest(cookie)},${guest.tokenDigest(email)},now()+interval '1 hour',${event},false) returning id`;
    await sql`insert into stream_viewer_sessions(entitlement_id,event_id,claim_session_id,token_hash,active,last_heartbeat) values(${ent.id},${event},${claim.id},${streaming.streamTokenHash(token)},true,now())`;
    sessions.push({ cookie, token, email, claim: claim.id, ent: ent.id });
  }
  return sessions;
}
async function call(
  user,
  body,
  query = "",
  expected = 200,
  origin = "https://example.test",
) {
  const headers = { origin, "x-viewer-session": user.token };
  if (user.link) headers["x-gift-access"] = user.link;
  const form = body instanceof FormData;
  if (body && !form) headers["content-type"] = "application/json";
  const method = body ? "POST" : "GET";
  const res = await context.run(user, () =>
    route[method](
      new Request("https://example.test/api/livestream/giving" + query, {
        method,
        headers,
        body: form ? body : JSON.stringify(body),
      }),
    ),
  );
  const data =
    res.headers.get("content-type") === "application/pdf"
      ? await res.text()
      : await res.json();
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  if (expected) assert.equal(res.status, expected, JSON.stringify(data));
  if (!expected && res.status >= 500)
    assert.fail(`Unexpected HTTP ${res.status} ${JSON.stringify(data)}`);
  return data;
}
const get = (u, q = "", status = 200) => call(u, undefined, q, status);
const input = (u, patch = {}) => ({
  key: uuid(),
  email: u.email,
  name: "Maya",
  amount: "12345",
  publish: true,
  anonymous: false,
  locale: "id",
  ...patch,
});
function upload(id, valid = true) {
  const f = new FormData();
  f.set("id", id);
  f.set(
    "proof",
    new File(
      [
        valid
          ? Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAE0lEQVQImWP4z8DwnwGM/zMwAAAf7gP9qS/A4gAAAABJRU5ErkJggg==",
              "base64",
            )
          : "invalid",
      ],
      "proof.png",
      { type: "image/png" },
    ),
  );
  return f;
}
// Model the external reviewer at the SQL boundary. No delivery or provider calls.
async function verify(id, reference = uuid(), at = new Date()) {
  return sql.begin(async (tx) => {
    const [gift] =
      await tx`update donations set status='VERIFIED',verified_at=${at},bank_reference=${reference} where id=${id} and status='PENDING' returning amount`;
    if (!gift) return false;
    await tx`insert into bank_receipts(source_id,source_type,bank_reference,amount,recorded_by,merchant_paid_at) values(${id},'DONATION',${reference},${gift.amount},${uuid()},now())`;
    await tx`update payment_submissions set status='VERIFIED',qris_reference=${reference},reviewed_at=now() where source_id=${id} and status='SUBMITTED'`;
    return true;
  });
}

test("live giving on isolated loopback PostgreSQL", async (t) => {
  t.after(async () => {
    try {
      await sql`drop schema if exists ${sql(schema)} cascade`;
    } finally {
      await sql.end();
    }
  });
  await setup();
  const event = uuid(),
    other = uuid();
  for (const eid of [event, other])
    await sql`insert into events(id,title,starts_at,ends_at,venue,instagram,timezone,checkin_opens_at,checkin_closes_at) values (${eid},'Live',now(),now()+interval '1 hour','Venue','test','Asia/Jakarta',now()-interval '1 hour',now()+interval '30 minutes')`;
  await sql`insert into donation_campaigns(event_id,title) values (${event},'One'),(${other},'Two')`;
  const stream = {
    state: "LIVE",
    viewerAccess: true,
    scheduledStart: new Date(Date.now() - 60000).toISOString(),
    scheduledEnd: new Date(Date.now() + 3600000).toISOString(),
  };
  await sql`insert into site_settings(key,value) values('stream',${sql.json(stream)})`;
  const [a, b] = await buyer(event, "maya@example.test", 2);
  const [c] = await buyer(event, "other@example.test");
  const [outside] = await buyer(other, a.email);
  await call(a, input(a), "", 409);
  await sql`update site_settings set value=${sql.json({ ...giving.DEFAULT_GIVING, live: true, leaderboard: true, appreciation: true, min: 100 })} where key='giving'`;
  await t.test("identity, origin, amount and consent validation", async () => {
    await get({ ...a, token: c.token }, "", 403);
    await call(a, input(a), "", 403, "https://other.test");
    for (const patch of [
      { name: " " },
      { email: "" },
      { email: "invalid" },
      { email: a.email },
      ...["", "0", "1e3", "NaN", "1.000", "01", "99999999999999", "-1"].map(
        (amount) => ({ amount }),
      ),
      { amount: "10000001" },
      { amount: "1.2" },
    ])
      await call(c, input(c, patch), "", 400);
    await call(c, input(c, { amount: "99" }), "", 409);
    assert.equal((await sql`select id from donations`).length, 0);
  });
  const first = input(a, { email: " MAYA@example.test ", locale: "en" });
  const [{ id }, retry] = await Promise.all([call(a, first), call(b, first)]);
  assert.equal(id, retry.id);
  await t.test("two devices retry one custom gift and one proof", async () => {
    assert.equal(
      (await call(a, { ...first, amount: "900" }, "", 409)).error,
      "CONFLICT",
    );
    assert.deepEqual((await get(a)).leaders, []);
    await get(a, "?receipt=" + id, 404);
    await call(c, upload(id), "", 409);
    await call(a, upload(id, false), "", 400);
    const both = await Promise.all([
      call(a, upload(id), "", 0),
      call(b, upload(id), "", 0),
    ]);
    assert.deepEqual(
      both.map((x) => x.id ?? x.error).sort(),
      [id, "STALE"].sort(),
    );
    assert.equal(files.size, 1);
    const h = await get(b, "?page=0");
    assert.equal(h.items.length, 1);
    assert.equal(h.items[0].status, "REVIEW");
    assert.equal(Number(h.total), 0);
    assert.deepEqual((await get(outside, "?page=0")).items, []);
  });
  await t.test(
    "concurrent verification, QRIS uniqueness, receipt and feed privacy",
    async () => {
      const ref = "QRIS12345";
      assert.deepEqual(
        (await Promise.all([verify(id, ref), verify(id, ref)])).sort(),
        [false, true],
      );
      assert.equal(await get(b, "?receipt=" + id), id);
      await get(c, "?receipt=" + id, 404);
      await get(outside, "?receipt=" + id, 404);
      const second = await call(
        b,
        input(b, { name: "Maya Baru", amount: "20000" }),
      );
      await assert.rejects(verify(second.id, "qris-12345"), { code: "23505" });
      assert.equal((await sql`select * from appreciation_events`).length, 1);
      await verify(second.id, uuid(), new Date(Date.now() + 1000));
      const same = await call(
        c,
        input(c, { name: "Maya Baru", amount: "30000" }),
      );
      await verify(same.id);
      const anon = await call(
        a,
        input(a, { anonymous: true, name: "Private", amount: "90000" }),
      );
      await verify(anon.id);
      live.invalidateGiving();
      const snapshot = await get(a);
      assert.deepEqual(snapshot.leaders, [
        { name: "Maya Baru", amount: 32345, gifts: 2 },
        { name: "Maya Baru", amount: 30000, gifts: 1 },
      ]);
      assert.equal(snapshot.recent.length, 3);
      assert.equal(new Set(snapshot.recent.map((x) => x.id)).size, 3);
      assert.deepEqual((await get(b)).recent, snapshot.recent);
      assert.deepEqual(Object.keys(snapshot.recent[0]).sort(), [
        "amount",
        "at",
        "id",
        "name",
      ]);
      assert.deepEqual((await get(outside)).leaders, []);
      assert.equal(Number((await get(a, "?page=0")).total), 122345);
      await sql`update donations set moderated=true where id=${second.id}`;
      await sql`update donations set excluded_at=now() where id=${id}`;
      live.invalidateGiving();
      assert.equal((await get(a)).recent.length, 1);
      assert.equal(Number((await get(b, "?page=0")).total), 110000);
      await get(b, "?receipt=" + id, 404);
      const [slots] =
        await sql`select slots from stream_slots where id=${a.ent}`;
      assert.equal(slots.slots, 2);
    },
  );

  await t.test(
    "expiry and revoked claims during storage roll back and clean private files",
    async () => {
      const [u] = await buyer(event, "expire@example.test");
      const { id } = await call(u, input(u));
      const count = files.size;
      try {
        afterStore = () =>
          sql`update donations set expires_at=now()-interval '1 second' where id=${id}`;
        await call(u, upload(id), "", 409);
        assert.equal((await get(u, "?page=0")).items[0].status, "EXPIRED");
        const next = await call(u, input(u));
        afterStore = () =>
          sql`update claim_sessions set revoked_at=now() where id=${u.claim}`;
        await call(u, upload(next.id), "", 403);
        await get(u, "", 403);
        assert.equal(files.size, count);
      } finally {
        afterStore = undefined;
      }
    },
  );
  await t.test(
    "parallel creates enforce three outstanding per buyer across devices",
    async () => {
      const devices = await buyer(event, "limit@example.test", 2);
      const results = await Promise.all(
        Array.from({ length: 7 }, (_, i) =>
          call(devices[i % 2], input(devices[0]), "", 0),
        ),
      );
      assert.equal(results.filter((r) => r.id).length, 3);
      assert.equal(results.filter((r) => r.error === "LIMIT").length, 4);
      await sql`update stream_viewer_sessions set last_heartbeat=now()-interval '100 seconds' where entitlement_id=${devices[0].ent}`;
      await get(devices[0], "", 403);
    },
  );
  await t.test(
    "Top 10 ranks distinct buyers by sum, time reached and stable digest",
    async () => {
      const tied = new Date("2026-01-02T00:00:00Z");
      const expected = [];
      for (let i = 0; i < 12; i++) {
        const email = "rank" + i + "@example.test";
        const [u] = await buyer(other, email);
        const name = "Rank " + i;
        const at = i === 11 ? new Date("2026-01-01T00:00:00Z") : tied;
        expected.push({ name, at, digest: guest.tokenDigest(email) });
        const { id } = await call(u, input(u, { name, amount: "50000" }));
        await verify(id, uuid(), at);
      }
      expected.sort((a, b) => a.at - b.at || a.digest.localeCompare(b.digest));
      live.invalidateGiving();
      const board = await get(outside);
      assert.deepEqual(
        board.leaders.map((r) => r.name),
        expected.slice(0, 10).map((r) => r.name),
      );
      assert.equal(board.recent.length, 12);
      assert.ok(
        board.recent.every(
          (row, i, list) => !i || Number(row.id) < Number(list[i - 1].id),
        ),
      );
    },
  );
  await t.test(
    "private pagination, disabled feed, and shared rate bucket",
    async () => {
      const devices = await buyer(other, "pages@example.test", 2);
      for (let i = 0; i < 21; i++) {
        const u = devices[i % 2];
        const { id } = await call(
          u,
          input(u, { publish: false, amount: "101" }),
        );
        await verify(id);
      }
      const first = await get(devices[0], "?page=0"),
        last = await get(devices[1], "?page=1");
      assert.equal(first.more, true);
      assert.equal(last.more, false);
      assert.equal(
        new Set([...first.items, ...last.items].map((r) => r.id)).size,
        21,
      );
      assert.equal(Number(last.total), 2121);
      live.invalidateGiving();
      assert.equal((await get(devices[1])).recent.length, 12);
      for (let i = 0; i < 4; i++) await call(devices[0], {}, "", 400);
      await call(devices[1], input(devices[1]), "", 429);
      await sql`update site_settings set value=value||'{"appreciation":false,"leaderboard":false}'::jsonb where key='giving'`;
      const hidden = await get(devices[0]);
      assert.deepEqual(hidden.leaders, []);
      assert.deepEqual(hidden.recent, []);
      await sql`update site_settings set value=value||'{"appreciation":true,"leaderboard":true}'::jsonb where key='giving'`;
    },
  );
  await t.test(
    "rejected proofs stay private and the database caps submissions",
    async (t) => {
      const [u] = await buyer(event, "rejected@example.test");
      const { id } = await call(u, input(u, { name: "Rejected" }));
      for (let n = 0; n < 3; n++) {
        await call(u, upload(id));
        await sql.begin(async (tx) => {
          await tx`update payment_submissions set status='REJECTED',rejection_reason='Unclear',reviewed_at=now() where source_id=${id} and status='SUBMITTED'`;
          await tx`update donations set status='REJECTED' where id=${id}`;
        });
        const h = await get(u, "?page=0");
        assert.equal(h.items[0].status, "REJECTED");
        assert.equal(h.items[0].reason, "Unclear");
        assert.equal(h.items[0].rejections, n + 1);
        assert.ok(Date.parse(h.serverNow) < Date.parse(h.items[0].expires_at));
      }
      live.invalidateGiving();
      assert.ok(!(await get(u)).leaders.some((r) => r.name === "Rejected"));
      const count = files.size;
      const response = await context.run(u, () =>
        route.POST(
          new Request("https://example.test/api/livestream/giving", {
            method: "POST",
            headers: {
              origin: "https://example.test",
              "x-viewer-session": u.token,
            },
            body: upload(id),
          }),
        ),
      );
      assert.equal(files.size, count);
      assert.equal(
        (await sql`select id from payment_submissions where source_id=${id}`)
          .length,
        3,
      );
      const error = await response.json();
      await t.test(
        "fourth proof needs manual review, not a transient server retry",
        () => {
          assert.ok(
            response.status >= 400 && response.status < 500,
            `Expected a client error after three rejections, got HTTP ${response.status} ${JSON.stringify(error)}`,
          );
        },
      );
    },
  );
  await t.test(
    "35/100/101/250 approvals, moderation, stable cursor, old details and empty total",
    async () => {
      const [u] = await buyer(event, "burst@example.test");
      let prev = (await get(u)).cursor;
      let old;
      for (const n of [35, 100, 101, 250]) {
        const rows =
          await sql`insert into donations(campaign_id,event_id,donor_digest,source,donor_name,donor_email,amount,publish,anonymous,price_mode,program_slug,contribution_tier)
 select c.id,c.event_id,${guest.tokenDigest(u.email)},'LIVE','Burst',${u.email},101,true,false,'CUSTOM_AMOUNT','live','Donasi Livestream' from donation_campaigns c cross join generate_series(1,${n}::int) where c.event_id=${event} returning id`;
        old ??= rows[0].id;
        await sql`update donations set status='VERIFIED',verified_at=now(),bank_reference=id::text where id=ANY(${rows.map((x) => x.id)}::uuid[])`;
        if (n === 250) {
          await sql`update donations set moderated=true where id=${rows[0].id}`;
          await sql`update donations set excluded_at=now() where id=${rows[1].id}`;
        }
        live.invalidateGiving();
        const snap = await get(u, "?after=" + prev);
        assert.equal(snap.newCount, n === 250 ? 248 : n);
        assert.equal((await get(u, "?after=" + snap.cursor)).newCount, 0);
        assert.doesNotMatch(JSON.stringify(snap), /@example|donor_digest|donor_email/i);
        assert.equal(
          new Set(
            snap.recent
              .filter((x) => BigInt(x.id) > BigInt(prev))
              .map((x) => x.id),
          ).size,
          Math.min(n, 100),
        );
        assert.equal((await get(u)).cursor, snap.cursor);
        prev = snap.cursor;
      }
      assert.equal((await get(u, "?detail=" + old)).items[0].id, old);
      await get(c, "?detail=" + old, 404);
      const empty = await get(u, "?page=80");
      assert.equal(empty.items.length, 0);
      assert.equal(Number(empty.total), 485 * 101);
    },
  );
  await t.test(
    "no slot required, signed recovery, closed creation and proof",
    async () => {
      const [u] = await buyer(event, "recover@example.test");
      const gift = await call(u, input(u));
      for (const patch of [
        { state: "WAITING" },
        { state: "ENDED" },
        { viewerAccess: false },
        { scheduledStart: new Date(Date.now() + 30000).toISOString() },
        { scheduledEnd: new Date(Date.now() - 1000).toISOString() },
      ]) {
        await sql`update site_settings set value=${sql.json({ ...stream, ...patch })} where key='stream'`;
        assert.equal((await call(u, input(u), "", 409)).error, "CLOSED");
      }
      await sql`update stream_viewer_sessions set active=false,ended_at=now() where entitlement_id=${u.ent}`;
      await get(u, "?page=0");
      const stranger = { cookie: "", token: "" };
      for (const email of ["absent@example.test", u.email])
        assert.deepEqual(await call(stranger, { email }, "?reissue"), {
          ok: true,
        });
      for (const task of tasks) await task();
      assert.equal(mail.length, 1);
      const link = mail[0].text.split("#")[1],
        auth = { ...stranger, link };
      await get({ ...auth, link: link + "x" }, "?page=0", 403);
      await get(auth, "", 403);
      await call(auth, input(u), "", 403);
      assert.equal(
        (await get(auth, "?detail=" + gift.id)).items[0].status,
        "PENDING",
      );
      await call(auth, upload(gift.id));
      const now = Date.now;
      try {
        Date.now = () => now() + 8 * 86400000;
        await get(auth, "?page=0", 403);
      } finally {
        Date.now = now;
      }
      await sql`update site_settings set value=${sql.json(stream)} where key='stream'`;
    },
  );
  if (process.env.SOF_GIVING_LOAD === "1") {
    const viewers = [];
    for (let i = 0; i < 1000; i++)
      viewers.push(...(await buyer(event, "viewer" + i + "@example.test")));
    for (const count of [100, 250, 500, 1000]) {
      await sql`update stream_viewer_sessions set last_heartbeat=now() where active`;
      live.invalidateGiving();
      const timings = [];
      const results = await Promise.allSettled(
        viewers.slice(0, count).map(async (u) => {
          const start = performance.now();
          await get(u);
          timings.push(performance.now() - start);
        }),
      );
      timings.sort((x, y) => x - y);
      const errors = results.filter((v) => v.status === "rejected").length;
      console.log({
        count,
        errors,
        p50: Math.round(timings[Math.ceil(0.5 * timings.length) - 1]),
        p99: Math.round(timings[Math.ceil(0.99 * timings.length) - 1]),
        p95: Math.round(timings[Math.ceil(0.95 * timings.length) - 1]),
        pool: 8,
      });
      assert.equal(errors, 0);
    }
  }
});

test("route bounds actual bytes with absent, malformed and lying lengths", async () => {
  for (const [length, size, status] of [
    ["-1", 1, 400],
    ["NaN", 1, 400],
    ["1e2", 1, 400],
    ["0", 1, 400],
    ["12", 1, 400],
    ["4100001", 1, 413],
    ["1", 4100001, 413],
    [null, 4100001, 413],
  ]) {
    const headers = {
      origin: "https://example.test",
      "content-type": "multipart/form-data; boundary=x",
    };
    if (length !== null) headers["content-length"] = length;
    const res = await route.POST(
      new Request("https://example.test/api/livestream/giving", {
        method: "POST",
        headers,
        body: new Uint8Array(size),
      }),
    );
    assert.equal(res.status, status);
  }
});
