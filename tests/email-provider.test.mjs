import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createPrivateStorage } from "../lib/private-storage.ts";
import { z } from "zod";
import { createHash } from "node:crypto";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
const { createProviderRegistry, ProviderSendError } = await import("../lib/providers.ts");
const environment = {
  REAL_TRANSACTIONS_ENABLED: "true", VERCEL_ENV: "production", DEMO_MODE: "false",
  EMAIL_PROVIDER: "brevo", BREVO_API_KEY: "test-only", BREVO_SENDER_EMAIL: "tickets@example.test",
};

async function loadServer(file, imports, extra = "") {
  const source = await readFile(new URL(`../${file}`, import.meta.url), "utf8");
  const output = ts.transpileModule(source + extra, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const loaded = { exports: {} };
  runInNewContext(output, {
    module: loaded, exports: loaded.exports, Buffer, Response, URL,
    process: { env: { NEXT_PUBLIC_APP_URL: "https://delivery.example.test" } },
    require(name) {
      if (name === "server-only") return {};
      if (name in imports) return imports[name];
      throw new Error(`Unexpected worker import: ${name}`);
    },
  });
  return loaded.exports;
}

async function ticketMessage({ objects, read, channel = "EMAIL" }) {
  const orderId = "11111111-1111-4111-8111-111111111111";
  const token = "a".repeat(43);
  const minted = [], reads = [];
  const sql = async (strings, ...values) => {
    const query = strings.join("?");
    if (query.includes("FROM orders")) {
      assert.deepEqual(values, [orderId]);
      assert.match(query, /status='CONFIRMED' AND is_demo=false/);
      return [{ id: orderId, buyer_name: "Buyer" }];
    }
    if (query.includes("FROM ticket_inventory")) {
      assert.deepEqual(values, [orderId]);
      assert.match(query, /t\.status='SOLD' AND t\.is_demo=false/);
      return objects;
    }
    if (query.includes("FROM stream_entitlements")) return [];
    throw new Error(`Unexpected SQL: ${query}`);
  };
  const worker = await loadServer("lib/delivery-worker.ts", {
    "@/lib/private-storage": { openPrivateObject: async (...args) => { reads.push(args); return read(...args); } },
    "@/lib/db": { db: () => sql },
    "@/lib/download-tokens": { createTicketDownloadToken: async (...args) => { minted.push(args); return token; } },
    "@/lib/donation-receipts": {},
    "@/lib/providers": { productionProviders: {}, ProviderSendError, realTransactionsEnabled: () => true },
    "@/lib/brevo-quota": {},
  }, "\nexport { prepareMessage };");
  const message = await worker.prepareMessage({ order_id: orderId, channel, kind: "ORDER_FULFILLMENT" }, false);
  assert.deepEqual(minted, [[orderId, undefined, 1440]]);
  const link = new URL(message.variables[1]);
  assert.equal(link.origin, "https://delivery.example.test");
  assert.equal(link.pathname, `/tickets/delivery/${orderId}`);
  assert.equal(link.searchParams.get("token"), token);
  assert.ok(message.html.includes(link.href));
  assert.doesNotMatch(JSON.stringify(message), /r2:|cloudflarestorage|vercel-storage|X-Amz-/);
  return { message, reads };
}

test("R2 ticket bytes reach Brevo attachments unchanged through the private storage adapter", async () => {
  const bytes = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from([0, 255, 128, 13, 10]), Buffer.from("%%EOF")]);
  const key = "r2:tickets/order/original.pdf";
  const storageReads = [];
  const storage = createPrivateStorage({
    env: { STORAGE_PROVIDER: "r2", R2_ACCOUNT_ID: "a".repeat(32), R2_BUCKET_NAME: "test-private", R2_ACCESS_KEY_ID: "test-key", R2_SECRET_ACCESS_KEY: "test-secret" },
    client: { async send(command) {
      assert.equal(command.constructor.name, "GetObjectCommand");
      storageReads.push(command.input);
      return { ContentLength: bytes.length, ContentType: "application/pdf", Body: {
        transformToWebStream: () => new ReadableStream({ start(controller) {
          controller.enqueue(Uint8Array.from(bytes.subarray(0, 7)));
          controller.enqueue(Uint8Array.from(bytes.subarray(7)));
          controller.close();
        } }),
      } };
    } },
    legacyGet: async () => { throw new Error("Legacy Blob read forbidden"); },
  });
  const { message, reads } = await ticketMessage({
    objects: [{ file_key: key, name: "original.pdf" }], read: storage.openPrivateObject,
  });
  assert.deepEqual(reads, [[key]]);
  assert.deepEqual(storageReads, [{ Bucket: "test-private", Key: "tickets/order/original.pdf" }]);
  let body;
  const providers = createProviderRegistry(environment, async (_url, init) => {
    body = JSON.parse(init.body);
    return Response.json({ messageId: "mock-r2-email" });
  });
  await providers.email.send({ recipient: "buyer@example.test", subject: message.subject, html: message.html, attachments: message.attachments });
  assert.equal(body.attachment[0].name, "original.pdf");
  assert.deepEqual(Buffer.from(body.attachment[0].content, "base64"), bytes);
});

