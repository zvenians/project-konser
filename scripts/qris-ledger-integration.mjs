import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import postgres from "postgres";

const database = new URL(process.env.DATABASE_URL);
assert.equal(database.hostname, "127.0.0.1");
assert.match(database.pathname, /^\/sof_(qris|operations)_test$/);
const sql = postgres(database.href);
const orderId = randomUUID();
const donationId = randomUUID();
const ref = randomUUID().replaceAll("-", "");
const fixture = randomUUID() + "@example.test";
const [staff] = await sql`INSERT INTO users(name,email,password_hash,role)
  VALUES ('QRIS ledger integration',${fixture},'unused','FINANCE') RETURNING id`;

async function record(source, id, reference) {
  return sql.begin(async (tx) => {
    await tx`INSERT INTO bank_receipts(bank_reference, amount, source_type, source_id, recorded_by, merchant_paid_at)
      VALUES (${reference},150000,${source},${id},${staff.id},'2026-01-01T12:00:00+07:00')`;
  });
}

try {
  const duplicate = ref.slice(0, 5).toUpperCase() + " - " + ref.slice(5);
  const collision = await Promise.allSettled([
    record("ORDER", orderId, ref),
    record("DONATION", donationId, duplicate),
  ]);
  assert.equal(
    collision.filter((result) => result.status === "fulfilled").length,
    1,
  );
  const failed = collision.find((result) => result.status === "rejected");
  assert.equal(failed.reason.code, "23505");
  assert.equal(failed.reason.constraint_name, "qris_reference_claims_pkey");
  const [receipt] =
    await sql`SELECT bank_reference,merchant_paid_at FROM bank_receipts WHERE source_id IN (${orderId},${donationId})`;
  assert.ok([ref, duplicate].includes(receipt.bank_reference));
  assert.equal(
    receipt.merchant_paid_at.toISOString(),
    "2026-01-01T05:00:00.000Z",
  );
  assert.equal(
    (
      await sql`SELECT count(*)::int n FROM qris_reference_claims WHERE reference_key=${ref.toUpperCase()}`
    )[0].n,
    1,
  );
  const corrected = "RRN" + ref;
  await sql`UPDATE bank_receipts SET bank_reference=${corrected} WHERE bank_reference=${receipt.bank_reference}`;
  for (const value of [ref, "RRN - " + ref]) {
    await assert.rejects(
      record("ORDER", randomUUID(), value),
      (e) => e.constraint_name === "qris_reference_claims_pkey",
    );
  }
  console.log(
    "Canonical ledger atomically blocked one of two concurrent cross-source claims and retained merchant WIB timestamp.",
  );
} finally {
  await sql`DELETE FROM bank_receipts WHERE source_id IN (${orderId},${donationId})`;
  await sql`DELETE FROM qris_reference_claims WHERE reference_key IN (${ref.toUpperCase()},${"RRN" + ref.toUpperCase()})`;
  await sql`DELETE FROM users WHERE id=${staff.id}`;
  await sql.end();
}
