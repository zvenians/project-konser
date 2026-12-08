import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { S3Client } from "@aws-sdk/client-s3";
import {
  createPrivateStorage,
  PrivateStorageError,
  storageConfigured,
} from "../lib/private-storage.ts";

const env = {
  STORAGE_PROVIDER: "r2",
  R2_ACCOUNT_ID: "a".repeat(32),
  R2_BUCKET_NAME: "private-test",
  R2_ACCESS_KEY_ID: "synthetic-access",
  R2_SECRET_ACCESS_KEY: "synthetic-secret",
};
const bytes = new TextEncoder().encode("private PDF fixture");

test("upload failures expose safe conflict, timeout and transient retry classifications", async () => {
  for (const [error, code, retryable] of [
    [
      Object.assign(new Error("secret request"), {
        name: "PreconditionFailed",
        $metadata: { httpStatusCode: 412 },
      }),
      "CONFLICT",
      false,
    ],
    [
      Object.assign(new Error("secret request"), { name: "TimeoutError" }),
      "TIMEOUT",
      true,
    ],
    [
      Object.assign(new Error("secret request"), {
        $metadata: { httpStatusCode: 503 },
      }),
      "UNAVAILABLE",
      true,
    ],
    [
      Object.assign(new Error("secret request"), { code: "ECONNRESET" }),
      "UNAVAILABLE",
      true,
    ],
    [
      Object.assign(new Error("secret request"), {
        name: "AccessDenied",
        $metadata: { httpStatusCode: 403 },
      }),
      "UNAVAILABLE",
      false,
    ],
  ]) {
    await assert.rejects(
      fixture(error).putPrivateObject("ticket.pdf", bytes, {
        contentType: "application/pdf",
      }),
      (failure) => {
        assert.ok(failure instanceof PrivateStorageError);
        assert.equal(failure.code, code);
        assert.equal(failure.retryable, retryable);
        assert.doesNotMatch(failure.message, /secret/);
        return true;
      },
    );
  }
});

test("upload body is a private snapshot so retries cannot diverge from SHA-256 metadata", async () => {
  const source = bytes.slice();
  const storage = createPrivateStorage({
    env,
    client: {
      send: async (command) => {
        source.fill(0);
        assert.deepEqual(command.input.Body, bytes);
        assert.equal(
          command.input.Metadata.sha256,
          createHash("sha256").update(command.input.Body).digest("hex"),
        );
        assert.equal(command.input.IfNoneMatch, "*");
        return {};
      },
    },
  });
  await storage.putPrivateObject("ticket.pdf", source, {
    contentType: "application/pdf",
  });
});
function fixture(result = {}) {
  const calls = [];
  let legacyCalls = 0;
  const storage = createPrivateStorage({
    env,
    client: {
      send: async (command, options) => {
        calls.push({ command, options });
        if (result instanceof Error) throw result;
        return result;
      },
    },
    legacyGet: async () => {
      legacyCalls++;
      throw new Error("Legacy must not be called");
    },
  });
  return { ...storage, calls, legacyCalls: () => legacyCalls };
}
function object(body = bytes, metadata = {}) {
  return {
    Body: { transformToWebStream: () => Readable.toWeb(Readable.from([body])) },
    ContentLength: body.length,
    ContentType: "application/pdf",
    ...metadata,
  };
}

test("configuration requires dedicated R2 credentials, account and bucket; Blob alone cannot enable writes", () => {
  assert.equal(storageConfigured(env), true);
  assert.equal(storageConfigured({ ...env, STORAGE_PROVIDER: "blob" }), false);
  assert.equal(
    storageConfigured({ BLOB_READ_WRITE_TOKEN: "synthetic" }),
    false,
  );
  for (const field of Object.keys(env))
    assert.equal(storageConfigured({ ...env, [field]: "" }), false);
  for (const bucket of [
    "../bucket",
    "https://example.test",
    "UPPER",
    "a",
    "abc/path",
  ])
    assert.equal(storageConfigured({ ...env, R2_BUCKET_NAME: bucket }), false);
  assert.equal(
    storageConfigured({ ...env, R2_ACCOUNT_ID: "evil.example/" }),
    false,
  );
});

