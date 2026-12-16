import { brevoQuotaConfiguration } from "../lib/brevo-quota-policy.ts";
import { ticketAvailability } from "../lib/ticket-availability.ts";
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { z } from "zod";
import * as policy from "../lib/readiness-policy.ts";
import * as catalog from "../lib/event.ts";
import { reservePdfPool } from "../lib/shared-inventory.ts";
import * as transactions from "../lib/transactions.ts";
import { isolatedModule } from "./helpers/isolated-module.mjs";
import { isolatedLocalDatabase } from "./helpers/local-db.mjs";

await isolatedLocalDatabase("inventory_proof", async (tx) => {
  await tx.unsafe(`
    CREATE TABLE production_readiness(key text,verified boolean,expires_at timestamptz,evidence text);
    CREATE TABLE ticket_classes(id uuid PRIMARY KEY,name text,capacity int,mode text);
    CREATE TABLE ticket_inventory(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),class_id uuid,status text,is_demo boolean DEFAULT false,file_hash text,barcode text,file_key text);
    CREATE TABLE order_items(id uuid PRIMARY KEY,order_id uuid,reserved_units int,reserved_pool uuid);
    CREATE TABLE ticket_allocations(ticket_id uuid,item_id uuid);`);
  for (const key of Object.keys(policy.readinessChecks))
    await tx`INSERT INTO production_readiness VALUES(${key},true,now()+interval '30 days','Isolated proof')`;
  const tiers = [];
  for (const tier of catalog.venueClasses) {
    const id = crypto.randomUUID();
    tiers.push({ ...tier, id });
    await tx`INSERT INTO ticket_classes VALUES(${id},${tier.name},${tier.capacity},'VENUE')`;
    await tx`INSERT INTO ticket_inventory(class_id,status,file_hash,barcode,file_key)
      SELECT ${id},CASE WHEN n=1 THEN 'AVAILABLE' WHEN n=2 THEN 'RESERVED' WHEN n=3 THEN 'SOLD' ELSE 'VOIDED' END,
        repeat('a',64),gen_random_uuid()::text,'r2:isolated.pdf' FROM generate_series(1,${tier.capacity}) n`;
    await tx`INSERT INTO ticket_inventory(class_id,status,file_hash,barcode,file_key)
      VALUES(${id},'NEEDS_REVIEW',repeat('a',64),'review','r2:review.pdf')`;
    await tx`INSERT INTO ticket_inventory(class_id,status,is_demo,file_hash,barcode,file_key)
      VALUES(${id},'AVAILABLE',true,repeat('a',64),'demo','r2:demo.pdf')`;
  }
  const readiness = isolatedModule(
    "../lib/production-readiness.ts",
    {
      "server-only": {},
      "@/lib/streaming": {}, "@/lib/settings": {},
      "@/lib/brevo-quota-policy": {brevoQuotaConfiguration},
      "@/lib/db": { db: () => tx },
      "@/lib/providers": { realTransactionsEnabled: () => true },
      "@/lib/readiness-policy": policy,
      "@/lib/event": catalog,
      "@/lib/private-storage": { storageConfigured: () => true },
      "@/lib/uat-policy": { isUatMode: () => false },
    },
    {
      process: {
        env: {
          PAYMENT_PROVIDER: "static_qris",
          BREVO_API_KEY: "fixture",
          BREVO_SENDER_EMAIL: "fixture@example.test",
          DIKONTAK_API_TOKEN: "fixture",
          DIKONTAK_WEBHOOK_SECRET: "fixture",
        },
      },
    },
  );
  assert.deepEqual(
    (await readiness.productionReadiness("VENUE")).missing,
    [],
    "VOIDED original PDFs still reconcile the official production inventory count",
  );
  const [voided] =
    await tx`SELECT id FROM ticket_inventory WHERE status='VOIDED' LIMIT 1`;
  await tx`UPDATE ticket_inventory SET file_hash='invalid' WHERE id=${voided.id}`;
  assert.ok(
    (await readiness.productionReadiness("VENUE")).missing.includes(
      "inventory_reconciliation",
    ),
  );
  await tx`UPDATE ticket_inventory SET file_hash=repeat('a',64) WHERE id=${voided.id}`;

  const tier = tiers[0],
    orderId = crypto.randomUUID(),
    itemId = crypto.randomUUID();
  const stockSql = (strings, ...values) => {
    if (!strings.raw) return tx(strings, ...values);
    const query = strings.join("?");
    if (query.includes("pg_advisory_xact_lock")) return tx(strings, ...values);
    if (query.includes("SELECT id,guest_token_hash")) return [];
    if (query.includes("SELECT DISTINCT mode")) return [{ mode: "VENUE" }];
    if (query.includes("count(*)::int AS total FROM orders"))
      return [{ total: 0 }];
    if (query.includes("SELECT id FROM ticket_classes")) return [];
    if (query.includes("SELECT c.*"))
      return [
        {
          ...tier,
          pdf_class_id: tier.id,
          pdf_units_per_unit: 1,
          venue_admission: true,
          mode: "VENUE",
          sale_enabled: true,
          max_per_order: 10,
          event_id: crypto.randomUUID(),
        },
      ];
    if (
      query.includes("FROM ticket_inventory") ||
      query.includes("UPDATE ticket_inventory")
    )
      return tx(strings, ...values);
    if (query.includes("INSERT INTO orders")) return [{ id: orderId }];
    if (query.includes("INSERT INTO order_items")) return [{ id: itemId }];
    if (query.includes("INSERT INTO ticket_allocations")) return [];
    throw new Error("Unexpected checkout SQL: " + query);
  };
  stockSql.begin = (run) => tx.savepoint(() => run(stockSql));
  const actions = isolatedModule("../app/actions.ts", {
    bcryptjs: {},
    "@/lib/giving": {},
    "@/lib/stream-access-codes": {},
    "node:crypto": crypto,
    zod: { z },
    "@/lib/private-storage": {},
    "next/navigation": {
      redirect: () => {
        throw new Error("REDIRECT");
      },
    },
    "next/headers": { headers: async () => new Headers() },
    "@/lib/db": { db: () => stockSql },
    "@/lib/orders": { expireReservations: async () => {} },
    "@/lib/auth": {},
    "@/lib/demo-config": { demoModeEnabled: () => false },
    "@/lib/demo-data": {},
    "@/lib/event": catalog,
    "@/lib/transactions": transactions,
    "@/lib/demo-identity": {},
    "@/lib/guest": {
      normalizePhone: (value) => value,
      tokenDigest: (value) =>
        crypto.createHash("sha256").update(value).digest("hex"),
      setGuestOrderToken: async () => {},
    },
    "@/lib/delivery-worker": {},
    "next/server": {},
    "@/lib/qris-review": {},
    "@/lib/payment-proof": {},
    "@/lib/payment-proof-cleanup": {},
    "@/lib/buyer-order": {},
    "@/lib/production-readiness": { requireSalesReady: async () => {} },
    "@/lib/ticket-availability": {ticketAvailability},
    "@/lib/uat-contact": { assertUatBuyerContact() {} },
    "@/lib/shared-inventory": { reservePdfPool },
    "@/lib/security-rate-limit": { consumeRateLimit: async () => true },
  });
  const purchase = () => {
    const form = new FormData();
    for (const [key, value] of Object.entries({
      name: "Isolated buyer",
      phone: "6281111111111",
      email: "",
      recoveryToken: "a".repeat(43),
      idempotencyKey: crypto.randomUUID(),
      items: JSON.stringify([{ classId: tier.id, quantity: 1 }]),
    }))
      form.set(key, value);
    return actions.reserve(form);
  };
  const before = await tx`SELECT id,status FROM ticket_inventory ORDER BY id`;
  await assert.rejects(purchase(), /REDIRECT/);
  const after = await tx`SELECT id,status FROM ticket_inventory ORDER BY id`;
  const changed = after.filter(
    (row, index) => row.status !== before[index].status,
  );
  assert.equal(changed.length, 1);
  assert.equal(changed[0].status, "RESERVED");
  assert.equal(
    before.find((row) => row.id === changed[0].id).status,
    "AVAILABLE",
  );
  await assert.rejects(
    purchase(),
    /STOCK_UNAVAILABLE/,
    "VOIDED and other non-available stock cannot be purchased",
  );

  await tx.unsafe(`
    CREATE TABLE orders(id uuid,status text,is_demo boolean,expires_at timestamptz,released_units int default 0);
    CREATE TABLE stream_entitlements(order_id uuid,active boolean);
    CREATE TABLE payment_submissions(source_type text,source_id uuid,status text);
    CREATE TABLE order_status_history(order_id uuid,from_status text,to_status text);`);
  await tx`INSERT INTO orders VALUES(${orderId},'PENDING',false,now()-interval '1 minute',0)`;
  const expirationTickets = [];
  await tx`INSERT INTO order_items VALUES(${itemId},${orderId})`;
  for (const status of [
    "RESERVED",
    "VOIDED",
    "SOLD",
    "AVAILABLE",
    "NEEDS_REVIEW",
  ]) {
    const [ticket] =
      await tx`INSERT INTO ticket_inventory(class_id,status) VALUES(${tier.id},${status}) RETURNING id`;
    expirationTickets.push({ id: ticket.id, status });
    if(status!=="SOLD") await tx`INSERT INTO ticket_allocations VALUES(${ticket.id},${itemId})`;
  }
  const expireSql = async (strings, ...values) => {
    const query = strings.join("?");

    if (query.includes("UPDATE ticket_inventory"))
      return tx(strings, ...values);
    return [];
  };
  expireSql.begin = (run) => tx.savepoint(() => run(expireSql));
  const { expireReservations } = isolatedModule("../lib/orders.ts", {
    "server-only": {},
    "@/lib/db": { db: () => expireSql },
    "@/lib/demo-config": { demoModeEnabled: () => false },
  });
  await expireReservations();
  for (const ticket of expirationTickets) {
    const [row] =
      await tx`SELECT status FROM ticket_inventory WHERE id=${ticket.id}`;
    assert.equal(
      row.status,
      ticket.status === "RESERVED" ? "AVAILABLE" : ticket.status,
    );
  }
});
console.log(
  "PASS: actual readiness/count, purchase stock-selection/update and expiry stock SQL preserve VOIDED inventory; temporary schema rolled back.",
);
