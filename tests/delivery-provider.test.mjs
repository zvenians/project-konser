import * as scheduleModule from "../lib/schedule.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

async function worker({ sql, reserve, clock, providers }) {
  const output = ts.transpileModule(
    (await readFile(
      new URL("../lib/delivery-worker.ts", import.meta.url),
      "utf8",
    )) + "\nexport { processJob };",
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    },
  ).outputText;
  const loaded = { exports: {} };
  class ProviderError extends Error {
    uncertain = false;
  }
  sql.begin = async (run) => run(sql);
  runInNewContext(output, {
    module: loaded,
    exports: loaded.exports,
    Buffer,
    Response,
    URL,
    Error,
    Date: class extends Date {
      static now() {
        return clock.now;
      }
    },
    process: {
      env: {
        EMAIL_PROVIDER: "brevo",
        NOTIFICATION_PROVIDER: "dikontak",
        BREVO_API_KEY: "fixture",
        BREVO_SENDER_EMAIL: "test@example.test",
        NEXT_PUBLIC_APP_URL: "https://example.test",
      },
    },
    require(name) {
      const imports = {
        "@/lib/event-content": {
          eventOrganizer: "Gereja Advent Firdaus Tanah Karo",
        },
        "server-only": {},
        "@/lib/private-storage": {},
        "@/lib/db": { db: () => sql },
        "@/lib/download-tokens": {},
        "@/lib/donation-receipts": {},
        "@/lib/providers": {
          productionProviders: providers,
          ProviderSendError: ProviderError,
          realTransactionsEnabled: () => true,
        },
        "@/lib/brevo-quota": { reserveBrevoAttempt: reserve },
        "@/lib/delivery-events": { replayDeliveryEvents: async () => [] },
        "@/lib/stream-access-codes": { issueStreamAccessCode: async () => {}, streamCodeSecret: () => "test-secret" },
        "@/lib/schedule": scheduleModule,
      "@/lib/stream-access-code-crypto": { decryptStreamAccessCode: () => "123456" },
      };
      if (name in imports) return imports[name];
      throw Error(`Unexpected import ${name}`);
    },
  });
  return { ...loaded.exports, ProviderError };
}

test("email accepted before an acknowledgement failure stays UNKNOWN and drops its OTP", async () => {
  const clock = {now: 1_800_000_000_000};
  let submissions = 0, recovery;
  const providers = { email: { send: async () => {
    submissions++;
    return {reference:"accepted-fixture"};
  }}};
  const sql = async (strings,...values) => {
    const query = strings.join("?");
    if (query.includes("SELECT id FROM delivery_jobs")) return [{id:"job"}];
    if (query.includes("RETURNING provider_reference")) throw Error("private diagnostic");
    if (values.includes("UNKNOWN")) recovery = {query, values};
    return [];
  };
  const loaded = await worker({sql,clock,providers,reserve:async()=>null});
  const result = await loaded.processJob({
    id:"job",kind:"TICKET_OTP",channel:"EMAIL",payload:{code:"123456"},
    created_at:new Date(clock.now),dispatch_key:"dispatch",attempt_lease:"lease",
  },providers,clock.now+45_000);
  assert.equal(result,false);
  assert.equal(submissions,1);
  assert.equal(recovery.values[0],"UNKNOWN");
  assert.ok(recovery.values.includes("accepted-fixture"));
  assert.doesNotMatch(JSON.stringify(recovery.values),/private diagnostic|123456/);
  assert.match(recovery.query,/payload=CASE WHEN .* THEN '\{\}'/);
});

test("OTP expiring while waiting for quota is erased without submitting to either provider", async () => {
  const clock = { now: 1_800_000_000_000 };
  const calls = [],
    sends = [];
  const sql = async (strings, ...values) => {
    const query = strings.join("?");
    calls.push({ query, values });
    return query.includes("SELECT id FROM delivery_jobs")
      ? [{ id: "job" }]
      : [];
  };
  const providers = {
    email: { send: async () => sends.push("EMAIL") },
    notification: { sendTemplate: async () => sends.push("WHATSAPP") },
  };
  const loaded = await worker({
    sql,
    clock,
    providers,
    reserve: async () => {
      clock.now += 3000;
      return null;
    },
  });
  const expiresAt = new Date(clock.now + 2000).toISOString();
  assert.equal(
    await loaded.processJob(
      {
        id: "job",
        kind: "LIVESTREAM_OTP",
        channel: "EMAIL",
        payload: { code: "123456", expiresAt },
        created_at: new Date(clock.now),
        dispatch_key: "dispatch",
        attempt_lease: "lease",
      },
      providers,
      clock.now + 45_000,
    ),
    false,
  );
  assert.equal(sends.length, 0);
  assert.ok(
    calls.some(
      ({ query }) =>
        query.includes("payload='{}'") &&
        query.includes("Kode OTP kedaluwarsa."),
    ),
  );
  assert.ok(
    calls.every(({ query }) => !query.includes("submission_started_at=now()")),
  );
});

