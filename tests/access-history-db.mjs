import { randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import postgres from "postgres";
import { isolatedModule } from "./helpers/isolated-module.mjs";
import * as crypto from "../lib/stream-access-code-crypto.ts";
import * as streaming from "../lib/streaming.ts";
import * as settings from "../lib/settings.ts";
import * as bcrypt from "bcryptjs";

const sql = postgres(
  "postgres://postgres@127.0.0.1:58431/sof_operations_test",
  { max: 5, onnotice() {} },
);
const email = randomUUID() + "@example.test",
  secret = randomUUID(),
  old = randomUUID();
const digest = createHash("sha256").update(email).digest("hex");
const { issueStreamAccessCode: issue } = isolatedModule(
  "../lib/stream-access-codes.ts",
  {
    "server-only": {},
    bcryptjs: bcrypt,
    "@/lib/streaming": streaming,
    "@/lib/settings": settings,
    "@/lib/stream-access-code-crypto": crypto,
  },
  { process: { env: { STREAM_ACCESS_CODE_SECRET: secret, CRON_SECRET: old } } },
);
const ids = [];
try {
  const [tier] =
    await sql`select id,event_id,price from ticket_classes where mode='LIVESTREAM' limit 1`;
  for (const [idx, n] of [3, 2, 1, 1].entries()) {
    const [row] =
      await sql`insert into orders(idempotency_key,buyer_email,status,total,expires_at) values(${randomUUID()},${idx % 2 ? email : email.toUpperCase()},'CONFIRMED',${Number(tier.price) * n},now()) returning id`;
    ids.push(row.id);
    await sql`insert into order_items(order_id,class_id,quantity,unit_price,email_only) values(${row.id},${tier.id},${n},${tier.price},true)`;
    await sql`insert into stream_entitlements(order_id,event_id,active) values(${row.id},${tier.event_id},true)`;
    if (idx < 2) {
      const code = idx ? "123456" : "654321";
      await sql`insert into stream_access_codes(order_id,code_hash,code_encrypted,expires_at) values(${row.id},${await bcrypt.hash(code, 4)},${crypto.encryptStreamAccessCode(code, old, row.id)},now()+interval '15 days')`;
    }
  }
  const migration = await readFile(
    "db/migrations/047-access-identity-and-rights.sql",
    "utf8",
  );
  await sql.unsafe(migration);
  await sql.unsafe(migration);
  await Promise.all(ids.slice(2).map((id) => sql.begin((tx) => issue(tx, id))));
  await sql.begin((tx) => issue(tx, ids[1]));
  const codes =
    await sql`select * from stream_access_codes where order_id=any(${ids}::uuid[])`;
  assert.equal(codes.length, 4);
  for (const c of codes)
    assert.ok(
      crypto.decryptStreamAccessCode(c.code_encrypted, secret, c.order_id) ===
        "654321" && (await bcrypt.compare("654321", c.code_hash)),
    );
  const [alias] =
    await sql`select code_hash from stream_code_aliases where order_id=${ids[1]}`;
  assert.ok(await bcrypt.compare("123456", alias.code_hash));
  const [row] =
    await sql`select count(distinct code_order)::int n,sum(slots)::int total from stream_slots join stream_identities using(event_id,is_demo,digest) where digest=${digest}`;
  assert.equal(row.n, 1);
  assert.equal(row.total, 7);
  const [claim] =
    await sql`insert into claim_sessions(token_hash,destination_hash,scope,expires_at,stream_event,stream_demo)
 values(${digest},${digest},'LIVESTREAM',now()+interval '1 hour',${tier.event_id},false) returning id`;
  try {
    await sql`insert into stream_viewer_sessions(entitlement_id,event_id,claim_session_id,token_hash) select id,event_id,${claim.id},${digest} from stream_slots where order_id=${ids[0]}`;
    await sql`update orders set status='REFUNDED' where id=${ids[0]}`;
    const [moved] =
      await sql`select b.order_id from stream_viewer_sessions s join stream_slots b on b.id=s.entitlement_id where s.claim_session_id=${claim.id} and s.active`;
    assert.ok(ids.slice(1).includes(moved.order_id));
  } finally {
    await sql`delete from claim_sessions where id=${claim.id}`;
  }
  console.log(
    "PASS migration twice, legacy CRON key, alias, mixed case, two concurrent issues, 7 slots",
  );
} finally {
  await sql`delete from stream_entitlements where order_id=any(${ids}::uuid[])`;
  await sql`delete from order_items where order_id=any(${ids}::uuid[])`;
  await sql`delete from orders where id=any(${ids}::uuid[])`;
  await sql.end();
}
