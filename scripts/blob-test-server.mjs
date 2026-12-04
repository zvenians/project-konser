import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";

const port = Number(process.env.BLOB_TEST_PORT ?? "3198");
assert(Number.isInteger(port) && port > 1024 && port <= 65535);
assert.notEqual(process.env.VERCEL_ENV, "production");
assert.notEqual(process.env.REAL_TRANSACTIONS_ENABLED, "true");
const origin = "http://127.0.0.1:" + port;
const files = new Map();
const maxBody = 16_000_000;

async function readBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxBody) throw new Error("Test object too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function reply(response, code, body) {
  response.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
}

createServer(async (request, response) => {
  if (request.headers.authorization !== "Bearer vercel_blob_rw_sofmock_test_only") {
    return reply(response, 401, { error: "Loopback test token required" });
  }
  try {
    const url = new URL(request.url, origin);
    if (request.method === "PUT" && url.pathname === "/") {
      const name = url.searchParams.get("pathname");
      if (!name || files.size >= 150) return reply(response, 400, { error: "Invalid test object" });
      const data = await readBody(request);
      const pathname = randomUUID() + "/" + name;
      const type = request.headers["x-content-type"] ?? request.headers["content-type"] ?? "application/octet-stream";
      const key = "/" + pathname.split("/").map(encodeURIComponent).join("/");
      files.set(key, { data, type });
      return reply(response, 200, {
        url: origin + key,
        downloadUrl: origin + key + "?download=1",
        pathname,
        contentType: type,
        contentDisposition: "attachment",
      });
    }
    if (request.method === "GET") {
      const file = files.get(url.pathname);
      if (!file) return reply(response, 404, { error: "Test object not found" });
      return response.writeHead(200, { "content-type": file.type, "content-length": file.data.length }).end(file.data);
    }
    if (request.method === "POST" && url.pathname === "/delete") {
      const body = JSON.parse((await readBody(request)).toString("utf8"));
      for (const key of body.urls ?? []) {
        const object = new URL(key);
        if (object.origin === origin) files.delete(object.pathname);
      }
      return reply(response, 200, {});
    }
    return reply(response, 405, { error: "Unsupported test request" });
  } catch {
    return reply(response, 400, { error: "Invalid test request" });
  }
}).listen(port, "127.0.0.1", () => console.log("Isolated Blob mock listening on " + origin));