test("email failure does not prevent independent WhatsApp acceptance or change ticket issuance", async () => {
  const clock = { now: 1_800_000_000_000 };
  const queries = [],
    sends = [];
  let picked = false,
    loaded;
  const jobs = ["EMAIL", "WHATSAPP"].map((channel) => ({
    id: channel,
    order_id: "order",
    channel,
    kind: "ORDER_FULFILLMENT",
    payload: {},
    dispatch_key: channel,
    attempt_lease: channel,
    created_at: new Date(clock.now),
  }));
  const sql = async (strings, ...values) => {
    const query = strings.join("?");
    queries.push({ query, values });
    if (query.includes("WITH picked AS")) {
      if (picked) return [];
      picked = true;
      return jobs;
    }
    if (query.includes("SELECT id FROM delivery_jobs"))
      return [{ id: values[0] }];
    if (query.includes("SELECT id,buyer_name FROM orders"))
      return [{ id: "order", buyer_name: "Buyer" }];
    if (query.includes("FROM ticket_inventory")) return [];
    if (query.includes("FROM stream_entitlements")) return [{ active: true }];
    if (query.includes("FROM stream_access_codes")) return [{ code_encrypted: "fixture" }];
    return [];
  };
  const providers = {
    email: {
      send: async () => {
        sends.push("EMAIL");
        throw new loaded.ProviderError("Brevo HTTP 422");
      },
    },
    notification: {
      sendTemplate: async (message) => {
        assert.doesNotMatch(JSON.stringify(message),/123456/)
        sends.push("WHATSAPP");
        return { reference: "wa-accepted" };
      },
    },
  };
  loaded = await worker({ sql, clock, providers, reserve: async () => null });
  const result = await loaded.processDeliveryJobs(2, {}, providers);
  assert.equal(result.processed, 1);
  assert.deepEqual(sends.sort(), ["EMAIL", "WHATSAPP"]);
  assert.ok(
    queries.some(
      ({ query, values }) =>
        query.includes("status=CASE WHEN status='PROCESSING' THEN 'SENT'") &&
        values.includes("wa-accepted"),
    ),
  );
  assert.ok(
    queries.some(
      ({ query, values }) =>
        query.includes("last_error=") && values.includes("PERMANENT"),
    ),
  );
  assert.ok(
    queries.every(
      ({ query }) =>
        !/THEN 'DELIVERED'|UPDATE orders|UPDATE ticket_inventory|UPDATE stream_entitlements/.test(
          query,
        ),
    ),
  );
});

test("provider acceptance preserves early authenticated webhook delivery status", async () => {
  const clock = { now: 1_800_000_000_000 },
    calls = [];
  const sql = async (strings, ...values) => {
    const query = strings.join("?");
    calls.push({ query, values });
    return query.includes("SELECT id FROM delivery_jobs")
      ? [{ id: "job" }]
      : [];
  };
  const providers = {
    email: { send: async () => ({ reference: "email-accepted" }) },
  };
  const loaded = await worker({
    sql,
    clock,
    providers,
    reserve: async () => null,
  });
  assert.equal(
    await loaded.processJob(
      {
        id: "job",
        kind: "TICKET_OTP",
        channel: "EMAIL",
        payload: {
          code: "123456",
          expiresAt: new Date(clock.now + 60_000).toISOString(),
        },
        created_at: new Date(clock.now),
        dispatch_key: "dispatch",
        attempt_lease: "lease",
      },
      providers,
      clock.now + 45_000,
    ),
    true,
  );
  const accepted = calls.find(({ query }) =>
    query.includes("provider_reference=coalesce(provider_reference"),
  );
  assert.match(
    accepted.query,
    /status=CASE WHEN status='PROCESSING' THEN 'SENT' ELSE status END/,
  );
  assert.match(
    accepted.query,
    /status IN \('SENT','DELIVERED','READ','UNKNOWN','FAILED'\)/,
  );
});
