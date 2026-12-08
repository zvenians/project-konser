import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { z } from "zod";
import { ticketArchive } from "../lib/ticket-archive.ts";

const id = "11111111-1111-4111-8111-111111111111";
const bytes = Uint8Array.from([37, 80, 68, 70, 45, 0, 255, 128]);
const ticket = {
  id,
  order_id: id,
  user_id: "owner",
  file_key: "r2:original.pdf",
  original_name: "original.pdf",
  is_demo: false,
};
const params = { params: Promise.resolve({ id }) };
const request = () => new Request(`https://example.test/api/tickets/${id}`);

async function loadRoute(path, options = {}) {
  const state = { opened: 0, queries: 0, signals: [] };
  const rows = options.rows ?? [[ticket], [ticket]];
  const dependencies = {
    "next/server": { NextResponse: Response },
    zod: { z },
    "@/lib/auth": {
      currentUser: async () => (options.denied ? null : { id: "owner" }),
      requireFinance: async () => {
        if (options.denied) throw new Error("denied");
      },
    },
    "@/lib/db": {
      db: () => async () => {
        state.queries++;
        if (options.dbError) throw new Error("database credentials");
        return rows.shift() ?? [];
      },
    },
    "@/lib/demo-config": { demoModeEnabled: () => false },
    "@/lib/guest": {
      currentClaim: async () => null,
      guestOrderTokenHash: async () => null,
      tokenDigest: () => "hash",
    },
    "@/lib/order-access": { guestOwnsTicket: async () => false },
    "@/lib/buyer-order": {
      guestAccessMatches: () => false,
      orderAccessHash: () => null,
      orderAccessToken: () => undefined,
    },
    "@/lib/download-tokens": { verifyTicketDownloadToken: async () => false },
    "@/lib/ticket-pdf": {
      openTicketPdf: async (_ticket, signal) => {
        state.opened++;
        state.signals.push(signal);
        if (options.open) return options.open(signal, state.opened);
        if (options.storageError) throw new Error("secret bucket endpoint");
        return options.missing ? null : new Blob([bytes]).stream();
      },
      downloadHeaders: (type) => ({
        "Content-Type": type,
        "Cache-Control": "private, no-store",
      }),
      ticketDownloadName: () => "original.pdf",
      archiveTicketName: (_ticket, index) => `${index + 1}-original.pdf`,
    },
    "@/lib/ticket-archive": { ticketArchive },
    "@/lib/private-storage": {
      openPrivateObject: async (_key, signal) => {
        state.opened++;
        state.signals.push(signal);
        if (options.storageError) throw new Error("secret bucket endpoint");
        return options.missing
          ? null
          : {
              stream: new Blob([bytes]).stream(),
              size: bytes.length,
              contentType: "image/png",
            };
      },
    },
  };
  const loaded = { exports: {} };
  const code = ts.transpileModule(
    await readFile(new URL(path, import.meta.url), "utf8"),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    },
  ).outputText;
  runInNewContext(code, {
    module: loaded,
    exports: loaded.exports,
    Response,
    Request,
    URL,
    AbortSignal: options.timeoutSignal
      ? {
          any: (signals) => AbortSignal.any(signals),
          timeout: (ms) => {
            assert.equal(ms, 120_000);
            return options.timeoutSignal;
          },
        }
      : AbortSignal,
    AbortController,
    ReadableStream,
    Error,
    require(name) {
      if (dependencies[name]) return dependencies[name];
      throw new Error(`Unexpected import ${name}`);
    },
  });
  return { GET: loaded.exports.GET, state };
}

test("ticket download keeps denied/missing references private and makes storage outages retryable", async () => {
  for (const [options, expected] of [
    [{ denied: true }, 404],
    [{ missing: true }, 404],
    [{ storageError: true }, 503],
  ]) {
    const { GET, state } = await loadRoute(
      "../app/api/tickets/[id]/route.ts",
      options,
    );
    const response = await GET(request(), params);
    assert.equal(response.status, expected);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    if (expected === 503)
      assert.equal(response.headers.get("retry-after"), "5");
    assert.doesNotMatch(await response.text(), /secret|bucket|endpoint/);
    if (options.denied) assert.equal(state.opened, 0);
  }
  const { GET, state } = await loadRoute("../app/api/tickets/[id]/route.ts");
  const req = request();
  const response = await GET(req, params);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
  assert.equal(state.signals[0], req.signal);
});

