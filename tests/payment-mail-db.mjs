import { isolatedModule } from "./helpers/isolated-module.mjs";
import * as crypto from "node:crypto";
import * as scheduleModule from "../lib/schedule.ts";
const mail = isolatedModule("../lib/payment-mail.ts", {
  "@/lib/schedule": scheduleModule,
});
// Focused, offline PostgreSQL check. Provide @electric-sql/pglite via NODE_PATH.
import { createRequire } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
const { PGlite } = createRequire(import.meta.url)("@electric-sql/pglite");
const db = new PGlite();
const dir = new URL("../db/migrations/", import.meta.url);
for (const file of readdirSync(dir)
  .filter((name) => /^0(0[1-9]|[1-4]\d|5[013])-.*sql$/.test(name))
  .sort()) {
  try {
    await db.exec(readFileSync(new URL(file, dir), "utf8"));
  } catch (e) {
    console.error(file, e.message);
    process.exit(1);
  }
}
const run = async (sql) => (await db.query(sql)).rows;
const scalar = async (sql) => Object.values((await run(sql))[0])[0];
const order = await scalar(
  `INSERT INTO orders(idempotency_key,total,expires_at,buyer_email,buyer_name,guest_token_hash) VALUES(gen_random_uuid(),20000,now()+interval '5 hours 57 minutes','test@example.test','Test','fixture') RETURNING id`,
);
assert.equal(
  await scalar(
    "SELECT count(*) FROM delivery_jobs j WHERE payment_mail_eligible(j)",
  ),
  1,
);
assert.equal(await scalar("SELECT schedule_payment_mail(true)"), 0);
await run(
  `UPDATE site_settings SET value=value||'{"reminders":true}' WHERE key='giving'`,
);
assert.equal(await scalar("SELECT schedule_payment_mail(false)"), 0);
assert.equal(await scalar("SELECT schedule_payment_mail(true)"), 1);
assert.equal(await scalar("SELECT schedule_payment_mail(true)"), 0);
await run(
  `UPDATE orders SET expires_at=now()+interval '59 minutes' WHERE id='${order}'`,
);
assert.equal(await scalar("SELECT schedule_payment_mail(true)"), 1);
const eligible = () =>
  run(
    "SELECT payload->>'topic' AS topic FROM delivery_jobs j WHERE payment_mail_eligible(j)",
  );
assert.deepEqual(await eligible(), [{ topic: "REMINDER" }]);
const submit = (type, id) =>
  run(
    `INSERT INTO payment_submissions(source_type,source_id,receipt_file_key,receipt_name,receipt_mime,receipt_size) VALUES('${type}','${id}','fixture','fixture','image/png',1)`,
  );
await submit("ORDER", order);
await run(`UPDATE orders SET status='PAYMENT_REVIEW' WHERE id='${order}'`);
assert.deepEqual(await eligible(), [{ topic: "ORDER_PROOF" }]);
await run("SELECT schedule_payment_mail(true)");
assert.equal(
  await scalar("SELECT count(*) FROM delivery_jobs WHERE status='CANCELLED'"),
  3,
);
await run(
  `UPDATE payment_submissions SET status='REJECTED',rejection_reason='fixture'`,
);
await run(
  `UPDATE orders SET status='PAYMENT_REJECTED',expires_at=now()+interval '24 hours' WHERE id='${order}'`,
);
assert.deepEqual(await eligible(), [{ topic: "ORDER_REJECTED" }]);
await submit("ORDER", order);
assert.deepEqual(await eligible(), []);
await run(`UPDATE orders SET status='PAYMENT_REVIEW' WHERE id='${order}'`);
await run(
  "UPDATE payment_submissions SET status='REJECTED',rejection_reason='fixture' WHERE status='SUBMITTED'",
);
await run(`UPDATE orders SET status='PAYMENT_REJECTED' WHERE id='${order}'`);
assert.deepEqual(await eligible(), [{ topic: "ORDER_REJECTED" }]);
assert.equal(
  await scalar(
    "SELECT count(*) FROM delivery_jobs WHERE kind LIKE 'MAIL:ORDER_REJECTED:%'",
  ),
  2,
);
await run(
  `UPDATE orders SET status='EXPIRED',expires_at=now()-interval '1 minute' WHERE id='${order}'`,
);
assert.deepEqual(await eligible(), [{ topic: "ORDER_EXPIRED" }]);
const caseId =
  await scalar(`INSERT INTO payment_exceptions(source_type,source_id,kind,expected_amount,received_amount,reason)
 VALUES('ORDER','${order}','LATE',20000,20000,'test') RETURNING id`);
await run(`INSERT INTO payment_help_requests(order_id,case_id,reservation_version,merchant_paid_at,reference,proof,mime)
 SELECT id,'${caseId}',reservation_version,now(),'fixture','proof','image/png' FROM orders WHERE id='${order}'`);
