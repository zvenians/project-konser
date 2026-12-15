import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import postgres from "postgres";
import ts from "typescript";

// Actual PostgreSQL, relay/client/webhook SQL and loopback HTTP; all provider transport is mocked.
// No private env files, external network, production database or object storage are used.
const adminUrl = new URL(process.env.UAT_RELAY_TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:58431/postgres");
assert.equal(adminUrl.hostname, "127.0.0.1");
assert.equal(adminUrl.port, "58431");
assert.equal(adminUrl.pathname, "/postgres");
const databaseName = "sof_uat_relay_test_" + randomUUID().replaceAll("-", "");
assert.match(databaseName, /^sof_uat_relay_test_[a-f0-9]{32}$/);
const admin = postgres(adminUrl.href, { max: 1, connect_timeout: 3, onnotice() {} });
const databaseUrl = new URL(adminUrl);
databaseUrl.pathname = "/" + databaseName;
const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const checks = [], providerCalls = [], relayPolls = [];
let sql, server, origin, created = false, providerBehavior, diagnosticBarrier;
const secret = "loopback-only-uat-relay-secret-" + randomUUID();
const env = {
  VERCEL_ENV: "production", UAT_MODE: "false", DEMO_MODE: "false", REAL_TRANSACTIONS_ENABLED: "true",
  DATABASE_URL: databaseUrl.href, UAT_DELIVERY_SECRET: secret,
  EMAIL_PROVIDER: "brevo", BREVO_API_KEY: "MOCK-ONLY", BREVO_SENDER_EMAIL: "sender@example.test",
  BREVO_WEBHOOK_SECRET: "loopback-only-brevo-secret-" + randomUUID(), BREVO_DAILY_LIMIT: "5", BREVO_OTP_RESERVE: "2",
  NOTIFICATION_PROVIDER: "dikontak", DIKONTAK_API_BASE_URL: "https://dikontak.com/api/v3",
  DIKONTAK_API_TOKEN: "MOCK-ONLY", DIKONTAK_WEBHOOK_SECRET: "loopback-only-dikontak-secret-" + randomUUID(),
  DIKONTAK_DEVICE_ID: "mock-device", DIKONTAK_TEMPLATE_ORDER: "symphony_order_delivery", DIKONTAK_TEMPLATE_OTP: "symphony_otp",
};
const previewEnv = {
  ...env, VERCEL_ENV: "preview", UAT_MODE: "true", REAL_TRANSACTIONS_ENABLED: "false",
  DATABASE_URL: "postgres://mock-role@example.neon.tech/sof_uat_dec9",
  STORAGE_PROVIDER: "r2", R2_BUCKET_NAME: "symphony-of-faith", R2_PREVIEW_BUCKET_NAME: "symphony-of-faith-preview",
};

async function check(name, run) {
  try { await run(); checks.push({ name, ok: true }); console.log("PASS:", name); }
  catch (error) { checks.push({ name, ok: false }); console.error("FAIL:", name, "—", error.message); }
}

function moduleLoader(moduleEnv, overrides = {}) {
  const cache = new Map();
  function load(file) {
    file = file.replace(/\.ts$/, "") + ".ts";
    if (cache.has(file)) return cache.get(file).exports;
    const loaded = { exports: {} };
    cache.set(file, loaded);
    const code = ts.transpileModule(readFileSync(path.join(root, file), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    runInNewContext(code, {
      module: loaded, exports: loaded.exports, process: { env: moduleEnv },
      Buffer, Request, Response, URL, URLSearchParams, AbortSignal, console,
      fetch: mockTransport,
      require(name) {
        if (name === "server-only") return {};
        if (name === "next/server") return { NextResponse: Response };
        if (name === "@/lib/db") return { db: () => sql };
        if (name in overrides) return overrides[name];
        if (name.startsWith("@/")) return load(name.slice(2));
        if (name.startsWith(".")) return load(path.posix.join(path.posix.dirname(file), name));
        assert.ok(name === "bcryptjs" || name === "zod" || name.startsWith("node:"), `Unexpected dependency: ${name}`);
        return require(name);
      },
    }, { filename: file });
    return loaded.exports;
  }
  return load;
}

async function mockTransport(url, init) {
  const target = new URL(url);
  if (target.origin === "https://symphonyoffaith.online" && target.pathname === "/api/uat/delivery") {
    if ((init?.method ?? "GET") === "GET") relayPolls.push(target.searchParams.getAll("id"));
    return fetch(origin + target.pathname + target.search, init);
  }
  assert.ok(target.href === "https://api.brevo.com/v3/smtp/email" || target.href === "https://dikontak.com/api/v3/waba/template" || target.href === "https://dikontak.com/api/v3/waba-shared/message", "External network is forbidden");
  const body = JSON.parse(init.body);
  providerCalls.push({ url: target.href, body });
  if (providerBehavior) return providerBehavior(target, body);
  return target.hostname === "api.brevo.com"
    ? Response.json({ messageId: "mock-email-" + randomUUID() })
    : Response.json({ status: true, data: { message_id: "mock-wa-" + randomUUID() } });
}

function email(fields = {}) {
  return { channel: "EMAIL", reference: randomUUID(), recipient: "kevinoloann@gmail.com", subject: "Receipt", html: "<p>MOCK transport UAT proof</p>", ...fields };
}
function whatsapp(fields = {}) {
  return { channel: "WHATSAPP", reference: randomUUID(), recipient: "6287810933977", template: "symphony_order_delivery", variables: ["MOCK", "https://example.test/private-link", "-"], ...fields };
}
async function send(payload, token = secret) {
  const response = await fetch(origin + "/api/uat/delivery", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}
async function hook(channel, reference, dispatchKey, status) {
  const body = channel === "EMAIL" ? { event: status === "DELIVERED" ? "delivered" : "hard_bounce", "message-id": reference, tags: ["sof-" + dispatchKey] }
    : { id: reference, deviceId: env.DIKONTAK_DEVICE_ID, status: status.toLowerCase(), reference_id: dispatchKey };
  const response = await fetch(origin + (channel === "EMAIL" ? "/api/webhooks/brevo" : "/api/webhooks/dikontak/" + env.DIKONTAK_WEBHOOK_SECRET), {
    method: "POST", headers: { "content-type": "application/json", "x-sof-webhook-token": env.BREVO_WEBHOOK_SECRET }, body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
}
async function clearFixtures() {
  providerBehavior = undefined;
  diagnosticBarrier = undefined;
  providerCalls.length = 0;
  relayPolls.length = 0;
  await sql`DELETE FROM delivery_event_inbox`;
  await sql`DELETE FROM uat_delivery_dispatches`;
  await sql`DELETE FROM brevo_send_attempts`;
  await sql`DELETE FROM delivery_jobs`;
}
async function dispatchRow(id) { return (await sql`SELECT * FROM uat_delivery_dispatches WHERE id=${id}`)[0]; }

try {
  await admin.unsafe(`CREATE DATABASE ${databaseName}`);
  created = true;
  sql = postgres(databaseUrl.href, { max: 8, connect_timeout: 3, onnotice() {} });
  const migrations = readdirSync(path.join(root, "db/migrations")).filter((name) => /^\d{3}-.*\.sql$/.test(name) && Number(name.slice(0, 3)) <= 38).sort();
  assert.equal(migrations.at(-1), "038-uat-delivery-relay.sql");
  for (const name of migrations) await sql.begin((tx) => tx.unsafe(readFileSync(path.join(root, "db/migrations", name), "utf8").trim().replace(/^BEGIN;\s*/i, "").replace(/\s*COMMIT;$/i, "")));
  const load = moduleLoader(env, {
    "@/lib/delivery-diagnostics": { applyDiagnosticEmailEvent: async (...args) => diagnosticBarrier?.(...args) },
    "@/lib/private-storage": {}, "@/lib/download-tokens": {}, "@/lib/donation-receipts": {},
  });
  const route = load("app/api/uat/delivery/route.ts");
  const brevoHook = load("app/api/webhooks/brevo/route.ts");
  const waHook = load("app/api/webhooks/dikontak/[secret]/route.ts");
  const providers = load("lib/providers.ts");
  const preview = moduleLoader(previewEnv);
  const reconciliation = preview("lib/uat-delivery-reconciliation.ts");
  server = createServer(async (incoming, outgoing) => {
    try {
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const request = new Request(origin + incoming.url, { method: incoming.method, headers: incoming.headers,
        ...(incoming.method === "GET" ? {} : { body: Buffer.concat(chunks) }) });
      const pathname = new URL(request.url).pathname;
      const response = pathname === "/api/uat/delivery" ? await route[incoming.method](request)
        : pathname === "/api/webhooks/brevo" ? await brevoHook.POST(request)
        : await waHook.POST(request, { params: Promise.resolve({ secret: pathname.split("/").at(-1) }) });
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) { outgoing.writeHead(500); outgoing.end(JSON.stringify({ error: error.message })); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;

  await check("production-only route guard rejects wrong secrets, Preview, UAT and demo before provider work", async () => {
    assert.equal((await send(email(), "wrong")).status, 401);
    for (const [key, value] of [["VERCEL_ENV", "preview"], ["UAT_MODE", "true"], ["DEMO_MODE", "true"]]) {
      const previous = env[key]; env[key] = value;
      try {
        assert.equal((await send(email())).status, 401);
        const response = await fetch(origin + "/api/uat/delivery?id=" + randomUUID(), { headers: { authorization: `Bearer ${secret}` } });
        assert.equal(response.status, 401);
      } finally { env[key] = previous; }
    }
    assert.equal(providerCalls.length, 0);
  });
  await check("Preview database/bucket policy and fixed contacts fail closed; provider import cycle initializes", async () => {
    const { isUatMode, uatRecipientAllowed } = load("lib/uat-policy.ts");
    const { resolveDatabaseUrl } = load("lib/database-target.ts");
    assert.equal(isUatMode(previewEnv), true);
    assert.equal(resolveDatabaseUrl(previewEnv), previewEnv.DATABASE_URL);
    for (const delta of [{ VERCEL_ENV: "production" }, { DEMO_MODE: "true" }, { REAL_TRANSACTIONS_ENABLED: "true" },
      { DATABASE_URL: previewEnv.DATABASE_URL.replace("sof_uat_dec9", "production") },
      { R2_PREVIEW_BUCKET_NAME: previewEnv.R2_BUCKET_NAME }, { R2_TEST_ENDPOINT: "http://127.0.0.1" }])
      assert.throws(() => resolveDatabaseUrl({ ...previewEnv, ...delta }));
    assert.equal(uatRecipientAllowed("EMAIL", "other@example.test"), false);
    assert.equal(uatRecipientAllowed("WHATSAPP", "628111111111"), false);
    assert.equal((await send(email({ recipient: "other@example.test" }))).status, 400);
    const client = providers.createProviderRegistry(previewEnv, mockTransport);
    await assert.rejects(client.email.send({ recipient: "other@example.test", reference: randomUUID(), subject: "MOCK", html: "MOCK" }));
    const { uatProviderRegistry } = load("lib/uat-provider-client.ts");
    assert.throws(() => uatProviderRegistry({ ...previewEnv, UAT_MODE: "false" }, mockTransport));
    for (const invalid of [{ env: { ...previewEnv, UAT_DELIVERY_SECRET: "short" }, reference: randomUUID() },
      { env: previewEnv, reference: "invalid-id" }]) {
      const guarded = uatProviderRegistry(invalid.env, mockTransport);
      await assert.rejects(guarded.email.send({ recipient: "kevinoloann@gmail.com", reference: invalid.reference, subject: "MOCK", html: "MOCK" }), (error) => error.uncertain === false);
    }
    assert.equal(providerCalls.length, 0);
  });
  await check("one mocked OTP Shared submission preserves six-digit body/button codes without a resend", async () => {
    await clearFixtures();
    const saved = { mode: env.DIKONTAK_OTP_API_MODE, template: env.DIKONTAK_TEMPLATE_OTP, location: env.DIKONTAK_OTP_CODE_LOCATION };
    env.DIKONTAK_OTP_API_MODE = "shared";
    env.DIKONTAK_TEMPLATE_OTP = "1234567890123456";
    env.DIKONTAK_OTP_CODE_LOCATION = "body_and_button";
    providerBehavior = async (target, body) => {
      assert.equal(target.pathname, "/api/v3/waba-shared/message");
      assert.equal(body.phone, "6287810933977");
      assert.deepEqual(body.variables, ["123456", "123456"]);
      return Response.json({ status: true, message_id: "mock-shared-otp-ack" });
    };
    try {
      const result = await send(whatsapp({ template: "symphony_otp", variables: ["123456", "5"] }));
      assert.equal(result.body.status, "SENT");
      assert.equal(result.body.reference, "mock-shared-otp-ack");
      assert.equal(providerCalls.length, 1);
    } finally {
      env.DIKONTAK_OTP_API_MODE = saved.mode;
      env.DIKONTAK_TEMPLATE_OTP = saved.template;
      env.DIKONTAK_OTP_CODE_LOCATION = saved.location;
    }
  });
  await check("concurrent identical POSTs dispatch once and changed payload under the same id never sends", async () => {
    await clearFixtures();
    const payload = email();
    const responses = await Promise.all([send(payload), send(payload), send(payload)]);
    assert.ok(responses.every((response) => response.status === 200));
    assert.equal(providerCalls.length, 1);
    assert.equal((await dispatchRow(payload.reference)).status, "SENT");
    assert.equal((await sql`SELECT count(*)::int AS total FROM brevo_send_attempts`)[0].total, 1);
    assert.equal((await send({ ...payload, html: "Changed body" })).status, 409);
    assert.equal(providerCalls.length, 1);
  });
  await check("shared Brevo quota preserves OTP reserve; per-channel UAT quota is atomic", async () => {
    await clearFixtures();
    for (let i = 0; i < 3; i++) await sql`INSERT INTO brevo_send_attempts(dispatch_key) VALUES(${randomUUID()})`;
    assert.equal((await send(email())).status, 429);
    assert.equal((await send(email({ subject: "Kode akses" }))).body.status, "SENT");
    await clearFixtures();
    for (let i = 0; i < 19; i++) await sql`INSERT INTO uat_delivery_dispatches(id,channel,payload_hash,status) VALUES(${randomUUID()},'WHATSAPP','mock','SENT')`;
    const outcomes = await Promise.all([send(whatsapp()), send(whatsapp())]);
    assert.deepEqual(outcomes.map((row) => row.status).sort(), [200, 429]);
    assert.equal(providerCalls.length, 1);
  });
  await check("an explicit quota refusal is classified as safely retryable, not uncertain acceptance", async () => {
    await clearFixtures();
    for (let i = 0; i < 3; i++) await sql`INSERT INTO brevo_send_attempts(dispatch_key) VALUES(${randomUUID()})`;
    const client = providers.createProviderRegistry(previewEnv, mockTransport);
    let rejected;
    try { await client.email.send(email()); } catch (error) { rejected = error; }
    assert.ok(rejected, "Quota must reject this attempt");
    assert.equal(providerCalls.length, 0);
    assert.equal(rejected.uncertain, false, "A pre-submission quota rejection must not strand the Preview job in UNKNOWN");
  });
  await check("a payload conflict is not misclassified as a quota refusal eligible for a new dispatch", async () => {
    await clearFixtures();
    const payload = email();
    assert.equal((await send(payload)).body.status, "SENT");
    const client = providers.createProviderRegistry(previewEnv, mockTransport);
    let rejected;
    try { await client.email.send({ ...payload, html: "Changed body under an already accepted dispatch ID" }); }
    catch (error) { rejected = error; }
    assert.ok(rejected);
    assert.equal(providerCalls.length, 1);
    const { classifyDeliveryFailure } = load("lib/delivery-worker.ts");
    assert.notEqual(classifyDeliveryFailure(rejected, true), "TEMPORARY",
      "Worker retries TEMPORARY failures with a fresh dispatch_key, bypassing the accepted dispatch's conflict guard");
  });
  await check("callback before provider ACK is replayed; late SENT/FAILED cannot downgrade READ", async () => {
    await clearFixtures();
    const payload = email(), reference = "mock-before-ack";
    providerBehavior = async () => {
      await hook("EMAIL", reference, payload.reference, "DELIVERED");
      return Response.json({ messageId: reference });
    };
    assert.equal((await send(payload)).body.status, "DELIVERED");
    await clearFixtures();
    const wa = whatsapp(), waReference = "mock-before-ack-wa";
    providerBehavior = async () => {
      await hook("WHATSAPP", waReference, wa.reference, "READ");
      return Response.json({ status: true, data: { message_id: waReference } });
    };
    assert.equal((await send(wa)).body.status, "READ");
    await hook("WHATSAPP", waReference, wa.reference, "SENT");
    await hook("WHATSAPP", waReference, wa.reference, "FAILED");
    assert.equal((await dispatchRow(wa.reference)).status, "READ");
  });
  await check("both webhook routes update relay after inbox persistence when ACK finishes during callback handling", async () => {
    for (const channel of ["EMAIL", "WHATSAPP"]) {
      await clearFixtures();
      const payload = channel === "EMAIL" ? email() : whatsapp();
      const reference = "mock-ack-during-hook-" + channel;
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      let callback;
      diagnosticBarrier = async () => { entered.resolve(); await release.promise; };
      providerBehavior = async () => {
        callback = hook(channel, reference, payload.reference, channel === "EMAIL" ? "DELIVERED" : "READ");
        await entered.promise;
        return channel === "EMAIL" ? Response.json({ messageId: reference })
          : Response.json({ status: true, data: { message_id: reference } });
      };
      try {
        const ack = await send(payload);
        assert.equal(ack.body.status, "SENT", "ACK completes while callback is paused before inbox persistence");
        const [inbox] = await sql`SELECT count(*)::int AS total FROM delivery_event_inbox WHERE reference=${reference}`;
        assert.equal(inbox.total, 0);
      } finally {
        release.resolve();
        await callback;
        diagnosticBarrier = undefined;
      }
      assert.equal((await dispatchRow(payload.reference)).status, channel === "EMAIL" ? "DELIVERED" : "READ");
    }
  });
  await check("uncertain provider acceptance stays UNKNOWN and identical retries never resubmit", async () => {
    await clearFixtures();
    const payload = email();
    providerBehavior = async () => { throw new Error("MOCK provider accepted but response was lost"); };
    assert.equal((await send(payload)).body.status, "UNKNOWN");
    for (let i = 0; i < 3; i++) assert.equal((await send(payload)).body.status, "UNKNOWN");
    assert.equal(providerCalls.length, 1);
    assert.equal((await sql`SELECT count(*)::int AS total FROM brevo_send_attempts`)[0].total, 1);
  });
  await check("a correlated callback recovers UNKNOWN even when provider ACK was lost", async () => {
    const [unknown] = await sql`SELECT id FROM uat_delivery_dispatches WHERE status='UNKNOWN'`;
    assert.ok(unknown);
    await hook("EMAIL", "mock-late-delivery", unknown.id, "DELIVERED");
    const row = await dispatchRow(unknown.id);
    assert.equal(row.status, "DELIVERED", "Correlated inbox event exists, but relay must recover UNKNOWN without an ACK");
    assert.equal(row.provider_reference, "mock-late-delivery");
    assert.equal(providerCalls.length, 1);
  });
  const [order] = await sql`INSERT INTO orders(idempotency_key,total,status,expires_at) VALUES(${randomUUID()},0,'CONFIRMED',now()+interval '1 hour') RETURNING id`;
  await check("Preview reconciliation advances DELIVERED WhatsApp jobs to READ", async () => {
    await clearFixtures();
    const id = randomUUID(), reference = "mock-preview-read";
    await sql`INSERT INTO uat_delivery_dispatches(id,channel,payload_hash,status,provider_reference) VALUES(${id},'WHATSAPP','mock','READ',${reference})`;
    await sql`INSERT INTO delivery_jobs(order_id,channel,kind,recipient,status,dispatch_key,provider_name,provider_reference,submission_started_at)
      VALUES(${order.id},'WHATSAPP','ORDER_FULFILLMENT','6287810933977','DELIVERED',${id},'dikontak',${reference},now()-interval '1 hour')`;
    await reconciliation.reconcileUatDeliveries();
    assert.equal((await sql`SELECT status FROM delivery_jobs WHERE dispatch_key=${id}`)[0].status, "READ");
  });
  await check("an older UNKNOWN job is not starved forever by 40 newer unresolved jobs", async () => {
    await clearFixtures();
    const old = randomUUID();
    await sql`INSERT INTO uat_delivery_dispatches(id,channel,payload_hash,status,provider_reference) VALUES(${old},'EMAIL','mock','DELIVERED','mock-old-delivered')`;
    await sql`INSERT INTO delivery_jobs(order_id,channel,kind,recipient,status,dispatch_key,provider_name,created_at)
      VALUES(${order.id},'EMAIL','TICKET_RESEND','kevinoloann@gmail.com','UNKNOWN',${old},'brevo',now()-interval '2 hours')`;
    for (let i = 0; i < 40; i++) await sql`INSERT INTO delivery_jobs(order_id,channel,kind,recipient,status,provider_name)
      VALUES(${order.id},'EMAIL',${'MOCK_'+i},'kevinoloann@gmail.com','UNKNOWN','brevo')`;
    for (let i = 0; i < 2; i++) await reconciliation.reconcileUatDeliveries();
    assert.ok(relayPolls.flat().includes(old), "Repeated newest-40 polling never selects the older UNKNOWN job");
  });
  await check("reserve accepts canonical r2:uat PDF keys used by seed CLI and private-storage", async () => {
    const [tier] = await sql`SELECT id FROM ticket_classes WHERE mode='VENUE' LIMIT 1`;
    const id = randomUUID();
    await sql`INSERT INTO uat_stock_reserve(id,class_id,file_key,file_hash,barcode,original_name,verified_at)
      VALUES(${id},${tier.id},${'r2:uat/'+id+'.pdf'},${createHash('sha256').update(id).digest('hex')},${'SOF-UAT:'+id},'MOCK.pdf',now())`;
  });
  await check("reset SQL refuses a non-UAT database before touching old QR data", async () => {
    await assert.rejects(sql`SELECT reset_uat_stock(${randomUUID()},${randomUUID()})`, /UAT_TARGET_REFUSED/);
  });
  const failed = checks.filter((row) => !row.ok);
  console.log(`MOCK provider transport only: ${checks.length - failed.length}/${checks.length} checks passed; ${failed.length} actionable failures.`);
  if (failed.length) process.exitCode = 1;
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (sql) await sql.end();
  if (created) {
    const [owned] = await admin`SELECT datname FROM pg_database WHERE datname=${databaseName}`;
    assert.equal(owned?.datname, databaseName);
    await admin.unsafe(`DROP DATABASE ${databaseName}`);
    console.log("Removed newly created loopback test database.");
  }
  await admin.end();
}
