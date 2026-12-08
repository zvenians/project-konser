import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

// This is a disposable, in-memory test service, not a storage/authentication implementation.
export const testR2 = Object.freeze({
  STORAGE_PROVIDER: "r2",
  R2_ACCOUNT_ID: "00000000000000000000000000000000",
  R2_BUCKET_NAME: "sof-integration-test",
  R2_ACCESS_KEY_ID: "sof_test_access_key_only",
  R2_SECRET_ACCESS_KEY: "sof_test_secret_key_only",
});
const marker = "sof-in-memory-s3-v1";
const maxObjectBytes = 64 * 1024 * 1024;
const maxTotalBytes = 128 * 1024 * 1024;
function localHttp(value, label) {
  const url = new URL(value);
  assert.equal(url.protocol, "http:", `${label} must use loopback HTTP`);
  assert.equal(
    url.hostname,
    "127.0.0.1",
    `${label} must use literal 127.0.0.1`,
  );
  assert.ok(
    !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === "/",
    `${label} must be a plain loopback origin`,
  );
  return url;
}
export function assertIntegrationEnvironment(env = process.env) {
  assert.equal(
    env.NODE_ENV,
    "test",
    "Integration writes require NODE_ENV=test",
  );
  assert.notEqual(
    env.VERCEL_ENV,
    "production",
    "Production environment is forbidden",
  );
  assert.equal(
    env.REAL_TRANSACTIONS_ENABLED,
    "false",
    "Real transactions must be explicitly disabled",
  );
  assert.notEqual(
    env.DEMO_MODE,
    "true",
    "These fixtures exercise non-demo rows",
  );
  const app = localHttp(env.APP_URL, "APP_URL");
  const endpoint = localHttp(env.R2_TEST_ENDPOINT, "R2_TEST_ENDPOINT");
  assert.notEqual(
    app.origin,
    endpoint.origin,
    "Use a separate loopback storage service",
  );
  const database = new URL(env.DATABASE_URL);
  assert.ok(["postgres:", "postgresql:"].includes(database.protocol));
  assert.equal(
    database.hostname,
    "127.0.0.1",
    "Database must use literal loopback",
  );
  assert.match(
    database.pathname,
    /^\/sof_(qris|operations)_test$/,
    "Only isolated integration databases are allowed",
  );
  assert.equal(
    database.search,
    "",
    "Database connection overrides are forbidden",
  );
  for (const [key, value] of Object.entries(testR2))
    assert.equal(
      env[key],
      value,
      `${key} must use disposable test configuration`,
    );
  return { app, database, endpoint };
}
export async function assertTestStorage(endpoint) {
  const local = localHttp(String(endpoint), "R2_TEST_ENDPOINT");
  const response = await fetch(new URL("/__sof_s3_test__", local), {
    headers: { "x-sof-test-auth": testR2.R2_SECRET_ACCESS_KEY },
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200, "Expected the isolated S3 emulator");
  const info = await response.json();
  assert.equal(info.service, marker);
  assert.equal(info.bucket, testR2.R2_BUCKET_NAME);
}
export async function restrictBrowserNetwork(context) {
  // Install before creating any pages; redirects and third-party subresources stay local.
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1")
      return route.abort("blockedbyclient");
    const headers = route.request().headers();
    // Chromium emits Origin:null for no-referrer form POSTs. Keep this local test
    // request on its actual origin so Next can validate the server action host.
    if (route.request().method() === "POST" && headers.origin === "null") {
      return route.continue({ headers: { ...headers, origin: url.origin } });
    }
    return route.continue();
  });
}
function xmlError(response, status, code, message) {
  response.writeHead(status, {
    "content-type": "application/xml",
    "cache-control": "private, no-store",
  });
  response.end(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message><RequestId>isolated-test</RequestId></Error>`,
  );
}
export async function startS3TestServer({ port = 0 } = {}) {
  assert.ok(Number.isInteger(port) && port >= 0 && port <= 65535);
  assert.notEqual(process.env.VERCEL_ENV, "production");
  assert.notEqual(process.env.REAL_TRANSACTIONS_ENABLED, "true");
  const objects = new Map();
  let totalBytes = 0;
  const server = createServer(async (request, response) => {
    try {
      if (request.url === "/__sof_s3_test__") {
        if (
          request.method !== "GET" ||
          request.headers["x-sof-test-auth"] !== testR2.R2_SECRET_ACCESS_KEY
        )
          return xmlError(
            response,
            403,
            "AccessDenied",
            "Test authentication required",
          );
        response.writeHead(200, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        return response.end(
          JSON.stringify({ service: marker, bucket: testR2.R2_BUCKET_NAME }),
        );
      }
      const authorization = request.headers.authorization ?? "";
      // Require header-signed SDK access. Presigned URLs and anonymous reads stay private.
      if (
        !authorization.startsWith(
          `AWS4-HMAC-SHA256 Credential=${testR2.R2_ACCESS_KEY_ID}/`,
        ) ||
        !/SignedHeaders=[a-z0-9;-]+/.test(authorization) ||
        !/Signature=[a-f0-9]{64}(?:,|$)/.test(authorization) ||
        !/^\d{8}T\d{6}Z$/.test(request.headers["x-amz-date"] ?? "")
      )
        return xmlError(
          response,
          403,
          "AccessDenied",
          "Header-signed test credentials required",
        );
      const url = new URL(request.url, "http://127.0.0.1");
      const prefix = `/${testR2.R2_BUCKET_NAME}/`;
      if (!url.pathname.startsWith(prefix))
        return xmlError(response, 404, "NoSuchBucket", "Test bucket not found");
      const key = decodeURIComponent(url.pathname.slice(prefix.length));
      if (
        !key ||
        key.split("/").some((part) => !part || part === "." || part === "..") ||
        /[\u0000-\u001f\\]/.test(key)
      )
        return xmlError(response, 400, "InvalidArgument", "Invalid test key");
      if ([...url.searchParams.keys()].some((key) => key !== "x-id"))
        return xmlError(
          response,
          400,
          "InvalidArgument",
          "Multipart and presigned operations are unsupported",
        );
      if (request.method === "PUT") {
        if (Number(request.headers["content-length"] ?? 0) > maxObjectBytes)
          return xmlError(
            response,
            413,
            "EntityTooLarge",
            "Test object limit exceeded",
          );
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > maxObjectBytes)
            return xmlError(
              response,
              413,
              "EntityTooLarge",
              "Test object limit exceeded",
            );
          chunks.push(chunk);
        }
        const previous = objects.get(key);
        if (
          (!previous && objects.size >= 150) ||
          totalBytes - (previous?.data.length ?? 0) + size > maxTotalBytes
        )
          return xmlError(
            response,
            507,
            "InsufficientStorage",
            "Test memory limit exceeded",
          );
        const data = Buffer.concat(chunks);
        const etag = `"${createHash("md5").update(data).digest("hex")}"`;
        const type =
          request.headers["content-type"] || "application/octet-stream";
        totalBytes += size - (previous?.data.length ?? 0);
        objects.set(key, {
          data,
          type,
          etag,
          modified: new Date().toUTCString(),
        });
        response.writeHead(200, { etag, "content-length": 0 });
        return response.end();
      }
      if (request.method === "DELETE") {
        totalBytes -= objects.get(key)?.data.length ?? 0;
        objects.delete(key);
        response.writeHead(204);
        return response.end();
      }
      if (request.method === "GET" || request.method === "HEAD") {
        const object = objects.get(key);
        if (!object)
          return xmlError(response, 404, "NoSuchKey", "Test object not found");
        response.writeHead(200, {
          "content-type": object.type,
          "content-length": object.data.length,
          etag: object.etag,
          "last-modified": object.modified,
          "cache-control": "private, no-store",
        });
        return response.end(
          request.method === "HEAD" ? undefined : object.data,
        );
      }
      return xmlError(
        response,
        405,
        "MethodNotAllowed",
        "Unsupported test operation",
      );
    } catch {
      if (!response.headersSent)
        xmlError(response, 400, "InvalidRequest", "Invalid test request");
      else response.destroy();
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
      objects.clear();
      totalBytes = 0;
    },
  };
}

async function selfTest() {
  const service = await startS3TestServer();
  const {
    S3Client,
    PutObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    DeleteObjectCommand,
  } = await import("@aws-sdk/client-s3");
  const client = new S3Client({
    endpoint: service.endpoint,
    forcePathStyle: true,
    region: "auto",
    credentials: {
      accessKeyId: testR2.R2_ACCESS_KEY_ID,
      secretAccessKey: testR2.R2_SECRET_ACCESS_KEY,
    },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    maxAttempts: 1,
  });
  const params = {
    Bucket: testR2.R2_BUCKET_NAME,
    Key: "integration/nested proof.pdf",
  };
  const bytes = Buffer.from("%PDF-1.7\noriginal private bytes\u0000");
  try {
    await assertTestStorage(service.endpoint);
    const anonymous = await fetch(
      `${service.endpoint}/${params.Bucket}/${params.Key}`,
    );
    assert.equal(anonymous.status, 403);
    assert.match(await anonymous.text(), /<Code>AccessDenied<\/Code>/);
    await client.send(
      new PutObjectCommand({
        ...params,
        Body: bytes,
        ContentType: "application/pdf",
      }),
    );
    const head = await client.send(new HeadObjectCommand(params));
    assert.equal(head.ContentLength, bytes.length);
    assert.equal(head.ContentType, "application/pdf");
    const object = await client.send(new GetObjectCommand(params));
    assert.deepEqual(
      Buffer.from(await object.Body.transformToByteArray()),
      bytes,
    );
    await client.send(new DeleteObjectCommand(params));
    await client.send(new DeleteObjectCommand(params));
    await assert.rejects(
      client.send(new GetObjectCommand(params)),
      (error) =>
        error.name === "NoSuchKey" && error.$metadata.httpStatusCode === 404,
    );
    const valid = {
      ...testR2,
      NODE_ENV: "test",
      REAL_TRANSACTIONS_ENABLED: "false",
      APP_URL: "http://127.0.0.1:3000",
      DATABASE_URL: "postgres://fixture:fixture@127.0.0.1/sof_operations_test",
      R2_TEST_ENDPOINT: service.endpoint,
    };
    assertIntegrationEnvironment(valid);
    for (const changes of [
      { NODE_ENV: "production" },
      { VERCEL_ENV: "production" },
      { REAL_TRANSACTIONS_ENABLED: "true" },
      { DATABASE_URL: "postgres://fixture:fixture@127.0.0.1/production" },
      {
        DATABASE_URL:
          "postgres://fixture:fixture@127.0.0.1/sof_operations_test?host=external.example",
      },
      { APP_URL: "https://example.com" },
      { R2_TEST_ENDPOINT: "http://example.com" },
      { R2_ACCESS_KEY_ID: "real-key" },
      { R2_BUCKET_NAME: "live-bucket" },
    ])
      assert.throws(() =>
        assertIntegrationEnvironment({ ...valid, ...changes }),
      );
    // Exercise the shared adapter against HTTP as well as the SDK directly.
    const { createPrivateStorage, storageConfigured } =
      await import("../lib/private-storage.ts");
    const storage = createPrivateStorage({ env: valid });
    assert.equal(storageConfigured(valid), true);
    const stored = await storage.putPrivateObject(
      "integration/adapter.pdf",
      bytes,
      { contentType: "application/pdf" },
    );
    assert.equal(stored.key, "r2:integration/adapter.pdf");
    const opened = await storage.openPrivateObject(stored.key);
    assert.ok(opened);
    assert.equal(opened.size, bytes.length);
    assert.equal(opened.contentType, "application/pdf");
    assert.deepEqual(
      Buffer.from(await new Response(opened.stream).arrayBuffer()),
      bytes,
    );
    await storage.deletePrivateObject(stored.key);
    assert.equal(await storage.openPrivateObject(stored.key), null);
    for (const key of [
      "integration/../escape.pdf",
      "https://example.com/file",
      "r2:",
    ]) {
      await assert.rejects(
        storage.putPrivateObject(key, bytes, {
          contentType: "application/pdf",
        }),
      );
    }
    for (const changes of [
      { VERCEL_ENV: "production" },
      { REAL_TRANSACTIONS_ENABLED: "true" },
      { R2_TEST_ENDPOINT: "https://external.example" },
    ]) {
      assert.equal(storageConfigured({ ...valid, ...changes }), false);
    }
    console.log(
      "S3 emulator passed: AWS SDK path-style PUT/GET/HEAD/DELETE, exact bytes/metadata, private 403, XML 404, idempotent deletion, unsafe environment rejection, adapter put/open/delete and unsafe endpoint rejection.",
    );
  } finally {
    client.destroy();
    await service.close();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (process.argv.includes("--self-test")) await selfTest();
  else {
    const service = await startS3TestServer({
      port: Number(process.env.S3_TEST_PORT ?? 3199),
    });
    console.log(
      `In-memory S3 test server listening on ${service.endpoint}; bucket=${testR2.R2_BUCKET_NAME}`,
    );
    const close = async () => {
      await service.close();
      process.exitCode = 0;
    };
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
  }
}
