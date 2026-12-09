import assert from "node:assert/strict";
import test from "node:test";
import { diagnosticInput, diagnosticMessage } from "../lib/diagnostic-policy.ts";

const id = "128ef05c-604d-4a95-b617-15a8fb44b3b6";
test("workflow diagnostics restrict channel, destinations and OTP input", () => {
  for (const kind of ["ORDER", "RESEND", "DONATION", "LIVESTREAM", "CALLBACK"]) {
    assert.equal(diagnosticInput.safeParse({ diagnostic: "WHATSAPP", kind, id }).success, true);
    assert.equal(diagnosticInput.safeParse({ diagnostic: "EMAIL", kind, id }).success, false);
  }
  assert.equal(diagnosticInput.safeParse({ diagnostic: "WHATSAPP", kind: "CLAIM_OTP", id, code: "123456" }).success, true);
  for (const input of [
    { diagnostic: "WHATSAPP", kind: "CLAIM_OTP", id },
    { diagnostic: "WHATSAPP", kind: "OTP", id, code: "123456" },
    { diagnostic: "WHATSAPP", kind: "ORDER", id, recipient: "unapproved" },
    { diagnostic: "WHATSAPP", kind: "CLAIM_OTP", id, code: "12345" },
    { diagnostic: "WHATSAPP", kind: "CALLBACK", id, code: "123456" },
    { diagnostic: "WHATSAPP", kind: "CALLBACK", id, recipient: "unapproved" },
  ]) assert.equal(diagnosticInput.safeParse(input).success, false);
});

test("utility diagnostics carry explicit test references and public non-entitling links", () => {
  const origin = "https://example.test";
  for (const kind of ["ORDER", "RESEND", "DONATION", "LIVESTREAM", "CALLBACK"]) {
    const message = diagnosticMessage({ diagnostic: "WHATSAPP", id, kind }, origin, "654321");
    assert.ok(message.variables[0].startsWith("PENGUJIAN"));
    assert.ok(message.variables.slice(1).every(value => value.startsWith(origin + "/") && !value.includes("token=")));
  }
  const otp = diagnosticMessage({ diagnostic: "WHATSAPP", id, kind: "CLAIM_OTP", code: "123456" }, origin, "654321");
  assert.deepEqual(otp.variables, ["123456", "5"]);
});

test("callback diagnostic uses the test-only order template without granting ticket access", () => {
  const input = diagnosticInput.parse({ diagnostic: "WHATSAPP", kind: "CALLBACK", id });
  assert.deepEqual(diagnosticMessage(input, "https://example.test", "654321"), {
    template: "symphony_order_delivery",
    variables: [`PENGUJIAN-${id}`, "https://example.test/claim-ticket", "https://example.test/livestream"],
  });
});
