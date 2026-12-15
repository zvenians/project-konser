// This exercise calls the real server action with synthetic browser contexts.
// No external HTTP, no production DB and no messages.
import { AsyncLocalStorage } from "node:async_hooks";
import * as crypto from "node:crypto";
import { z } from "zod";
import * as bcrypt from "bcryptjs";
import assert from "node:assert/strict";
import postgres from "postgres";
import * as cipher from "../lib/stream-access-code-crypto.ts";
import { isolatedModule } from "./helpers/isolated-module.mjs";

const sql = postgres(
  "postgres://postgres@127.0.0.1:58431/sof_operations_test",
  { max: 2, prepare: false },
);
const request = new AsyncLocalStorage();
const db = () => sql;
const secret = crypto.randomUUID();
const digest = (x) => crypto.createHash("sha256").update(x).digest("hex");
const store = { process: { env: { STREAM_ACCESS_CODE_SECRET: secret } } };
const access = isolatedModule(
  "../lib/stream-access-codes.ts",
  {
    "server-only": {},
    bcryptjs: bcrypt,
    "@/lib/streaming": {},
    "@/lib/settings": {},
    "@/lib/stream-access-code-crypto": cipher,
  },
  store,
);
const rate = isolatedModule("../lib/security-rate-limit.ts", {
  "server-only": {},
  "node:crypto": crypto,
  "@/lib/db": { db },
});
const prefix = crypto.randomUUID();
const { verifyClaim } = isolatedModule(
  "../lib/claim-actions.ts",
  {
    bcryptjs: bcrypt,
    "node:crypto": crypto,
    "next/headers": {
      headers: async () =>
        new Headers({ "x-forwarded-for": request.getStore().id }),
      cookies: async () => ({
        get() {},
        set(name, value, options) {
          assert.ok(options.httpOnly);
          request.getStore().issued = digest(value);
        },
      }),
    },
    "next/navigation": {
      redirect: (path) => {
        if (path !== "/livestream") throw Error("Denied");
        throw done;
      },
    },
    "next/server": {},
    zod: { z },
    "@/lib/db": { db },
    "@/lib/demo-config": { demoModeEnabled: () => false },
    "@/lib/guest": {
      claimCookieName: () => "sof_stream_claim",
      tokenDigest: digest,
      newGuestToken: crypto.randomUUID,
    },
    "@/lib/stream-access-codes": access,
    "@/lib/delivery-worker": {},
    "@/lib/providers": {},
    "@/lib/uat-policy": {},
    "@/lib/security-rate-limit": {
      consumeRateLimit: (input) =>
        rate.consumeRateLimit({ ...input, scope: prefix + input.scope }),
    },
  },
  store,
);
const done = new Error("redirect");
const total = Number(process.env.SOF_LOGIN_LOAD || 10);
assert.ok([10, 100, 250, 500, 750, 1000].includes(total));
const sample = cipher.newStreamAccessCode(),
  hash = await bcrypt.hash(sample, 12);
const people = Array.from({ length: total }, () => ({
  id: crypto.randomUUID(),
  email: crypto.randomUUID() + "@example.test",
}));
const ids = people.map((p) => p.id);
try {
  const [tier] =
    await sql`select id,event_id from ticket_classes where mode='LIVESTREAM' AND event_id=(select id from events order by starts_at,id limit 1) limit 1`;
  await sql.begin(async (tx) => {
    await tx`insert into orders ${tx(people.map((p) => ({ id: p.id, buyer_email: p.email, idempotency_key: crypto.randomUUID(), status: "CONFIRMED", total: 100000, expires_at: new Date() })))}`;
    await tx`insert into order_items ${tx(ids.map((id) => ({ order_id: id, class_id: tier.id, quantity: 1, unit_price: 100000, email_only: true })))}`;
    await tx`insert into stream_entitlements ${tx(ids.map((id) => ({ order_id: id, event_id: tier.event_id, active: true })))}`;
    await tx`insert into stream_access_codes ${tx(ids.map((id) => ({ order_id: id, code_hash: hash, code_encrypted: cipher.encryptStreamAccessCode(sample, secret, id), expires_at: new Date(Date.now() + 3600000) })))}`;
  });
  const start = performance.now();
  const times = await Promise.all(
    people.map((p) =>
      request.run(p, async () => {
        const form = new FormData();
        for (const [key, value] of Object.entries({
          destination: p.email,
          code: sample,
          channel: "EMAIL",
          scope: "LIVESTREAM",
        }))
          form.set(key, value);
        await assert.rejects(verifyClaim(form), (e) => e === done);
        assert.ok(p.issued);
        return Math.round(performance.now() - start);
      }),
    ),
  );
  times.sort((a, b) => a - b);
  const [count] =
    await sql`select count(distinct destination_hash)::int as n from claim_sessions where token_hash=any(${people.map((p) => p.issued)}::text[]) and stream_event=${tier.event_id} and stream_demo=false`;
  assert.equal(count.n, total);
  console.log(
    "Server action sign-ins",
    total,
    "pool=2 p50/p95/p99 ms",
    ...[0.5, 0.95, 0.99].map((p) => times[Math.floor(total * p)]),
  );
} finally {
  await sql`delete from claim_sessions where destination_hash=any(${people.map((p) => digest(p.email))}::text[])`;
  await sql`delete from stream_entitlements where order_id=any(${ids}::uuid[])`;
  await sql`delete from order_items where order_id=any(${ids}::uuid[])`;
  await sql`delete from orders where id=any(${ids}::uuid[])`;
  await sql.end();
}
