import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
const { createProviderRegistry, ProviderSendError } = await import("../lib/providers.ts");
const environment = {
  REAL_TRANSACTIONS_ENABLED: "true", VERCEL_ENV: "production", DEMO_MODE: "false",
  EMAIL_PROVIDER: "brevo", BREVO_API_KEY: "test-only", BREVO_SENDER_EMAIL: "tickets@example.test",
};

test("Brevo omits absent and empty attachments for OTP and private-link fallback", async () => {
  const bodies = [];
  const providers = createProviderRegistry(environment, async (url, init) => {
    assert.equal(url, "https://api.brevo.com/v3/smtp/email");
    bodies.push(JSON.parse(init.body));
    return Response.json({ messageId: "accepted-test" });
  });
  for (const attachments of [undefined, []]) {
    await providers.email.send({ recipient: "buyer@example.test", subject: "Private ticket link", html: "<p>Link</p>", attachments });
  }
  for (const body of bodies) assert.equal(Object.hasOwn(body, "attachment"), false);
});

test("Brevo preserves PDF attachments and rejects unconfirmed submissions", async () => {
  const file = { name: "ticket.pdf", content: Buffer.from("%PDF-test").toString("base64") };
  const providers = createProviderRegistry(environment, async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body).attachment, [file]);
    return Response.json({}, { status: 400 });
  });
  await assert.rejects(providers.email.send({ recipient: "buyer@example.test", subject: "Ticket", html: "<p>Ticket</p>", attachments: [file] }), ProviderSendError);
});