assert.deepEqual(await eligible(), [{ topic: "HELP" }]);
await run(
  `UPDATE orders SET status='PENDING',expires_at=now()+interval '24 hours' WHERE id='${order}'`,
);
assert.deepEqual(await eligible(), []);
await run(
  `UPDATE payment_exceptions SET reopened_at=now(),recovery_deadline=(SELECT expires_at FROM orders WHERE id='${order}') WHERE id='${caseId}'`,
);
assert.deepEqual(await eligible(), [{ topic: "RESTORED" }]);
await run(`UPDATE orders SET status='CANCELLED' WHERE id='${order}'`);
const event = await scalar(
  `INSERT INTO events(title,starts_at,ends_at,timezone,venue,instagram) VALUES('Test',now(),now()+interval '1 hour','Asia/Jakarta','Fixture','fixture') RETURNING id`,
);
const campaign = await scalar(
  `INSERT INTO donation_campaigns(event_id,title) VALUES('${event}','Fixture') RETURNING id`,
);
const donation =
  await scalar(`INSERT INTO donations(campaign_id,donor_name,donor_email,amount,source,price_mode,program_slug,contribution_tier,event_id,donor_digest,guest_token_hash)
 VALUES('${campaign}','Name','live@example.test',12345,'LIVE','CUSTOM_AMOUNT','live','Donasi Livestream','${event}',stream_email_digest('live@example.test'),'hash') RETURNING id`);
assert.deepEqual(await eligible(), [{ topic: "DONATION_CREATED" }]);
await submit("DONATION", donation);
assert.deepEqual(await eligible(), [{ topic: "DONATION_PROOF" }]);
await run(
  `UPDATE payment_submissions SET status='REJECTED',rejection_reason='private' WHERE source_id='${donation}'`,
);
await run(`UPDATE donations SET status='REJECTED' WHERE id='${donation}'`);
assert.deepEqual(await eligible(), [{ topic: "DONATION_REJECTED" }]);
await submit("DONATION", donation);
await run(`UPDATE donations SET status='PENDING' WHERE id='${donation}'`);
assert.deepEqual(await eligible(), [{ topic: "DONATION_PROOF" }]);
await run(
  `UPDATE donations SET status='VERIFIED',verified_at=now() WHERE id='${donation}'`,
);
await run(
  `INSERT INTO delivery_jobs(donation_id,kind,channel,recipient) VALUES('${donation}','DONATION_FULFILLMENT','WHATSAPP','fixture'),('${donation}','DONATION_FULFILLMENT','EMAIL','live@example.test') ON CONFLICT DO NOTHING`,
);
assert.deepEqual(await eligible(), []);
assert.deepEqual(
  await run(
    "SELECT channel FROM delivery_jobs WHERE kind='DONATION_FULFILLMENT'",
  ),
  [{ channel: "EMAIL" }],
);
// Run the actual worker against the in-memory DB with a fake transport.
const adapter =
  (conn) =>
  async (strings, ...params) => {
    const query = strings.reduce((s, v, i) => s + "$" + i + v);
    try {
      return (await conn.query(query, params)).rows;
    } catch (e) {
      console.error(query, e.message);
      throw e;
    }
  };
