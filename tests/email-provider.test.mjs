import * as scheduleModule from "../lib/schedule.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createPrivateStorage } from "../lib/private-storage.ts";
import { z } from "zod";
import { createHash } from "node:crypto";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only")
      return { url: "data:text/javascript,export {}", shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { createProviderRegistry, ProviderSendError } =
  await import("../lib/providers.ts");
const environment = {
  REAL_TRANSACTIONS_ENABLED: "true",
  VERCEL_ENV: "production",
  DEMO_MODE: "false",
  EMAIL_PROVIDER: "brevo",
  BREVO_API_KEY: "test-only",
  BREVO_SENDER_EMAIL: "tickets@example.test",
};

test("explicit WABA Shared mode fills body/button codes and requires provider acknowledgement", async () => {
  const env = {
    ...environment,
    NOTIFICATION_PROVIDER: "dikontak",
    DIKONTAK_API_BASE_URL: "https://dikontak.com/api/v3",
    DIKONTAK_API_TOKEN: "fixture",
    DIKONTAK_TEMPLATE_OTP: "1137693435928995",
    DIKONTAK_API_MODE: "structured",
    DIKONTAK_OTP_API_MODE: "shared",
    DIKONTAK_OTP_CODE_LOCATION: "body_and_button",
  };
  let calls = 0;
  const provider = createProviderRegistry(env, async (url, init) => {
    calls++;
    assert.equal(url, "https://dikontak.com/api/v3/waba-shared/message");
    assert.deepEqual(JSON.parse(init.body), {
      template_id: env.DIKONTAK_TEMPLATE_OTP,
      phone: "6281200000000",
      variables: ["123456", "123456"],
    });
    return Response.json({ status: true, message_id: "shared-accepted" });
  });
  assert.deepEqual(
    await provider.notification.sendTemplate({
      recipient: "+6281200000000",
      template: "symphony_otp",
      variables: ["123456", "5"],
    }),
    { reference: "shared-accepted" },
  );
  assert.equal(calls, 1);
  const rejected = createProviderRegistry(env, async () =>
    Response.json({ status: true }),
  );
  await assert.rejects(
    rejected.notification.sendTemplate({
      recipient: "6281200000000",
      template: "symphony_otp",
      variables: ["123456"],
    }),
    ProviderSendError,
  );
});

async function loadServer(file, imports, extra = "") {
  const source = await readFile(new URL(`../${file}`, import.meta.url), "utf8");
  const output = ts.transpileModule(source + extra, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const loaded = { exports: {} };
  runInNewContext(output, {
    module: loaded,
    exports: loaded.exports,
    Buffer,
    Response,
    URL,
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
  const minted = [],
    reads = [];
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
  const worker = await loadServer(
    "lib/delivery-worker.ts",
    {
      "@/lib/event-content": {
        eventOrganizer: "Gereja Advent Firdaus Tanah Karo",
      },
      "@/lib/private-storage": {
        openPrivateObject: async (...args) => {
          reads.push(args);
          return read(...args);
        },
      },
      "@/lib/db": { db: () => sql },
      "@/lib/download-tokens": {
        createTicketDownloadToken: async (...args) => {
          minted.push(args);
          return token;
        },
      },
      "@/lib/donation-receipts": {},
      "@/lib/providers": {
        productionProviders: {},
        ProviderSendError,
        realTransactionsEnabled: () => true,
      },
      "@/lib/brevo-quota": {},
      "@/lib/delivery-events": {},
      "@/lib/stream-access-codes": {},
      "@/lib/schedule": scheduleModule,
      "@/lib/stream-access-code-crypto": {},
    },
    "\nexport { prepareMessage };",
  );
  const message = await worker.prepareMessage(
    { order_id: orderId, channel, kind: "ORDER_FULFILLMENT" },
    false,
  );
  assert.deepEqual(minted, [[orderId, undefined, 1440]]);
  const link = new URL(message.variables[1]);
  assert.equal(link.origin, "https://delivery.example.test");
  assert.equal(link.pathname, `/tickets/delivery/${orderId}`);
  assert.equal(link.searchParams.get("token"), token);
  assert.ok(message.html.includes(link.href));
  assert.doesNotMatch(
    JSON.stringify(message),
    /r2:|cloudflarestorage|vercel-storage|X-Amz-/,
  );
  return { message, reads };
}

test("R2 ticket bytes reach Brevo attachments unchanged through the private storage adapter", async () => {
  const bytes = Buffer.concat([
    Buffer.from("%PDF-1.7\n"),
    Buffer.from([0, 255, 128, 13, 10]),
    Buffer.from("%%EOF"),
  ]);
  const key = "r2:tickets/order/original.pdf";
  const storageReads = [];
  const storage = createPrivateStorage({
    env: {
      STORAGE_PROVIDER: "r2",
      R2_ACCOUNT_ID: "a".repeat(32),
      R2_BUCKET_NAME: "test-private",
      R2_ACCESS_KEY_ID: "test-key",
      R2_SECRET_ACCESS_KEY: "test-secret",
    },
    client: {
      async send(command) {
        assert.equal(command.constructor.name, "GetObjectCommand");
        storageReads.push(command.input);
        return {
          ContentLength: bytes.length,
          ContentType: "application/pdf",
          Body: {
            transformToWebStream: () =>
              new ReadableStream({
                start(controller) {
                  controller.enqueue(Uint8Array.from(bytes.subarray(0, 7)));
                  controller.enqueue(Uint8Array.from(bytes.subarray(7)));
                  controller.close();
                },
              }),
          },
        };
      },
    },
    legacyGet: async () => {
      throw new Error("Legacy Blob read forbidden");
    },
  });
  const { message, reads } = await ticketMessage({
    objects: [{ file_key: key, name: "original.pdf" }],
    read: storage.openPrivateObject,
  });
  assert.deepEqual(reads, [[key]]);
  assert.deepEqual(storageReads, [
    { Bucket: "test-private", Key: "tickets/order/original.pdf" },
  ]);
  let body;
  const providers = createProviderRegistry(environment, async (_url, init) => {
    body = JSON.parse(init.body);
    return Response.json({ messageId: "mock-r2-email" });
  });
  await providers.email.send({
    recipient: "buyer@example.test",
    subject: message.subject,
    html: message.html,
    attachments: message.attachments,
  });
  assert.equal(body.attachment[0].name, "original.pdf");
  assert.deepEqual(Buffer.from(body.attachment[0].content, "base64"), bytes);
});

test("unavailable or oversized private PDFs retain token-protected app fallback without empty email attachments", async () => {
  for (const mode of [
    "missing",
    "read-error",
    "stream-error",
    "oversized",
    "actual-oversized",
  ]) {
    let cancelled = false;
    const { message } = await ticketMessage({
      objects: [{ file_key: "r2:tickets/private.pdf", name: "ticket.pdf" }],
      read: async () => {
        if (mode === "missing") return null;
        if (mode === "read-error") throw new Error("secret storage URL");
        return {
          size: mode === "oversized" ? 7_000_001 : 1,
          stream: new ReadableStream({
            start(controller) {
              if (mode === "stream-error")
                controller.error(new Error("storage stream interrupted"));
              else {
                controller.enqueue(
                  new Uint8Array(mode === "actual-oversized" ? 7_000_001 : 1),
                );
                controller.close();
              }
            },
            cancel() {
              cancelled = true;
            },
          }),
        };
      },
    });
    assert.equal(message.attachments.length, 0, mode);
    if (mode === "oversized") assert.equal(cancelled, true);
    const providers = createProviderRegistry(
      environment,
      async (_url, init) => {
        const body = JSON.parse(init.body);
        assert.equal(Object.hasOwn(body, "attachment"), false, mode);
        assert.match(
          body.htmlContent,
          /https:\/\/delivery\.example\.test\/tickets\/delivery\/.*\?token=/,
        );
        return Response.json({ messageId: "mock-fallback" });
      },
    );
    await providers.email.send({
      recipient: "buyer@example.test",
      subject: message.subject,
      html: message.html,
      attachments: message.attachments,
    });
  }
});

test("WhatsApp uses the authenticated app link without reading private object bytes", async () => {
  const { message, reads } = await ticketMessage({
    objects: [{ file_key: "r2:tickets/private.pdf", name: "ticket.pdf" }],
    channel: "WHATSAPP",
    read: async () => {
      throw new Error("WhatsApp must not open storage");
    },
  });
  assert.equal(reads.length, 0);
  assert.equal(message.attachments.length, 0);
});

test("private fallback page rejects missing, expired, used and other-order tokens before loading tickets", async () => {
  const orderId = "11111111-1111-4111-8111-111111111111";
  const ticketId = "22222222-2222-4222-8222-222222222222";
  const token = "a".repeat(43);
  const tokenDigest = (value) =>
    createHash("sha256").update(value).digest("hex");
  for (const scenario of [
    "valid",
    "missing",
    "malformed",
    "expired",
    "used",
    "other-order",
    "unknown",
    "cancelled",
  ]) {
    let detailReads = 0;
    const sql = async (strings, ...values) => {
      const query = strings.join("?");
      if (query.includes("FROM ticket_download_tokens")) {
        assert.match(
          query,
          /order_id=\? AND \(ticket_id IS NULL OR ticket_id=\?\)/,
        );
        assert.match(query, /used_at IS NULL AND expires_at>now\(\)/);
        assert.deepEqual(values, [tokenDigest(token), orderId, null]);
        return ["valid", "cancelled"].includes(scenario)
          ? [{ allowed: 1 }]
          : [];
      }
      if (query.includes("FROM orders")) {
        assert.match(query, /status='CONFIRMED' AND is_demo=false/);
        return scenario === "cancelled" ? [] : [{ id: orderId }];
      }
      if (query.includes("FROM ticket_inventory")) {
        detailReads++;
        return [{ id: ticketId, name: "Gold" }];
      }
      throw new Error(`Unexpected SQL: ${query}`);
    };
    const tokens = await loadServer("lib/download-tokens.ts", {
      "@/lib/db": { db: () => sql },
      "@/lib/guest": { tokenDigest },
    });
    const jsx = (type, props) => ({ type, props });
    const page = await loadServer("app/tickets/delivery/[id]/page.tsx", {
      "next/link": { default: "a" },
      "next/navigation": {
        notFound() {
          throw new Error("NOT_FOUND");
        },
      },
      "react/jsx-runtime": { jsx, jsxs: jsx },
      zod: { z },
      "@/lib/db": { db: () => sql },
      "@/lib/demo-config": { demoModeEnabled: () => false },
      "@/lib/download-tokens": tokens,
      "@/lib/schedule": await import("../lib/schedule.ts"),
      "@/lib/i18n": { getLocale: async () => "en" },
    });
    const render = () =>
      page.default({
        params: Promise.resolve({ id: orderId }),
        searchParams: Promise.resolve({
          token:
            scenario === "missing"
              ? undefined
              : scenario === "malformed"
                ? "bad"
                : token,
        }),
      });
    if (scenario !== "valid") {
      await assert.rejects(render(), /NOT_FOUND/, scenario);
      assert.equal(detailReads, 0, scenario);
    } else {
      const tree = await render();
      assert.equal(detailReads, 1);
      assert.ok(
        JSON.stringify(tree).includes(
          `/api/tickets/${ticketId}?token=${token}`,
        ),
      );
      assert.doesNotMatch(
        JSON.stringify(tree),
        /r2:|cloudflarestorage|vercel-storage/,
      );
    }
  }
});

test("Dikontak Authentication keeps the six-digit code in the documented OTP button", async () => {
  let sent;
  const providers = createProviderRegistry(
    {
      ...environment,
      NOTIFICATION_PROVIDER: "dikontak",
      DIKONTAK_API_BASE_URL: "https://dikontak.com/api/v3",
      DIKONTAK_API_TOKEN: "test-only",
      DIKONTAK_TEMPLATE_OTP: "symphony_otp",
      DIKONTAK_OTP_CODE_LOCATION: "button",
    },
    async (_url, init) => {
      sent = JSON.parse(init.body);
      return Response.json({
        status: true,
        data: { message_id: "test-message" },
      });
    },
  );
  await providers.notification.sendTemplate({
    recipient: "6281200000000",
    reference: "test-otp",
    template: "symphony_otp",
    variables: ["123456", "5"],
  });
  assert.equal(Object.hasOwn(sent, "body"), false);
  assert.deepEqual(sent.buttons, [{ index: 0, type: "otp", code: "123456" }]);
  await assert.rejects(
    providers.notification.sendTemplate({
      recipient: "6281200000000",
      template: "symphony_otp",
      variables: ["invalid"],
    }),
    /OTP/,
  );
});

test("Brevo omits absent and empty attachments for OTP and private-link fallback", async () => {
  const bodies = [];
  const providers = createProviderRegistry(environment, async (url, init) => {
    assert.equal(url, "https://api.brevo.com/v3/smtp/email");
    bodies.push(JSON.parse(init.body));
    return Response.json({ messageId: "accepted-test" });
  });
  for (const attachments of [undefined, []]) {
    await providers.email.send({
      recipient: "buyer@example.test",
      subject: "Private ticket link",
      html: "<p>Link</p>",
      attachments,
    });
  }
  for (const body of bodies)
    assert.equal(Object.hasOwn(body, "attachment"), false);
});

test("Brevo preserves PDF attachments and rejects unconfirmed submissions", async () => {
  const file = {
    name: "ticket.pdf",
    content: Buffer.from("%PDF-test").toString("base64"),
  };
  const providers = createProviderRegistry(environment, async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body).attachment, [file]);
    return Response.json({}, { status: 400 });
  });
  await assert.rejects(
    providers.email.send({
      recipient: "buyer@example.test",
      subject: "Ticket",
      html: "<p>Ticket</p>",
      attachments: [file],
    }),
    ProviderSendError,
  );
});

test("provider acceptance requires a bounded nonblank string message ID", async () => {
  for (const reference of [
    null,
    123,
    {},
    [],
    true,
    "",
    "   ",
    "a".repeat(501),
  ]) {
    for (const provider of ["brevo", "resend", "meta"]) {
      const registry = createProviderRegistry(
        {
          ...environment,
          EMAIL_PROVIDER: provider,
          RESEND_API_KEY: "test-only",
          RESEND_FROM: "tickets@example.test",
          NOTIFICATION_PROVIDER: "meta",
          WHATSAPP_ACCESS_TOKEN: "test-only",
          WHATSAPP_PHONE_NUMBER_ID: "test-id",
        },
        async () =>
          Response.json(
            provider === "brevo"
              ? { messageId: reference }
              : provider === "resend"
                ? { id: reference }
                : { messages: [{ id: reference }] },
          ),
      );
      const send =
        provider === "meta"
          ? registry.notification.sendTemplate({
              recipient: "6281200000000",
              template: "test",
              variables: [],
            })
          : registry.email.send({
              recipient: "buyer@example.test",
              subject: "Test",
              html: "Test",
            });
      await assert.rejects(
        send,
        (error) => error instanceof ProviderSendError && error.uncertain,
        provider,
      );
    }
  }
});

test("Dikontak utility template IDs preserve parameter order and OTP mismatch is a definite rejection", async () => {
  const definitions = {
    symphony_order_delivery: [
      "DIKONTAK_TEMPLATE_ORDER",
      ["REF", "https://example.test/private", "-"],
    ],
    symphony_ticket_resend: [
      "DIKONTAK_TEMPLATE_RESEND",
      ["REF", "https://example.test/private"],
    ],
    symphony_livestream: [
      "DIKONTAK_TEMPLATE_LIVESTREAM",
      ["REF", "https://example.test/livestream"],
    ],
    symphony_donation: [
      "DIKONTAK_TEMPLATE_DONATION",
      ["Rp100.000", "https://example.test/receipt"],
    ],
  };
  for (const [template, [variable, variables]] of Object.entries(definitions)) {
    let body;
    const registry = createProviderRegistry(
      {
        ...environment,
        NOTIFICATION_PROVIDER: "dikontak",
        DIKONTAK_API_BASE_URL: "https://dikontak.com/api/v3",
        DIKONTAK_API_TOKEN: "test-only",
        [variable]: "1137693435928995",
      },
      async (_url, init) => {
        body = JSON.parse(init.body);
        return Response.json({
          status: true,
          data: { message_id: "accepted" },
        });
      },
    );
    assert.equal(
      (
        await registry.notification.sendTemplate({
          recipient: "+6281200000000",
          template,
          variables,
        })
      ).reference,
      "accepted",
    );
    assert.deepEqual(body.template, { id: "1137693435928995" });
    assert.deepEqual(body.body.variables, variables);
  }
  let calls = 0;
  const registry = createProviderRegistry(
    {
      ...environment,
      NOTIFICATION_PROVIDER: "dikontak",
      DIKONTAK_API_BASE_URL: "https://dikontak.com/api/v3",
      DIKONTAK_API_TOKEN: "test-only",
      DIKONTAK_TEMPLATE_OTP: "symphony_otp",
    },
    async (_url, init) => {
      calls++;
      assert.deepEqual(JSON.parse(init.body).body.variables, ["123456"]);
      return Response.json(
        {
          status: false,
          error: {
            code: "template_variable_mismatch",
            message: "body.variables expects 0 value(s), got 1.",
          },
        },
        { status: 422 },
      );
    },
  );
  await assert.rejects(
    registry.notification.sendTemplate({
      recipient: "6281200000000",
      template: "symphony_otp",
      variables: ["123456", "5"],
    }),
    (error) =>
      error instanceof ProviderSendError &&
      !error.uncertain &&
      /Expected 0 variables, received 1/.test(error.message),
  );
  assert.equal(calls, 1, "Do not automatically retry with an empty OTP body");
});
