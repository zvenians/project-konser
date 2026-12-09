import assert from "node:assert/strict";
import test from "node:test";
import * as policy from "../lib/uat-policy.ts";
import { resolveDatabaseUrl } from "../lib/database-target.ts";
import { isolatedModule } from "./helpers/isolated-module.mjs";

const env = {
  UAT_MODE: "true", VERCEL_ENV: "preview", DEMO_MODE: "false", REAL_TRANSACTIONS_ENABLED: "false",
  DATABASE_URL: "postgres://fixture@preview.example.test/sof_uat_dec9",
  STORAGE_PROVIDER: "r2", R2_BUCKET_NAME: "symphony-of-faith", R2_PREVIEW_BUCKET_NAME: "symphony-of-faith-preview",
  UAT_DELIVERY_SECRET: "isolated-uat-secret-".padEnd(40, "x"),
};
const invalidEnvironments = [
  ["production deployment", { VERCEL_ENV: "production" }],
  ["development deployment", { VERCEL_ENV: "development" }],
  ["missing deployment", { VERCEL_ENV: undefined }],
  ["demo mode", { DEMO_MODE: "true" }],
  ["missing DB", { DATABASE_URL: undefined }],
  ["malformed DB", { DATABASE_URL: "invalid" }],
  ["production DB", { DATABASE_URL: env.DATABASE_URL.replace("sof_uat_dec9", "sof_production") }],
  ["reference preview DB", { DATABASE_URL: env.DATABASE_URL.replace("sof_uat_dec9", "sof_r2_preview_dec8") }],
  ["wrong storage provider", { STORAGE_PROVIDER: "local" }],
  ["missing preview bucket", { R2_PREVIEW_BUCKET_NAME: undefined }],
  ["production bucket selected", { R2_PREVIEW_BUCKET_NAME: "symphony-of-faith" }],
  ["shared buckets", { R2_BUCKET_NAME: "symphony-of-faith-preview" }],
  ["real transactions enabled", { REAL_TRANSACTIONS_ENABLED: "true" }],
  ["real transactions ambiguous", { REAL_TRANSACTIONS_ENABLED: undefined }],
  ["test storage endpoint", { R2_TEST_ENDPOINT: "http://127.0.0.1:9999" }],
  ["empty test storage endpoint", { R2_TEST_ENDPOINT: "" }],
];
class ProviderSendError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}
function client(config = env, response = { reference: "fixture-provider-receipt", status: "SENT" }) {
  const calls = [];
  const { uatProviderRegistry } = isolatedModule("../lib/uat-provider-client.ts", {
    "./providers.ts": { ProviderSendError }, "./uat-policy.ts": policy,
  });
  const registry = () => uatProviderRegistry(config, async (...args) => {
    calls.push(args);
    return Response.json(response);
  });
  return { calls, registry };
}
const email = { recipient: policy.UAT_EMAIL, reference: "11111111-1111-4111-8111-111111111111", subject: "Fixture subject", html: "<p>Fixture</p>" };
const whatsapp = { recipient: policy.UAT_WHATSAPP, reference: email.reference, template: "symphony_order_delivery", variables: ["Fixture"] };

test("UAT is opt-in and selects only its isolated preview database and bucket", async t => {
  assert.equal(policy.isUatMode({}), false);
  assert.equal(policy.isUatMode({ UAT_MODE: "false" }), false);
  assert.equal(policy.isUatMode(env), true);
  assert.equal(resolveDatabaseUrl(env), env.DATABASE_URL);
  for (const [label, change] of invalidEnvironments) {
    await t.test(label, () => {
      assert.throws(() => policy.isUatMode({ ...env, ...change }));
      assert.throws(() => resolveDatabaseUrl({ ...env, ...change }));
    });
  }
});

test("UAT recipient allowlist normalizes approved recipients without allowing other addresses", () => {
  assert.equal(policy.uatRecipientAllowed("EMAIL", "  " + policy.UAT_EMAIL.toUpperCase() + "  "), true);
  assert.equal(policy.uatRecipientAllowed("WHATSAPP", "+62 878-1093-3977"), true);
  for (const recipient of ["", "other@example.test", policy.UAT_EMAIL + ".example.test", policy.UAT_EMAIL.replace("@", "+extra@")]) {
    assert.equal(policy.uatRecipientAllowed("EMAIL", recipient), false);
  }
  for (const recipient of ["", "6287810933978", "0" + policy.UAT_WHATSAPP, policy.UAT_WHATSAPP + "0"]) {
    assert.equal(policy.uatRecipientAllowed("WHATSAPP", recipient), false);
  }
});

test("UAT relay client never transports unapproved recipients or missing dispatch configuration", async () => {
  for (const [method, input] of [["email", { ...email, recipient: "other@example.test" }], ["notification", { ...whatsapp, recipient: "6281111111111" }]]) {
    const f = client();
    const registry = f.registry();
    await assert.rejects(method === "email" ? registry.email.send(input) : registry.notification.sendTemplate(input));
    assert.equal(f.calls.length, 0);
  }
  for (const change of [{ UAT_DELIVERY_SECRET: undefined }, { UAT_DELIVERY_SECRET: "" }, { UAT_DELIVERY_SECRET: "short-fixture-secret" }]) {
    const f = client({ ...env, ...change });
    await assert.rejects(async () => f.registry().email.send(email));
    assert.equal(f.calls.length, 0);
  }
  for (const reference of [undefined, "", "invalid", "11111111-1111-4111-8111-11111111111z", email.reference + "suffix", 123, {}]) {
    const f = client();
    await assert.rejects(f.registry().email.send({ ...email, reference }));
    assert.equal(f.calls.length, 0);
  }
});

test("UAT relay client never transports when UAT is disabled or the environment is unsafe", async t => {
  for (const [label, change] of [["flag missing", { UAT_MODE: undefined }], ["flag disabled", { UAT_MODE: "false" }], ...invalidEnvironments]) {
    await t.test(label, async () => {
      const f = client({ ...env, ...change });
      await assert.rejects(async () => f.registry().email.send(email));
      assert.equal(f.calls.length, 0);
    });
  }
});

test("approved UAT clients use only the authenticated relay and reject unconfirmed receipts", async () => {
  const f = client();
  const registry = f.registry();
  assert.deepEqual(await registry.email.send(email), { reference: "fixture-provider-receipt" });
  assert.deepEqual(await registry.notification.sendTemplate(whatsapp), { reference: "fixture-provider-receipt" });
  for (const [url, request] of f.calls) {
    assert.equal(url, "https://symphonyoffaith.online/api/uat/delivery");
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "error");
    assert.equal(request.headers.authorization, "Bearer " + env.UAT_DELIVERY_SECRET);
    assert.equal(JSON.parse(request.body).reference, email.reference);
  }
  await assert.rejects(registry.payment.createPayment({}));
  await assert.rejects(registry.notification.sendDocument({}));
  assert.equal(f.calls.length, 2, "payment/document operations cannot bypass the relay");
  for (const response of [{}, { reference: "receipt", status: "UNKNOWN" }, { reference: "receipt", status: "FAILED" }, { status: "SENT" }]) {
    await assert.rejects(client(env, response).registry().email.send(email));
  }
});
