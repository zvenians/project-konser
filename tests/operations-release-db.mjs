import { randomUUID, createHash, randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import postgres from "postgres";
import { z } from "zod";
import { isolatedModule } from "./helpers/isolated-module.mjs";
import * as review from "../lib/qris-review.ts";
import * as shared from "../lib/shared-inventory.ts";
import * as crypto from "../lib/stream-access-code-crypto.ts";
import * as settings from "../lib/settings.ts";
import * as streaming from "../lib/streaming.ts";
import * as bcrypt from "bcryptjs";

const sql = postgres(
  "postgres://postgres@127.0.0.1:58431/sof_operations_test",
  { max: 3 },
);
const email = randomUUID() + "@example.test";
const secret = randomUUID();
const { issueStreamAccessCode } = isolatedModule(
  "../lib/stream-access-codes.ts",
  {
    "server-only": {},
    bcryptjs: bcrypt,
    "@/lib/streaming": streaming,
    "@/lib/settings": settings,
    "@/lib/stream-access-code-crypto": crypto,
  },
  { process: { env: { STREAM_ACCESS_CODE_SECRET: secret } } },
);
try {
  await sql
    .begin(async (tx) => {
      const [actor] =
        await tx`INSERT INTO users(name,email,password_hash,role) values('Local test',${email},'unused','ADMIN') RETURNING id,is_demo`;
      const { correctReceipt, reopenLatePayment } = isolatedModule(
        "../lib/payment-exception-actions.ts",
        {
          zod: { z },
          "@/lib/orders": isolatedModule("../lib/orders.ts",{
            "server-only":{}, "@/lib/db":{db:()=>({begin:cb=>tx.savepoint(cb)})},
            "@/lib/demo-config":{demoModeEnabled:()=>false},
          }),
          "next/navigation": {
            redirect: (url) => {
              throw Error(url);
            },
          },
          "@/lib/auth": { requireAdmin: async () => actor },
          "@/lib/db": { db: () => ({ begin: (cb) => tx.savepoint(cb) }) },
          "@/lib/qris-review": review,
          "@/lib/demo-config": { demoModeEnabled: () => false },
          "@/lib/shared-inventory": shared,
        },
      );
      const [venue] =
        await tx`SELECT id FROM ticket_classes WHERE mode='VENUE' LIMIT 1`;
      const [stream] =
        await tx`SELECT id,event_id FROM ticket_classes WHERE mode='LIVESTREAM' LIMIT 1`;
      const receipt = randomUUID(),
        reference = randomUUID();
      const [order] =
        await tx`INSERT INTO orders(idempotency_key,total,status,expires_at,payment_reference,buyer_email) VALUES(${randomUUID()},100000,'CONFIRMED',now(),${receipt},${email}) RETURNING id`;
      await tx`INSERT INTO bank_receipts(source_id,source_type,amount,bank_reference,recorded_by) VALUES(${order.id},'ORDER',100000,${receipt},${actor.id})`;
      await tx`INSERT INTO payment_submissions(source_type,source_id,receipt_file_key,receipt_name,receipt_mime,receipt_size,status,qris_reference) VALUES('ORDER',${order.id},'fixture','test','image/png',10,'VERIFIED',${receipt})`;
      const form = new FormData();
      for (const [k, v] of Object.entries({
        id: order.id,
        previous: receipt,
        reference,
        confirmed: "on",
        reason: "Incorrect statement number",
        evidence: "Test statement for private local test",
      }))
        form.set(k, v);
      await assert.rejects(correctReceipt(form), /result=corrected/);
      await assert.rejects(correctReceipt(form), /result=stale/);
      assert.equal(
        (
          await tx`SELECT count(*)::int n FROM qris_reference_claims WHERE reference_key IN (${review.referenceKey(reference)},${review.referenceKey(receipt)})`
        )[0].n,
        2,
      );
      assert.equal(
        (
          await tx`SELECT count(*)::int n FROM audit_logs WHERE resource_id=${order.id} AND action='CORRECT_QRIS_REFERENCE'`
        )[0].n,
        1,
      );
      form.set("previous", reference);
      form.set("reference", reference.replaceAll("-", ""));
      await assert.rejects(correctReceipt(form), /result=corrected/);
      assert.equal(
        (
          await tx`SELECT count(*)::int n FROM qris_reference_claims WHERE reference_key=${review.referenceKey(reference)}`
        )[0].n,
        1,
      );
      const [expired] =
        await tx`INSERT INTO orders(idempotency_key,total,status,expires_at) VALUES(${randomUUID()},100000,'EXPIRED',now()-interval '1 day') RETURNING id`;
      await tx`INSERT INTO order_items(order_id,class_id,quantity,unit_price) VALUES(${expired.id},${venue.id},1,100000)`;
      const [p] =
        await tx`INSERT INTO payment_exceptions(source_type,source_id,kind,received_amount,expected_amount,reason) VALUES('ORDER',${expired.id},'LATE',100000,100000,'fixture') RETURNING id`;
      form.set("id", p.id);
      await tx`UPDATE orders SET buyer_email=${email},created_at=now()-interval '2 days' WHERE id=${expired.id}`;
      form.set("merchantConfirmed","on");
      form.set("receivedAmount","100000");
      form.set("qrisReference",randomUUID());
      form.set("merchantPaidAt",new Date(Date.now()+7*3600000).toISOString().slice(0,16));
      const key = randomUUID();
      await tx`INSERT INTO ticket_inventory(class_id,file_key,file_hash,barcode,status) VALUES(${venue.id},${key},${key},${key},'AVAILABLE')`;
      await assert.rejects(reopenLatePayment(form), /result=reopened/);
      await assert.rejects(reopenLatePayment(form), /result=stale/);
      assert.equal(
        (await tx`SELECT status FROM payment_exceptions WHERE id=${p.id}`)[0]
          .status,
        "OPEN",
      );
      assert.equal(
        (await tx`SELECT status FROM orders WHERE id=${expired.id}`)[0].status,
        "PENDING",
      );
      const tokenDigest = (x) => createHash("sha256").update(x).digest("hex");
      const { recoverTracking } = isolatedModule("../lib/recovered-link.ts", {
        "@/lib/auth": { requireAdmin: async () => actor },
        "@/lib/db": { db: () => ({ begin: (cb) => tx.savepoint(cb) }) },
        "@/lib/guest": {
          tokenDigest,
          newGuestToken: () => randomBytes(32).toString("base64url"),
        },
        zod: { z },
      });
      const oldHash = tokenDigest(randomUUID());
      await tx`update orders set guest_access_revoked_at=now(), guest_token_hash=${oldHash} where id=${expired.id}`;
      const fresh = new URL(await recoverTracking(p.id,email), "http://localhost");
      assert.equal(fresh.pathname, "/orders/" + expired.id);
      assert.equal(await recoverTracking(p.id,email), null);
      const [reissued] =
        await tx`select guest_token_hash from orders where id=${expired.id}`;
      assert.ok(
        reissued.guest_token_hash !== oldHash &&
          reissued.guest_token_hash ===
            tokenDigest(fresh.searchParams.get("access")),
      );
      const [more] =
        await tx`INSERT INTO orders(idempotency_key,total,status,expires_at,buyer_email) VALUES(${randomUUID()},200000,'CONFIRMED',now(),${email.toUpperCase()}) RETURNING id`;
      for (const id of [order.id, more.id]) {
        await tx`INSERT INTO order_items(order_id,class_id,quantity,unit_price,email_only) VALUES(${id},${stream.id},${id === order.id ? 5 : 2},100000,true)`;
        await tx`INSERT INTO stream_entitlements(event_id,order_id,active) VALUES(${stream.event_id},${id},true)`;
        await issueStreamAccessCode(tx, id);
      }
      const codes =
        await tx`SELECT * FROM stream_access_codes WHERE order_id IN (${order.id},${more.id})`;
      assert.equal(codes.length, 2);
      assert.equal(
        new Set(
          codes.map((r) =>
            crypto.decryptStreamAccessCode(
              r.code_encrypted,
              secret,
              r.order_id,
            ),
          ),
        ).size,
        1,
      );
      assert.equal(
        (
          await tx`SELECT sum(slots)::int n FROM stream_slots WHERE email=${email}`
        )[0].n,
        7,
      );
      throw Error("ROLLBACK_FIXTURES");
    })
    .catch((e) => {
      if (e.message !== "ROLLBACK_FIXTURES") throw e;
    });
  console.log(
    "PASS correction, duplicate correction, audit, original reference protection, late reservation, idempotence, mixed-case email, 5 + 2 tickets with one encrypted code",
  );
} finally {
  await sql.end();
}