test("Preview requires an explicit separate bucket and never falls back to production storage", async () => {
  const preview = { ...env, VERCEL_ENV: "preview" };
  for (const bucket of [undefined, "", env.R2_BUCKET_NAME, "../invalid"]) {
    const config = { ...preview, R2_PREVIEW_BUCKET_NAME: bucket };
    assert.equal(storageConfigured(config), false);
    let calls = 0;
    const storage = createPrivateStorage({ env: config, client: { send: async () => { calls++; return {}; } } });
    await assert.rejects(storage.putPrivateObject("proof.png", bytes, { contentType: "image/png" }));
    await assert.rejects(storage.openPrivateObject("r2:proof.png"));
    await assert.rejects(storage.deletePrivateObject("r2:proof.png"));
    assert.equal(calls, 0);
  }
  const config = { ...preview, R2_PREVIEW_BUCKET_NAME: "preview-only" };
  assert.equal(storageConfigured(config), true);
  const buckets = [];
  const storage = createPrivateStorage({ env: config, client: { send: async command => {
    buckets.push(command.input.Bucket);
    return object();
  } } });
  await storage.putPrivateObject("proof.png", bytes, { contentType: "image/png" });
  const opened = await storage.openPrivateObject("r2:proof.png");
  await opened.stream.cancel();
  await storage.deletePrivateObject("r2:proof.png");
  assert.deepEqual(buckets, ["preview-only", "preview-only", "preview-only"]);
  const production = createPrivateStorage({ env: { ...config, VERCEL_ENV: "production" }, client: { send: async command => {
    assert.equal(command.input.Bucket, env.R2_BUCKET_NAME);
    return {};
  } } });
  await production.putPrivateObject("proof.png", bytes, { contentType: "image/png" });
});

test("test endpoint override requires loopback, explicit disabled transactions and test or preview mode", () => {
  const local = {
    ...env,
    R2_TEST_ENDPOINT: "http://127.0.0.1:3199",
    REAL_TRANSACTIONS_ENABLED: "false",
    NODE_ENV: "test",
  };
  assert.equal(storageConfigured(local), true);
  assert.equal(
    storageConfigured({
      ...local,
      NODE_ENV: "production",
      VERCEL_ENV: "preview",
    }),
    true,
  );
  for (const change of [
    { VERCEL_ENV: "production" },
    { REAL_TRANSACTIONS_ENABLED: "true" },
    { REAL_TRANSACTIONS_ENABLED: undefined },
    { NODE_ENV: "production" },
    { R2_TEST_ENDPOINT: "https://example.test" },
    { R2_TEST_ENDPOINT: "http://127.0.0.1.evil.test" },
    { R2_TEST_ENDPOINT: "http://user:secret@localhost" },
    { R2_TEST_ENDPOINT: "http://localhost/path" },
    { R2_TEST_ENDPOINT: "http://localhost/?query=1" },
    { R2_TEST_ENDPOINT: "http://localhost/#fragment" },
  ])
    assert.equal(storageConfigured({ ...local, ...change }), false);
});

test("writes produce explicit R2 references and send private Standard objects with bounded operations", async () => {
  const storage = fixture();
  assert.deepEqual(
    await storage.putPrivateObject("tickets/one.pdf", bytes, {
      contentType: "application/pdf",
    }),
    { key: "r2:tickets/one.pdf" },
  );
  assert.deepEqual(
    await storage.putPrivateObject("r2:tickets/two.pdf", new Blob([bytes]), {
      contentType: "application/pdf",
    }),
    { key: "r2:tickets/two.pdf" },
  );
  const { command, options } = storage.calls[0];
  assert.equal(command.constructor.name, "PutObjectCommand");
  assert.deepEqual(command.input, {
    Bucket: env.R2_BUCKET_NAME,
    Key: "tickets/one.pdf",
    Body: bytes,
    ContentLength: bytes.length,
    ContentType: "application/pdf",
    CacheControl: "private, no-store",
    StorageClass: "STANDARD",
    IfNoneMatch: "*",
    Metadata: { sha256: createHash("sha256").update(bytes).digest("hex") },
  });
  assert.ok(options.abortSignal instanceof AbortSignal);
  assert.equal(command.input.ACL, undefined);
  assert.equal(storage.legacyCalls(), 0);
});

test("unsafe keys and header injection fail before storage calls", async () => {
  const storage = fixture();
  for (const key of [
    "",
    "/root",
    "a//b",
    "a/../b",
    "a/./b",
    "a\\b",
    "https://example.test/a",
    "r2:",
    "r2:r2:a",
    "a%2fb",
    "a?b",
    "a#b",
    "a\0b",
    " a",
    "a/",
    "x".repeat(1025),
  ]) {
    await assert.rejects(
      storage.putPrivateObject(key, bytes, { contentType: "application/pdf" }),
    );
  }
  await assert.rejects(
    storage.putPrivateObject("a.pdf", bytes, {
      contentType: "application/pdf\r\nx-injected: yes",
    }),
  );
  await assert.rejects(
    storage.putPrivateObject("a.pdf", new Uint8Array(64 * 1024 * 1024 + 1), {
      contentType: "application/pdf",
    }),
    /upload limit/,
  );
  assert.equal(storage.calls.length, 0);
});