const sql = adapter(db);
sql.begin = (fn) => db.transaction((tx) => fn(adapter(tx)));
const imports = {
  "server-only": {},
  "@/lib/db": { db: () => sql },
  "node:crypto": crypto,
  "@/lib/payment-mail": mail,
};
const links = isolatedModule("../lib/payment-mail-links.ts", imports);
imports["@/lib/payment-mail-links"] = links;
imports["@/lib/payment-mail-data"] = isolatedModule(
  "../lib/payment-mail-data.ts",
  imports,
);
const messages = [];
let excludeDuringRender = false;
let timeout = false;
const worker = isolatedModule(
  "../lib/delivery-worker.ts",
  {
    ...imports,
    "@/lib/event-content": { eventOrganizer: "Fixture" },
    "@/lib/private-storage": {},
    "@/lib/download-tokens": {},
    "@/lib/donation-receipts": {
      createDonationReceiptToken: async () => "fixture",
      renderDonationReceipt: async () => {
        if (excludeDuringRender)
          await run(
            `UPDATE donations SET excluded_at=now() WHERE id='${donation}'`,
          );
        return Buffer.from("pdf");
      },
    },
    "@/lib/providers": {
      realTransactionsEnabled: () => true,
      ProviderSendError: class extends Error {},
      productionProviders: {
        email: {
          send: async (msg) => {
            messages.push(msg);
            if (timeout) throw Error("timeout");
            return { reference: crypto.randomUUID() };
          },
        },
      },
    },
    "@/lib/brevo-quota": {},
    "@/lib/delivery-events": { replayDeliveryEvents: async () => {} },
    "@/lib/stream-access-codes": {},
    "@/lib/stream-access-code-crypto": {},
  },
  { process: { env: { NEXT_PUBLIC_APP_URL: "https://example.test" } } },
);
const guest = await scalar(
  `INSERT INTO orders(idempotency_key,total,expires_at,buyer_email,buyer_name,locale,guest_token_hash) VALUES(gen_random_uuid(),20000,now()+interval '24 hours','buyer@example.test','Buyer','en','hash-value') RETURNING id`,
);
assert.equal((await worker.processDeliveryJobs(5)).processed, 2);
assert.equal(messages[0].recipient, "buyer@example.test");
assert.match(messages[0].text, /Your Symphony of Faith/);
assert.equal(messages[1].subject, "Terima kasih atas donasimu!");
const token = new URL(
  messages[0].text.match(/https:\/\/example.test\S+/)[0],
).searchParams.get("token");
assert.equal(await links.paymentMailGuestHash(token, "ORDER"), "hash-value");
assert.equal(await links.paymentMailGuestHash(token, "DONATION"), null);
assert.equal(await links.paymentMailGuestHash(token + "x", "ORDER"), null);
await run(
  "UPDATE delivery_jobs SET status='PENDING' WHERE kind='DONATION_FULFILLMENT'",
);
excludeDuringRender = true;
assert.equal((await worker.processDeliveryJobs(1)).processed, 0);
assert.equal(
  await scalar(
    "SELECT status FROM delivery_jobs WHERE kind='DONATION_FULFILLMENT'",
  ),
  "CANCELLED",
);
assert.equal(messages.length, 2);
await submit("ORDER", guest);
await run(`UPDATE orders SET status='PAYMENT_REVIEW' WHERE id='${guest}'`);
await run(
  `UPDATE payment_submissions SET status='REJECTED',rejection_reason='buram private memo' WHERE source_id='${guest}'`,
);
await run(
  `UPDATE orders SET status='PAYMENT_REJECTED',expires_at=now()+interval '25 hours' WHERE id='${guest}'`,
);
await run(`UPDATE delivery_jobs SET status='PROCESSING',updated_at=now()-interval '6 minutes',attempts=1
  WHERE order_id='${guest}' AND kind LIKE 'MAIL:ORDER_REJECTED:%'`);
assert.equal((await worker.processDeliveryJobs(5)).processed, 1);
assert.match(messages.at(-1).text, /image is unclear/);
assert.match(
  messages.at(-1).text,
  /Upload corrected proof: https:\/\/example.test\/api\/payment-mail/,
);
assert.doesNotMatch(
  messages.at(-1).text + messages.at(-1).html,
  /private memo/,
);
assert.equal((await worker.processDeliveryJobs(5)).processed, 0);
const { expireReservations } = isolatedModule("../lib/orders.ts", {
  ...imports,
  "@/lib/demo-config": { demoModeEnabled: () => false },
});
await run(
  `UPDATE orders SET expires_at=now()-interval '25 hours' WHERE id='${guest}'`,
);
const review = await scalar(
  "INSERT INTO orders(idempotency_key,total,expires_at) VALUES(gen_random_uuid(),20000,now()+interval '1 minute') RETURNING id",
);
await submit("ORDER", review);
await run(
  `UPDATE orders SET status='PAYMENT_REVIEW',expires_at=now()-interval '25 hours' WHERE id='${review}'`,
);
assert.deepEqual(
  await Promise.all([
    expireReservations(guest),
    expireReservations(null, "delivery"),
  ]),
  [1, 0],
);
assert.equal(
  await scalar(`SELECT status FROM orders WHERE id='${review}'`),
  "PAYMENT_REVIEW",
);
timeout = true;
await worker.processDeliveryJobs(5);
assert.equal(
  await scalar(
    `SELECT status FROM delivery_jobs WHERE order_id='${guest}' AND kind LIKE 'MAIL:ORDER_EXPIRED:%'`,
  ),
  "UNKNOWN",
);
assert.equal((await worker.processDeliveryJobs(5)).claimed, 0);
assert.equal(messages.length, 4);
await run(
  `UPDATE orders SET guest_access_revoked_at=now() WHERE id='${guest}'`,
);
assert.equal(await links.paymentMailGuestHash(token, "ORDER"), null);
assert.equal((await worker.processDeliveryJobs(5)).processed, 0);
await run(
  "INSERT INTO site_settings(key,value) VALUES('uat_environment','{}')",
);
await run(
  `INSERT INTO orders(idempotency_key,total,expires_at,buyer_email) SELECT gen_random_uuid(),20000,now()+interval '24 hours',e FROM unnest(array['bad','a..b@test.test','user@example.test',null]) e`,
);
assert.equal(
  await scalar("SELECT count(*) FROM delivery_jobs WHERE status='SIMULATED'"),
  1,
);
assert.equal(
  await scalar(
    "SELECT count(*) FROM delivery_jobs WHERE kind='MAIL:CHECKOUT:1'",
  ),
  3,
);
console.log("Payment mail SQL OK");
await db.close();
