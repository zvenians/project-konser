import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { isDatabaseUnavailable } from "../lib/database-policy.ts";
import ts from "typescript";
import { z } from "zod";

// Execute the owned modules with explicit boundaries; never open a real DB or provider.
async function load(relativePath, dependencies = {}) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  const slot = `securityTest${load.sequence++}`;
  globalThis[slot] = dependencies;
  const code =
    `const {${Object.keys(dependencies).join(",")}} = globalThis.${slot};\n` +
    source.replace(/^import\s[\s\S]*?;\r?\n/gm, "");
  try {
    return await import(
      `data:text/javascript;base64,${Buffer.from(
        ts.transpileModule(code, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
          },
        }).outputText,
      ).toString("base64")}`
    );
  } finally {
    delete globalThis[slot];
  }
}
load.sequence = 0;

test("persistent limiter stores only an unambiguous digest and uses an atomic capped upsert", async () => {
  const calls = [];
  let rows = [{ attempts: 1 }];
  const { consumeRateLimit } = await load("../lib/security-rate-limit.ts", {
    createHash,
    db:
      () =>
      async (sql, ...values) => {
        calls.push({ sql: sql.join("?"), values });
        return rows;
      },
  });
  const input = {
    scope: "otp",
    keys: ["person@example.test", "192.0.2.1"],
    limit: 10,
    windowSeconds: 900,
  };
  assert.equal(await consumeRateLimit(input), true);
  rows = [];
  assert.equal(await consumeRateLimit(input), false);
  const [{ sql, values }] = calls;
  assert.match(values[0], /^[a-f0-9]{64}$/);
  assert.equal(values[0], calls[1].values[0]);
  assert.doesNotMatch(JSON.stringify(calls), /person@example|192\.0\.2\.1/);
  assert.match(sql, /ON CONFLICT\(key_hash\) DO UPDATE/);
  assert.match(
    sql,
    /WHERE security_rate_limits\.expires_at<=now\(\) OR security_rate_limits\.attempts</,
  );
  assert.match(sql, /ELSE security_rate_limits\.expires_at END/);
  await consumeRateLimit({ ...input, scope: "login" });
  await consumeRateLimit({ ...input, keys: ["person@example.test,192.0.2.1"] });
  assert.notEqual(calls[2].values[0], values[0]);
  assert.notEqual(calls[3].values[0], values[0]);
});

test("limiter rejects invalid bounds and propagates DB failure without allowing traffic", async () => {
  let queries = 0;
  const { consumeRateLimit } = await load("../lib/security-rate-limit.ts", {
    createHash,
    db: () => async () => {
      queries++;
      throw new Error("DB unavailable");
    },
  });
  const input = { scope: "test", keys: [], limit: 2, windowSeconds: 60 };
  for (const change of [
    { limit: 0 },
    { limit: 1.5 },
    { windowSeconds: 0 },
    { windowSeconds: Infinity },
    { scope: "" },
    { keys: ["a".repeat(1025)] },
  ]) {
    await assert.rejects(
      consumeRateLimit({ ...input, ...change }),
      /Invalid rate limit/,
    );
  }
  assert.equal(queries, 0);
  await assert.rejects(consumeRateLimit(input), /DB unavailable/);
});

test("login helper independently consumes global, IP and normalized destination budgets", async () => {
  const calls = [];
  let blockedScope;
  const { consumeLoginRateLimits } = await load("../lib/auth.ts", {
    createHash,
    headers: async () =>
      new Headers({ "x-forwarded-for": "192.0.2.1, 10.0.0.1" }),
    consumeRateLimit: async (input) => {
      calls.push(input);
      return input.scope !== blockedScope;
    },
  });
  assert.equal(await consumeLoginRateLimits(" STAFF@EXAMPLE.TEST "), true);
  assert.deepEqual(
    calls.map(({ keys }) => keys),
    [[], ["192.0.2.1"], ["staff@example.test"]],
  );
  blockedScope = "login-global";
  calls.length = 0;
  assert.equal(await consumeLoginRateLimits("other@example.test"), false);
  assert.equal(calls.length, 1);
});