test("reads preserve metadata and stream exact bytes without buffering in the adapter", async () => {
  const storage = fixture(object());
  const opened = await storage.openPrivateObject("r2:tickets/one.pdf");
  assert.equal(opened.size, bytes.length);
  assert.equal(opened.contentType, "application/pdf");
  assert.deepEqual(
    new Uint8Array(await new Response(opened.stream).arrayBuffer()),
    bytes,
  );
  assert.equal(storage.calls[0].command.constructor.name, "GetObjectCommand");
  assert.equal(storage.calls[0].command.input.Key, "tickets/one.pdf");
  assert.equal(storage.legacyCalls(), 0);
});

test("only missing R2 keys return null; permission, network, and missing bucket errors never fall back", async () => {
  const missing = fixture(
    Object.assign(new Error("missing"), { name: "NoSuchKey" }),
  );
  assert.equal(await missing.openPrivateObject("r2:a.pdf"), null);
  for (const name of [
    "AccessDenied",
    "NoSuchBucket",
    "TimeoutError",
    "InternalError",
    "PreconditionFailed",
  ]) {
    const storage = fixture(
      Object.assign(new Error("private credential detail"), { name }),
    );
    await assert.rejects(storage.openPrivateObject("r2:a.pdf"), {
      name: "PrivateStorageError",
      message: "Private storage read failed",
    });
    await assert.rejects(
      storage.putPrivateObject("a.pdf", bytes, {
        contentType: "application/pdf",
      }),
      /upload failed/,
    );
    await assert.rejects(
      storage.deletePrivateObject("r2:a.pdf"),
      /delete failed/,
    );
    assert.equal(storage.legacyCalls(), 0);
  }
});

test("legacy reads default disabled even when Blob credentials exist", async () => {
  let reads = 0;
  const storage = createPrivateStorage({
    env: { ...env, BLOB_READ_WRITE_TOKEN: "synthetic" },
    legacyGet: async () => {
      reads++;
      return null;
    },
  });
  await assert.rejects(
    storage.openPrivateObject("old/ticket.pdf"),
    /Legacy Blob reads are disabled/,
  );
  assert.equal(reads, 0);
});

test("legacy reads are explicit read-only references and accept only Blob URL hosts or safe paths", async () => {
  const calls = [];
  const storage = createPrivateStorage({
    env: { ALLOW_LEGACY_BLOB_READS: "true" },
    legacyGet: async (key, options) => {
      calls.push({ key, options });
      return {
        statusCode: 200,
        stream: new Blob([bytes]).stream(),
        blob: { size: bytes.length, contentType: "application/pdf" },
      };
    },
  });
  for (const key of [
    "old/ticket.pdf",
    "https://store.private.blob.vercel-storage.com/old/ticket.pdf",
  ]) {
    const opened = await storage.openPrivateObject(key);
    assert.deepEqual(
      new Uint8Array(await new Response(opened.stream).arrayBuffer()),
      bytes,
    );
    await assert.rejects(storage.deletePrivateObject(key), /Only R2/);
  }
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ options }) => options.access === "private"));
  for (const key of [
    "https://store.public.blob.vercel-storage.com/a.pdf",
    "https://evil.example/a.pdf",
    "http://127.0.0.1/a.pdf",
    "https://store.private.blob.vercel-storage.com.evil.test/a",
    "https://user@store.private.blob.vercel-storage.com/a",
    "https://store.private.blob.vercel-storage.com/a?token=secret",
  ]) {
    await assert.rejects(storage.openPrivateObject(key));
  }
  assert.equal(calls.length, 2);
  await assert.rejects(
    storage.openPrivateObject("r2:old/ticket.pdf"),
    /read failed/,
  );
  assert.equal(calls.length, 2);
});

test("deletes target only the configured R2 bucket and unprefix the path", async () => {
  const storage = fixture();
  await storage.deletePrivateObject("r2:proofs/one.png");
  assert.equal(
    storage.calls[0].command.constructor.name,
    "DeleteObjectCommand",
  );
  assert.deepEqual(storage.calls[0].command.input, {
    Bucket: env.R2_BUCKET_NAME,
    Key: "proofs/one.png",
  });
  await assert.rejects(
    storage.deletePrivateObject("proofs/one.png"),
    /Only R2/,
  );
  assert.equal(storage.calls.length, 1);
});

test("stream failure and incorrect sizes reject incomplete downloads", async () => {
  for (const metadata of [
    { ContentLength: bytes.length + 1 },
    { ContentLength: bytes.length - 1 },
  ]) {
    const opened = await fixture(object(bytes, metadata)).openPrivateObject(
      "r2:a.pdf",
    );
    await assert.rejects(
      new Response(opened.stream).arrayBuffer(),
      /stream failed/,
    );
  }
  for (const ContentLength of [undefined, -1, NaN]) {
    await assert.rejects(
      fixture(object(bytes, { ContentLength })).openPrivateObject("r2:a.pdf"),
      /read failed/,
    );
  }
});

