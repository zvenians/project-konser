import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { uatRecipientAllowed, UAT_EMAIL, UAT_WHATSAPP } from "../lib/uat-policy.ts";
import { isolatedModule } from "./helpers/isolated-module.mjs";
import { isolatedLocalDatabase } from "./helpers/local-db.mjs";

await isolatedLocalDatabase("relay_proof", async tx => {
  // Apply the actual relay DDL only inside this disposable schema/transaction.
  await tx.unsafe(await readFile(new URL("../db/migrations/038-uat-delivery-relay.sql", import.meta.url), "utf8"));
  const database = (...args) => tx(...args);
  database.begin = run => tx.savepoint(() => run(tx));
  const sends = [];
  let quotaBlocked = false, failure = null;
  class ProviderSendError extends Error { uncertain = false; }
  const send = channel => async payload => {
    sends.push({ channel, payload });
    if (failure) throw failure;
    return { reference: "fixture-receipt-" + sends.length };
  };
  const env = { VERCEL_ENV: "production", UAT_MODE: "false", DEMO_MODE: "false", UAT_DELIVERY_SECRET: "isolated-relay-fixture-".padEnd(40, "x") };
  const events = isolatedModule("../lib/delivery-events.ts", {
    "server-only": {}, "node:crypto": crypto, "@/lib/db": { db: () => database },
  });
  const relay = isolatedModule("../lib/uat-delivery-relay.ts", {
    "server-only": {}, "node:crypto": crypto, zod: { z }, "@/lib/db": { db: () => database },
    "@/lib/providers": { ProviderSendError, productionProviders: { email: { send: send("EMAIL") }, notification: { sendTemplate: send("WHATSAPP") } } },
    "@/lib/delivery-events": { matchesWebhookSecret: events.matchesWebhookSecret, readDeliveryEvents: async () => [] },
    "@/lib/brevo-quota": { reserveBrevoAttempt: async () => quotaBlocked ? new Date() : null },
    "@/lib/uat-policy": { uatRecipientAllowed },
  }, { process: { env } });
  const email = change => ({ channel: "EMAIL", reference: crypto.randomUUID(), recipient: UAT_EMAIL, subject: "Isolated receipt", html: "<p>Fixture</p>", ...change });
  const whatsapp = change => ({ channel: "WHATSAPP", reference: crypto.randomUUID(), recipient: UAT_WHATSAPP, template: "symphony_order_delivery", variables: ["Fixture", "Ticket"], ...change });
  const request = (payload, secret = env.UAT_DELIVERY_SECRET, headers = {}) => new Request("https://relay.example.test/api/uat/delivery", {
    method: "POST", headers: { authorization: "Bearer " + secret, ...headers }, body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
  const dispatch = async (payload, secret, headers) => {
    const response = await relay.sendUatDelivery(request(payload, secret, headers));
    return { status: response.status, body: await response.json(), cache: response.headers.get("cache-control") };
  };
  const count = async () => (await tx`SELECT count(*)::int AS count FROM uat_delivery_dispatches`)[0].count;
  for (const change of [{ VERCEL_ENV: "preview" }, { UAT_MODE: "true" }, { DEMO_MODE: "true" }]) {
    const original = { ...env };
    Object.assign(env, change);
    assert.equal((await dispatch(email())).status, 401);
    Object.assign(env, original);
  }
  assert.equal((await dispatch(email(), "wrong-fixture-secret")).status, 401);
  for (const payload of [email({ recipient: "other@example.test" }), email({ reference: "invalid" }), email({ extra: "not allowed" }), "{invalid json"]) {
    assert.equal((await dispatch(payload)).status, 400);
  }
  assert.equal((await dispatch(email(), undefined, { "content-length": "3000001" })).status, 413);
  assert.equal(await count(), 0);
  assert.equal(sends.length, 0, "authorization and validation failures cannot call providers");

  const original = email();
  const first = await dispatch(original);
  assert.deepEqual(first.body, { status: "SENT", reference: "fixture-receipt-1" });
  assert.equal(first.cache, "private, no-store");
  assert.equal(sends[0].payload.subject, "[UAT] Isolated receipt");
  assert.deepEqual((await dispatch(original)).body, first.body);
  assert.equal(sends.length, 1, "same dispatch reference and payload sends once");
  assert.equal((await dispatch({ ...original, subject: "Changed payload" })).status, 409);
  assert.equal(sends.length, 1);
  quotaBlocked = true;
  assert.equal((await dispatch(email())).status, 429);
  assert.equal(await count(), 1, "blocked Brevo reservation does not claim a dispatch");
  quotaBlocked = false;

  await relay.applyUatRelayStatus(first.body.reference, "READ");
  await relay.applyUatRelayStatus(first.body.reference, "SENT");
  await relay.applyUatRelayStatus(first.body.reference, "DELIVERED");
  assert.equal((await dispatch(original)).body.status, "READ", "late callbacks do not regress a read receipt");
  assert.equal(sends.length, 1);

  await tx`INSERT INTO uat_delivery_dispatches(id,channel,payload_hash,created_at)
    VALUES(${crypto.randomUUID()},'EMAIL','expired-window-fixture',now()-interval '24 hours')`;
  for (let index = 1; index < 20; index++) assert.equal((await dispatch(email())).body.status, "SENT");
  assert.equal(sends.length, 20, "exactly twenty fresh email dispatches fit the 24-hour budget");
  assert.equal((await dispatch(email())).status, 429);
  assert.equal(sends.length, 20, "the twenty-first fresh email never reaches the provider");
  assert.equal((await dispatch(original)).body.status, "READ", "idempotent retries remain readable at the quota limit");

  const uncertain = whatsapp();
  failure = new Error("Uncertain provider acceptance");
  assert.equal((await dispatch(uncertain)).body.status, "UNKNOWN");
  assert.equal((await dispatch(uncertain)).body.status, "UNKNOWN");
  assert.equal(sends.length, 21, "uncertain sends are not repeated under the same reference");
  assert.equal(sends.at(-1).payload.variables[0], "UAT-TEST Fixture");
  const rejected = whatsapp();
  failure = new ProviderSendError("Provider rejected fixture");
  assert.equal((await dispatch(rejected)).body.status, "FAILED");
  assert.equal((await dispatch(rejected)).body.status, "FAILED");
  assert.equal(sends.length, 22, "failed attempts also retain dispatch idempotency");
  failure = null;
  const otp = whatsapp({ template: "symphony_otp", variables: ["123456"] });
  assert.equal((await dispatch(otp)).body.status, "SENT", "WhatsApp has a separate channel budget");
  assert.deepEqual(sends.at(-1).payload.variables, ["123456"], "OTP values are not rewritten");
});
console.log("PASS: actual relay SQL authorization, payload rejection, per-channel bounds, 24-hour boundary, idempotency, uncertain/failed receipts and monotonic status; providers stubbed and schema rolled back.");