test("proof route distinguishes role denial, invalid ID, missing proof and backend failure", async () => {
  const proof = {
    receipt_file_key: "r2:proof.png",
    receipt_name: "proof.png",
    receipt_mime: "image/png",
  };
  for (const [options, expected] of [
    [{ denied: true }, 403],
    [{ dbError: true }, 503],
    [{ rows: [[]] }, 404],
    [{ missing: true }, 404],
    [{ storageError: true }, 503],
  ]) {
    const { GET, state } = await loadRoute(
      "../app/api/admin/payment-proofs/[id]/route.ts",
      { rows: [[proof]], ...options },
    );
    const response = await GET(request(), params);
    assert.equal(response.status, expected);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    if (expected === 503)
      assert.equal(response.headers.get("retry-after"), "5");
    if (options.denied) {
      assert.equal(state.queries, 0);
      assert.equal(state.opened, 0);
    }
    assert.doesNotMatch(await response.text(), /secret|credentials|bucket/);
  }
  const invalid = await loadRoute(
    "../app/api/admin/payment-proofs/[id]/route.ts",
  );
  assert.equal(
    (
      await invalid.GET(request(), {
        params: Promise.resolve({ id: "invalid" }),
      })
    ).status,
    404,
  );
  assert.equal(invalid.state.queries, 0);
  const { GET } = await loadRoute(
    "../app/api/admin/payment-proofs/[id]/route.ts",
    { rows: [[proof]] },
  );
  const response = await GET(request(), params);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
});

test("ZIP opens its first object before returning 200 and preserves authorization denials", async () => {
  for (const [options, expected] of [
    [{ denied: true }, 404],
    [{ missing: true }, 404],
    [{ storageError: true }, 503],
  ]) {
    const { GET, state } = await loadRoute(
      "../app/api/tickets/order/[id]/route.ts",
      options,
    );
    const response = await GET(request(), params);
    assert.equal(response.status, expected);
    if (expected === 503)
      assert.equal(response.headers.get("retry-after"), "5");
    if (options.denied) assert.equal(state.opened, 0);
  }
  const { GET } = await loadRoute("../app/api/tickets/order/[id]/route.ts");
  const response = await GET(request(), params);
  const archive = Buffer.from(await response.arrayBuffer());
  assert.equal(archive.readUInt32LE(0), 0x04034b50);
  const start = 30 + archive.readUInt16LE(26);
  assert.deepEqual(
    archive.subarray(start, start + bytes.length),
    Buffer.from(bytes),
  );
  assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);
});

test(
  "ZIP cancellation aborts a pending source read without hanging",
  { timeout: 2000 },
  async () => {
    let cancelled = false;
    const { GET, state } = await loadRoute(
      "../app/api/tickets/order/[id]/route.ts",
      {
        open: async (signal) =>
          new ReadableStream({
            start(controller) {
              signal.addEventListener(
                "abort",
                () => controller.error(new Error("aborted")),
                { once: true },
              );
            },
            cancel() {
              cancelled = true;
            },
          }),
      },
    );
    const response = await GET(request(), params);
    const reader = response.body.getReader();
    await reader.read(); // ZIP header
    const pending = reader.read();
    await reader.cancel();
    await pending;
    assert.equal(state.signals[0].aborted, true);
    // The signal may error the source before its cancel hook; either stops the read.
    assert.ok(cancelled || state.signals[0].aborted);
  },
);

test("a later ZIP object failure errors the stream without emitting a valid partial archive", async () => {
  const { GET } = await loadRoute("../app/api/tickets/order/[id]/route.ts", {
    rows: [[ticket], [ticket, { ...ticket, id: "other" }]],
    open: async (_signal, count) => {
      if (count === 2) throw new Error("secret storage detail");
      return new Blob([bytes]).stream();
    },
  });
  const response = await GET(request(), params);
  assert.equal(response.status, 200);
  await assert.rejects(response.arrayBuffer(), /Unduhan tiket terputus/);
});

test(
  "ZIP transfer deadline aborts an idle body and stops streaming",
  { timeout: 2000 },
  async () => {
    const timeout = new AbortController();
    const { GET, state } = await loadRoute(
      "../app/api/tickets/order/[id]/route.ts",
      {
        timeoutSignal: timeout.signal,
        open: async (signal) =>
          new ReadableStream({
            start(controller) {
              signal.addEventListener(
                "abort",
                () => controller.error(new Error("deadline")),
                { once: true },
              );
            },
          }),
      },
    );
    const response = await GET(request(), params);
    const reader = response.body.getReader();
    await reader.read();
    const pending = reader.read();
    timeout.abort(new DOMException("Transfer timeout", "TimeoutError"));
    await assert.rejects(pending, /Unduhan tiket terputus/);
    assert.equal(state.signals[0].aborted, true);
  },
);