test("caller abort and consumer cancellation reach the underlying streaming body", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  const storage = fixture({
    Body: { transformToWebStream: () => body },
    ContentLength: 10,
  });
  const controller = new AbortController();
  const opened = await storage.openPrivateObject("r2:a.pdf", controller.signal);
  const reading = opened.stream.getReader().read();
  controller.abort();
  await assert.rejects(reading, { name: "AbortError" });
  assert.equal(cancelled, true);
  const preAborted = fixture();
  await assert.rejects(
    preAborted.openPrivateObject("r2:a.pdf", controller.signal),
    { name: "AbortError" },
  );
  assert.equal(preAborted.calls.length, 0);
  let consumerCancelled = false;
  const other = await fixture({
    Body: {
      transformToWebStream: () =>
        new ReadableStream({
          cancel() {
            consumerCancelled = true;
          },
        }),
    },
    ContentLength: 10,
  }).openPrivateObject("r2:b.pdf");
  await other.stream.cancel();
  assert.equal(consumerCancelled, true);
});

test("default SDK configuration uses account endpoint, auto region, three attempts and required-only checksums", async (t) => {
  const spy = t.mock.method(
    S3Client.prototype,
    "send",
    async function (command, options) {
      assert.equal(
        (await this.config.endpoint()).hostname,
        `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      );
      assert.equal(await this.config.region(), "auto");
      assert.equal(await this.config.maxAttempts(), 3);
      assert.equal(
        await this.config.requestChecksumCalculation(),
        "WHEN_REQUIRED",
      );
      assert.equal(this.config.forcePathStyle, true);
      assert.ok(options.abortSignal);
      assert.equal(command.input.IfNoneMatch, "*");
      return {};
    },
  );
  await createPrivateStorage({ env }).putPrivateObject(
    "tickets/one.pdf",
    bytes,
    { contentType: "application/pdf" },
  );
  assert.equal(spy.mock.callCount(), 1);
});

test("60-second operation deadline aborts writes and idle download bodies", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let writeAborted = false;
  const storage = createPrivateStorage({
    env,
    client: {
      send: async (_command, { abortSignal }) =>
        new Promise((_resolve, reject) => {
          abortSignal.addEventListener(
            "abort",
            () => {
              writeAborted = true;
              reject(abortSignal.reason);
            },
            { once: true },
          );
        }),
    },
  });
  const writing = assert.rejects(
    storage.putPrivateObject("tickets/one.pdf", bytes, {
      contentType: "application/pdf",
    }),
    /upload failed/,
  );
  t.mock.timers.tick(60_000);
  await writing;
  assert.equal(writeAborted, true);
  let readAborted = false;
  const opened = await fixture({
    Body: {
      transformToWebStream: () =>
        new ReadableStream({
          cancel() {
            readAborted = true;
          },
        }),
    },
    ContentLength: 10,
  }).openPrivateObject("r2:idle.pdf");
  const reading = assert.rejects(opened.stream.getReader().read(), {
    name: "TimeoutError",
  });
  t.mock.timers.tick(60_000);
  await reading;
  assert.equal(readAborted, true);
});

test("real SDK uses gated loopback endpoint, signs requests, and retries transient errors at most three times", async () => {
  let requests = 0;
  const observed = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    observed.push({
      headers: request.headers,
      path: request.url,
      bytes: Buffer.concat(chunks),
    });
    requests++;
    response.writeHead(requests < 3 ? 503 : 200, {
      "content-type": "application/xml",
    });
    response.end(
      requests < 3 ? "<Error><Code>ServiceUnavailable</Code></Error>" : "",
    );
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const storage = createPrivateStorage({
      env: {
        ...env,
        NODE_ENV: "test",
        REAL_TRANSACTIONS_ENABLED: "false",
        R2_TEST_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
      },
    });
    await storage.putPrivateObject("tickets/one.pdf", bytes, {
      contentType: "application/pdf",
    });
    assert.equal(requests, 3);
    for (const request of observed) {
      assert.equal(
        request.path,
        "/private-test/tickets/one.pdf?x-id=PutObject",
      );
      assert.match(request.headers.authorization, /\/auto\/s3\/aws4_request/);
      assert.equal(request.headers["if-none-match"], "*");
      assert.equal(
        request.headers["x-amz-meta-sha256"],
        createHash("sha256").update(bytes).digest("hex"),
      );
      assert.equal(request.headers["x-amz-storage-class"], "STANDARD");
      assert.equal(request.headers["x-amz-acl"], undefined);
      assert.deepEqual(request.bytes, Buffer.from(bytes));
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
