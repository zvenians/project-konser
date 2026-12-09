import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { assertIntegrationEnvironment } from "./s3-test-server.mjs";

const recipient = "+6287810933977";
const diagnosticUrl = "https://symphonyoffaith.online/api/cron/delivery";

export async function createLiveWhatsAppTransport(job, { env = process.env, transport = fetch, readSecret = readFile } = {}) {
  const { database } = assertIntegrationEnvironment(env);
  assert.equal(database.pathname, "/sof_operations_test");
  assert.equal(env.CONFIRM_LIVE_WHATSAPP_TEST, "AUTHORIZED_TEST_RECIPIENT");
  assert.equal(job.recipient, recipient);
  assert.equal(job.channel, "WHATSAPP");
  assert.equal(job.kind, "TICKET_OTP");
  assert.equal(job.status, "PENDING");
  assert.equal(job.attempts, 0);
  assert.ok(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(job.id), "Expected a bound job UUID");
  assert.ok(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(job.dispatch_key), "Expected a bound dispatch UUID");
  const code = job.payload?.code;
  assert.ok(typeof code === "string" && /^\d{6}$/.test(code), "Expected the queued six-digit OTP");
  assert.ok(env.LIVE_TEST_CRON_SECRET_FILE, "LIVE_TEST_CRON_SECRET_FILE is required");
  let secret;
  try { secret = (await readSecret(env.LIVE_TEST_CRON_SECRET_FILE, "utf8")).trim(); }
  catch { throw new Error("Cannot read private cron secret file"); }
  assert.ok(secret.length >= 32 && !/\s/.test(secret), "Invalid private cron secret");
  let attempted = false;
  const forbidden = async () => { throw new Error("Only the bound WhatsApp claim OTP is allowed"); };
  return {
    notification: {
      mode: "production",
      async sendTemplate(input) {
        assert.equal(input.recipient, recipient);
        assert.equal(input.reference, job.dispatch_key);
        assert.equal(input.template, "symphony_otp");
        assert.ok(Array.isArray(input.variables) && input.variables.length === 2
          && input.variables[0] === code && input.variables[1] === "5", "OTP must match the queued claim");
        assert.equal(attempted, false, "Live test permits only one OTP submission, including failed requests");
        attempted = true;
        let response;
        try {
          response = await transport(diagnosticUrl, {
            method: "POST", redirect: "error", signal: AbortSignal.timeout(60_000),
            headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
            body: JSON.stringify({ diagnostic: "WHATSAPP", kind: "CLAIM_OTP", id: job.dispatch_key, code }),
          });
        } catch { throw new Error("Claim diagnostic transport failed; reconcile before another live test"); }
        assert.equal(response.status, 200, "Claim diagnostic did not return HTTP 200");
        let result;
        try { result = await response.json(); }
        catch { throw new Error("Invalid claim diagnostic response"); }
        assert.ok(result?.id === job.dispatch_key && result.kind === "CLAIM_OTP", "Diagnostic must match the bound claim");
        assert.ok(result.status === "SENT" || result.status === "DELIVERED", "Provider has not accepted the claim OTP");
        assert.ok(typeof result.provider_reference === "string" && result.provider_reference.trim().length > 0
          && result.provider_reference.length <= 500, "Provider acknowledgement reference is required");
        return { reference: result.provider_reference };
      },
      sendDocument: forbidden,
    },
    email: { mode: "disabled", send: forbidden },
  };
}

export async function withLiveWhatsAppWorker(run) {
  const overrides = { REAL_TRANSACTIONS_ENABLED: "true", VERCEL_ENV: "production", NOTIFICATION_PROVIDER: "dikontak", EMAIL_PROVIDER: "disabled" };
  const previous = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, overrides);
    return await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export async function processLiveWhatsAppClaim(job) {
  const providers = await createLiveWhatsAppTransport(job);
  const require = createRequire(import.meta.url);
  const nextModules = Object.fromEntries(["next/headers", "next/server"].map(name => [name, pathToFileURL(require.resolve(name)).href]));
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
    if (specifier.startsWith("@/")) return nextResolve(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
    if (nextModules[specifier]) return nextResolve(nextModules[specifier], context);
    return nextResolve(specifier, context);
  } });
  try {
    return await withLiveWhatsAppWorker(async () => {
      const { processDeliveryJobs } = await import("../lib/delivery-worker.ts");
      const { db } = await import("../lib/db.ts");
      try {
        const result = await processDeliveryJobs(1, { jobId: job.id }, providers);
        assert.equal(result.processed, 1, "The bound claim OTP was not accepted");
        return result;
      } finally { await db().end(); }
    });
  } finally { hooks.deregister(); }
}