test("unavailable or oversized private PDFs retain token-protected app fallback without empty email attachments", async () => {
  for (const mode of ["missing", "read-error", "stream-error", "oversized", "actual-oversized"]) {
    let cancelled = false;
    const { message } = await ticketMessage({
      objects: [{ file_key: "r2:tickets/private.pdf", name: "ticket.pdf" }],
      read: async () => {
        if (mode === "missing") return null;
        if (mode === "read-error") throw new Error("secret storage URL");
        return { size: mode === "oversized" ? 7_000_001 : 1, stream: new ReadableStream({
          start(controller) {
            if (mode === "stream-error") controller.error(new Error("storage stream interrupted"));
            else { controller.enqueue(new Uint8Array(mode === "actual-oversized" ? 7_000_001 : 1)); controller.close(); }
          },
          cancel() { cancelled = true; },
        }) };
      },
    });
    assert.equal(message.attachments.length, 0, mode);
    if (mode === "oversized") assert.equal(cancelled, true);
    const providers = createProviderRegistry(environment, async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(Object.hasOwn(body, "attachment"), false, mode);
      assert.match(body.htmlContent, /https:\/\/delivery\.example\.test\/tickets\/delivery\/.*\?token=/);
      return Response.json({ messageId: "mock-fallback" });
    });
    await providers.email.send({ recipient: "buyer@example.test", subject: message.subject, html: message.html, attachments: message.attachments });
  }
});

test("WhatsApp uses the authenticated app link without reading private object bytes", async () => {
  const { message, reads } = await ticketMessage({
    objects: [{ file_key: "r2:tickets/private.pdf", name: "ticket.pdf" }], channel: "WHATSAPP",
    read: async () => { throw new Error("WhatsApp must not open storage"); },
  });
  assert.equal(reads.length, 0);
  assert.equal(message.attachments.length, 0);
});

test("private fallback page rejects missing, expired, used and other-order tokens before loading tickets", async () => {
  const orderId = "11111111-1111-4111-8111-111111111111";
  const ticketId = "22222222-2222-4222-8222-222222222222";
  const token = "a".repeat(43);
  const tokenDigest = (value) => createHash("sha256").update(value).digest("hex");
  for (const scenario of ["valid", "missing", "malformed", "expired", "used", "other-order", "unknown", "cancelled"]) {
    let detailReads = 0;
    const sql = async (strings, ...values) => {
      const query = strings.join("?");
      if (query.includes("FROM ticket_download_tokens")) {
        assert.match(query, /order_id=\? AND \(ticket_id IS NULL OR ticket_id=\?\)/);
        assert.match(query, /used_at IS NULL AND expires_at>now\(\)/);
        assert.deepEqual(values, [tokenDigest(token), orderId, null]);
        return ["valid", "cancelled"].includes(scenario) ? [{ allowed: 1 }] : [];
      }
      if (query.includes("FROM orders")) {
        assert.match(query, /status='CONFIRMED' AND is_demo=false/);
        return scenario === "cancelled" ? [] : [{ id: orderId }];
      }
      if (query.includes("FROM ticket_inventory")) { detailReads++; return [{ id: ticketId, name: "Gold" }]; }
      throw new Error(`Unexpected SQL: ${query}`);
    };
    const tokens = await loadServer("lib/download-tokens.ts", {
      "@/lib/db": { db: () => sql }, "@/lib/guest": { tokenDigest },
    });
    const jsx = (type, props) => ({ type, props });
    const page = await loadServer("app/tickets/delivery/[id]/page.tsx", {
      "next/link": { default: "a" },
      "next/navigation": { notFound() { throw new Error("NOT_FOUND"); } },
      "react/jsx-runtime": { jsx, jsxs: jsx }, zod: { z },
      "@/lib/db": { db: () => sql }, "@/lib/demo-config": { demoModeEnabled: () => false },
      "@/lib/download-tokens": tokens, "@/lib/i18n": { getLocale: async () => "en" },
    });
    const render = () => page.default({ params: Promise.resolve({ id: orderId }), searchParams: Promise.resolve({
      token: scenario === "missing" ? undefined : scenario === "malformed" ? "bad" : token,
    }) });
    if (scenario !== "valid") {
      await assert.rejects(render(), /NOT_FOUND/, scenario);
      assert.equal(detailReads, 0, scenario);
    } else {
      const tree = await render();
      assert.equal(detailReads, 1);
      assert.ok(JSON.stringify(tree).includes(`/api/tickets/${ticketId}?token=${token}`));
      assert.doesNotMatch(JSON.stringify(tree), /r2:|cloudflarestorage|vercel-storage/);
    }
  }
});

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