test("staff login throttles before credential lookup and password work", async () => {
  let databaseCalls = 0;
  const destinations = [];
  const { staffLogin } = await load("../app/admin/login/actions.ts", {
    z,
    staffLoginInput: (await import("../lib/staff-identity.ts")).staffLoginInput,
    demoModeEnabled: () => false,
    redirect: (location) => {
      throw new Error(location);
    },
    consumeLoginRateLimits: async (destination) => {
      destinations.push(destination);
      return false;
    },
    db: () => {
      databaseCalls++;
      throw new Error("Must not query credentials");
    },
    compare: () => {
      throw new Error("Must not compare passwords");
    },
  });
  const form = new FormData();
  form.set("email", "STAFF@example.test");
  form.set("password", "synthetic-password");
  await assert.rejects(staffLogin(form), /\/admin\/login\?status=invalid/);
  assert.deepEqual(destinations, ["staff@example.test"]);
  assert.equal(databaseCalls, 0);
});

test("OTP request and verification stop before DB and bcrypt when budgets are exhausted", async () => {
  let databaseCalls = 0;
  const calls = [];
  const { requestClaim, verifyClaim } = await load("../lib/claim-actions.ts", {
    z,
    isUatMode: () => false,
    demoModeEnabled: () => false,
    tokenDigest: (value) => createHash("sha256").update(value).digest("hex"),
    headers: async () => new Headers({ "x-forwarded-for": "192.0.2.1" }),
    consumeRateLimit: async (input) => {
      calls.push(input);
      return !input.scope.endsWith("destination");
    },
    redirect: (location) => {
      throw new Error(location);
    },
    db: () => {
      databaseCalls++;
      throw new Error("Must not query OTPs");
    },
  });
  const form = new FormData();
  form.set("channel", "EMAIL");
  form.set("scope", "LIVESTREAM");
  form.set("destination", "PERSON@example.test");
  form.set("code", "123456");
  await assert.rejects(requestClaim(form), /\/livestream\?otp=1/);
  await assert.rejects(verifyClaim(form), /invalid=1/);
  assert.deepEqual(
    calls.map(({ keys }) => keys),
    [
      [],
      ["192.0.2.1"],
      ["person@example.test"],
      [createHash("sha256").update("person@example.test").digest("hex")],
      [],
      ["192.0.2.1"],
      ["person@example.test"],
    ],
  );
  assert.equal(databaseCalls, 0);
});

async function checkIn({
  role = "CHECK_IN",
  demo = false,
  authorized = true,
  allowed = true,
  open = true,
  existing = false,
  databaseFailure,
} = {}) {
  const queries = [];
  const tx = async (sql) => {
    const query = sql.join("?");
    queries.push(query);
    if (databaseFailure)
      throw Object.assign(new Error("database unavailable"), {
        code: databaseFailure,
      });
    if (query.includes("SELECT t.id"))
      return [
        {
          id: "ticket",
          status: "SOLD",
          order_status: "CONFIRMED",
          mode: "VENUE",
          venue_admission: true,
          admission_open: open,
        },
      ];
    if (query.includes("SELECT checked_in_at"))
      return existing ? [{ checked_in_at: new Date() }] : [];
    return [];
  };
  tx.json = (value) => value;
  const route = await load("../app/api/admin/check-in/route.ts", {
    isDatabaseUnavailable,
    randomUUID,
    NextResponse: Response,
    z,
    requireCheckIn: async () => {
      if (!authorized) throw new Error("Denied");
      return { id: "staff", role };
    },
    demoModeEnabled: () => demo,
    consumeRateLimit: async () => allowed,
    db: () => ({ begin: (callback) => callback(tx) }),
  });
  return { ...route, queries };
}
const request = (body, headers = {}) =>
  new Request("https://example.test/api/admin/check-in", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers,
  });

test("check-in bounds actual bytes even without content length, rejects invalid JSON and retains authorization", async () => {
  const { POST, queries } = await checkIn();
  assert.equal((await POST(request("x".repeat(2049)))).status, 413);
  assert.equal(
    (await POST(request({ barcode: "valid" }, { "content-length": "999999" })))
      .status,
    413,
  );
  assert.equal((await POST(request("{"))).status, 400);
  assert.equal(
    (await POST(request({ barcode: "valid", extra: true }))).status,
    400,
  );
  assert.equal(queries.length, 0);
  assert.equal(
    (
      await (
        await checkIn({ authorized: false })
      ).POST(request({ barcode: "valid" }))
    ).status,
    403,
  );
  assert.equal(
    (
      await (
        await checkIn({ allowed: false })
      ).POST(request({ barcode: "valid" }))
    ).status,
    429,
  );
});

