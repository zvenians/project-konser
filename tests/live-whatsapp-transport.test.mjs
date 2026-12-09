import assert from "node:assert/strict";
import test from "node:test";
import { createLiveWhatsAppTransport, withLiveWhatsAppWorker } from "../scripts/live-whatsapp-transport.mjs";
import { testR2 } from "../scripts/s3-test-server.mjs";

const env = {
  ...testR2, NODE_ENV: "test", VERCEL_ENV: "development", REAL_TRANSACTIONS_ENABLED: "false",
  DATABASE_URL: "postgres://fixture@127.0.0.1/sof_operations_test", APP_URL: "http://127.0.0.1:3000",
  R2_TEST_ENDPOINT: "http://127.0.0.1:9000", CONFIRM_LIVE_WHATSAPP_TEST: "AUTHORIZED_TEST_RECIPIENT",
  LIVE_TEST_CRON_SECRET_FILE: "private-cron-fixture",
};
const job = {
  id: "128ef05c-604d-4a95-b617-15a8fb44b3b6", dispatch_key: "128ef05c-604d-4a95-b617-15a8fb44b3b7",
  recipient: "+6287810933977", channel: "WHATSAPP", kind: "TICKET_OTP", status: "PENDING", attempts: 0,
  payload: { code: "123456" },
};
const input = { recipient: job.recipient, reference: job.dispatch_key, template: "symphony_otp", variables: [job.payload.code, "5"] };
const secret = "unit-test-only-".repeat(3);
const accepted = { id: job.dispatch_key, kind: "CLAIM_OTP", status: "SENT", provider_reference: "provider-fixture-reference" };
const options = transport => ({ env, transport, readSecret: async () => secret });

test("live claim guards reject other environments, jobs and recipients before reading a secret or sending", async () => {
  const changes = [
    { CONFIRM_LIVE_WHATSAPP_TEST: undefined }, { CONFIRM_LIVE_WHATSAPP_TEST: "true" },
    { REAL_TRANSACTIONS_ENABLED: "true" }, { VERCEL_ENV: "production" },
    { DATABASE_URL: "postgres://fixture@127.0.0.1/sof_qris_test" },
    { DATABASE_URL: "postgres://fixture@external.example/sof_operations_test" },
    { DATABASE_URL: "postgres://fixture@127.0.0.1/sof_operations_test?host=external.example" },
    { APP_URL: "https://external.example" }, { R2_BUCKET_NAME: "production" },
  ];
  const forbidden = async () => { assert.fail("Guard must run before secret reads and transport"); };
  for (const change of changes) await assert.rejects(createLiveWhatsAppTransport(job, {
    env: { ...env, ...change }, transport: forbidden, readSecret: forbidden,
  }));
  for (const change of [{ recipient: "+6281200000000" }, { kind: "ORDER_FULFILLMENT" }, { channel: "EMAIL" },
    { id: undefined }, { dispatch_key: undefined }, { status: "SENT" }, { attempts: 1 }, { payload: { code: "12345" } }]) {
    await assert.rejects(createLiveWhatsAppTransport({ ...job, ...change }, { env, transport: forbidden, readSecret: forbidden }));
  }
});

test("live claim posts the actual bound OTP once to the fixed protected diagnostic endpoint", async () => {
  for (const status of ["SENT", "DELIVERED"]) {
    let calls = 0;
    const providers = await createLiveWhatsAppTransport(job, options(async (url, init) => {
      calls++;
      assert.equal(url, "https://symphonyoffaith.online/api/cron/delivery");
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.ok(init.headers.authorization === `Bearer ${secret}`);
      assert.deepEqual(JSON.parse(init.body), { diagnostic: "WHATSAPP", kind: "CLAIM_OTP", id: job.dispatch_key, code: job.payload.code });
      return Response.json({ ...accepted, status });
    }));
    await assert.rejects(providers.email.send({}));
    await assert.rejects(providers.notification.sendDocument({}));
    for (const change of [{ recipient: "+6281200000000" }, { reference: job.id }, { template: "symphony_ticket_resend" },
      { variables: ["654321", "5"] }]) await assert.rejects(providers.notification.sendTemplate({ ...input, ...change }));
    assert.equal(calls, 0);
    assert.deepEqual(await providers.notification.sendTemplate(input), { reference: accepted.provider_reference });
    await assert.rejects(providers.notification.sendTemplate(input), /only one OTP submission/);
    assert.equal(calls, 1);
  }
});

test("live claim never reports acceptance for failed, unbound or unacknowledged diagnostics and cannot retry", async () => {
  const responses = [
    () => Response.json(accepted, { status: 201 }), () => Response.json(accepted, { status: 500 }),
    () => Response.json({ ...accepted, status: "UNKNOWN" }), () => Response.json({ ...accepted, status: "FAILED" }),
    () => Response.json({ ...accepted, provider_reference: null }), () => Response.json({ ...accepted, provider_reference: " " }),
    () => Response.json({ ...accepted, provider_reference: 123 }), () => Response.json({ ...accepted, id: job.id }),
    () => Response.json({ ...accepted, kind: "OTP" }), () => new Response("invalid JSON"),
    () => { throw new Error("transport detail that must not be exposed"); },
  ];
  for (const response of responses) {
    let calls = 0;
    const providers = await createLiveWhatsAppTransport(job, options(async () => { calls++; return response(); }));
    await assert.rejects(providers.notification.sendTemplate(input), error => !error.message.includes("detail that must not be exposed"));
    await assert.rejects(providers.notification.sendTemplate(input), /only one OTP submission/);
    assert.equal(calls, 1);
  }
  await assert.rejects(createLiveWhatsAppTransport(job, { ...options(), readSecret: async () => { throw Error("private path"); } }), /Cannot read private cron secret file/);
  await assert.rejects(createLiveWhatsAppTransport(job, { ...options(), readSecret: async () => "short" }), /Invalid private cron secret/);
});

test("manual worker environment is restored after success and failure", async () => {
  const keys = ["REAL_TRANSACTIONS_ENABLED", "VERCEL_ENV", "NOTIFICATION_PROVIDER", "EMAIL_PROVIDER"];
  const before = keys.map(key => process.env[key]);
  for (const fail of [false, true]) {
    const run = withLiveWhatsAppWorker(async () => {
      assert.equal(process.env.REAL_TRANSACTIONS_ENABLED, "true");
      assert.equal(process.env.VERCEL_ENV, "production");
      assert.equal(process.env.NOTIFICATION_PROVIDER, "dikontak");
      assert.equal(process.env.EMAIL_PROVIDER, "disabled");
      if (fail) throw Error("fixture failure");
      return "fixture success";
    });
    if (fail) await assert.rejects(run, /fixture failure/);
    else assert.equal(await run, "fixture success");
    assert.deepEqual(keys.map(key => process.env[key]), before);
  }
});
