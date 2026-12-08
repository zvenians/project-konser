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

test("Dikontak Authentication keeps the six-digit code in the documented OTP button", async () => {
  let sent;
  const providers = createProviderRegistry({ ...environment, NOTIFICATION_PROVIDER: "dikontak",
    DIKONTAK_API_BASE_URL: "https://dikontak.com/api/v3", DIKONTAK_API_TOKEN: "test-only", DIKONTAK_TEMPLATE_OTP: "symphony_otp", DIKONTAK_OTP_CODE_LOCATION: "button" }, async (_url, init) => {
    sent = JSON.parse(init.body);
    return Response.json({ status: true, data: { message_id: "test-message" } });
  });
  await providers.notification.sendTemplate({ recipient: "6281200000000", reference: "test-otp", template: "symphony_otp", variables: ["123456", "5"] });
  assert.equal(Object.hasOwn(sent, "body"), false);
  assert.deepEqual(sent.buttons, [{ index: 0, type: "otp", code: "123456" }]);
  await assert.rejects(providers.notification.sendTemplate({ recipient: "6281200000000", template: "symphony_otp", variables: ["invalid"] }), /OTP/);
});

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