test("check-in gates admission by independent window and keeps duplicate admission blocked", async () => {
  const closed = await checkIn({ open: false });
  const response = await closed.POST(request({ barcode: "valid" }));
  assert.equal((await response.json()).code, "CHECK_IN_CLOSED");
  assert.ok(
    closed.queries.every(
      (query) => !query.includes("INSERT INTO ticket_checkins"),
    ),
  );
  const live = await checkIn();
  assert.equal((await live.POST(request({ barcode: "valid" }))).status, 200);
  assert.ok(
    live.queries.some((query) =>
      query.includes("now()>=e.checkin_opens_at AND now()<e.checkin_closes_at"),
    ),
  );
  assert.ok(
    live.queries.some((query) => query.includes("INSERT INTO ticket_checkins")),
  );
  const duplicate = await checkIn({ existing: true });
  assert.equal(
    (await duplicate.POST(request({ barcode: "valid" }))).status,
    409,
  );
});

test("rehearsal is admin-only, demo-only, does not consume admission, and demo production is refused", async () => {
  const originalNode = process.env.NODE_ENV;
  const originalVercel = process.env.VERCEL_ENV;
  try {
    process.env.NODE_ENV = "test";
    delete process.env.VERCEL_ENV;
    for (const options of [{ demo: true }, { role: "ADMIN" }]) {
      assert.equal(
        (
          await (
            await checkIn(options)
          ).POST(request({ barcode: "valid", rehearsal: true }))
        ).status,
        403,
      );
    }
    const rehearsal = await checkIn({ demo: true, role: "ADMIN", open: false });
    assert.equal(
      (
        await (
          await rehearsal.POST(request({ barcode: "valid", rehearsal: true }))
        ).json()
      ).code,
      "REHEARSAL",
    );
    assert.ok(
      rehearsal.queries.some((query) => query.includes("CHECK_IN_REHEARSAL")),
    );
    assert.ok(
      rehearsal.queries.every(
        (query) => !query.includes("INSERT INTO ticket_checkins"),
      ),
    );
    process.env.VERCEL_ENV = "production";
    assert.equal(
      (await rehearsal.POST(request({ barcode: "valid", rehearsal: true })))
        .status,
      403,
    );
  } finally {
    if (originalNode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNode;
    if (originalVercel === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = originalVercel;
  }
});

test("production headers retain Next/Motion and stream embeds while blocking framing and indexing private paths", async () => {
  const { default: config } = await load("../next.config.ts");
  const rules = await config.headers();
  const headers = Object.fromEntries(
    rules[0].headers.map(({ key, value }) => [key, value]),
  );
  assert.equal(headers["X-Frame-Options"], "DENY");
  assert.equal(headers["X-Content-Type-Options"], "nosniff");
  assert.equal(headers["Referrer-Policy"], "same-origin");
  const csp = headers["Content-Security-Policy"];
  assert.match(csp, /script-src 'self' 'unsafe-inline'/);
  assert.match(csp, /style-src 'self' 'unsafe-inline'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(
    csp,
    /https:\/\/www.youtube-nocookie.com https:\/\/www.youtube.com https:\/\/\*.cloudflarestream.com/,
  );
  assert.doesNotMatch(csp, /unsafe-eval/);
  for (const route of [
    "admin",
    "account",
    "checkout",
    "claim-ticket",
    "livestream",
    "orders",
    "donations",
    "tickets",
    "login",
  ]) {
    assert.ok(
      rules.some(
        (rule) =>
          rule.source === `/${route}/:path*` &&
          rule.headers.some(
            ({ key, value }) =>
              key === "X-Robots-Tag" && value === "noindex, nofollow",
          ),
      ),
    );
  }
});

test("check-in database outage returns 503 without retrying an ambiguous transaction", async () => {
  for (const code of [
    "CONNECT_TIMEOUT",
    "QUERY_TIMEOUT",
    "CONNECTION_CLOSED",
  ]) {
    const route = await checkIn({ databaseFailure: code });
    const response = await route.POST(request({ barcode: "valid" }));
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Retry-After"), "5");
    assert.equal((await response.json()).code, "SERVICE_UNAVAILABLE");
    assert.equal(route.queries.length, 1);
  }
});
