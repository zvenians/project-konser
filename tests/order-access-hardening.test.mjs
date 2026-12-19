import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { createHash } from "node:crypto";
import {
  orderAccessHash,
  orderAccessToken,
  guestAccessMatches,
} from "../lib/buyer-order.ts";

const orderId = "11111111-1111-4111-8111-111111111111";
const ticketId = "22222222-2222-4222-8222-222222222222";
const token = "a".repeat(43);
const hash = orderAccessHash(token);
let state;
const fixture = () => ({
  user: null,
  cookieHash: null,
  claim: null,
  demo: false,
  signed: false,
  opened: 0,
  queries: [],
  rows: [],
  committed: false,
  admin: { id: orderId },
});
function sql(strings, ...values) {
  const query = strings.join("?");
  state.queries.push({ query, values });
  if (state.query) return state.query(query, values);
  return Promise.resolve(state.rows.shift() ?? []);
}
sql.json = (value) => value;
sql.begin = async (run) => {
  const result = await run(sql);
  state.committed = true;
  return result;
};
globalThis.__orderAccessTest = {
  db: () => sql,
  currentUser: async () => state.user,
  requireAdmin: async () => {
    if (!state.admin) throw new Error("denied");
    return state.admin;
  },
  guestOrderTokenHash: async () => state.cookieHash,
  currentClaim: async () => state.claim,
  tokenDigest: (value) => createHash("sha256").update(value).digest("hex"),
  demoModeEnabled: () => state.demo,
  verifyTicketDownloadToken: async (...args) => {
    state.signedArgs = args;
    return state.signed;
  },
  openTicketPdf: async () => {
    state.opened++;
    return "PDF";
  },
  downloadHeaders: () => ({ "Cache-Control": "private, no-store" }),
  ticketDownloadName: () => "ticket.pdf",
  archiveTicketName: () => "ticket.pdf",
  ticketArchive: () => new Blob(["ZIP"]).stream(),
};
const mocks = {
  "@/lib/db": ["db"],
  "@/lib/auth": ["currentUser", "requireAdmin"],
  "@/lib/guest": ["guestOrderTokenHash", "currentClaim", "tokenDigest"],
  "@/lib/demo-config": ["demoModeEnabled"],
  "@/lib/download-tokens": ["verifyTicketDownloadToken"],
  "@/lib/ticket-pdf": [
    "openTicketPdf",
    "downloadHeaders",
    "ticketDownloadName",
    "archiveTicketName",
  ],
  "@/lib/ticket-archive": ["ticketArchive"],
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only")
      return { url: "data:text/javascript,export {}", shortCircuit: true };
    if (mocks[specifier]) {
      const source = mocks[specifier]
        .map(
          (name) =>
            `export const ${name} = (...args) => globalThis.__orderAccessTest.${name}(...args);`,
        )
        .join("\n");
      return {
        url: `data:text/javascript,${encodeURIComponent(source)}`,
        shortCircuit: true,
      };
    }
    if (
      specifier === "@/lib/buyer-order" ||
      specifier === "@/lib/order-access"
    ) {
      return {
        url: new URL(
          `../lib/${specifier.split("/").at(-1)}.ts`,
          import.meta.url,
        ).href,
        shortCircuit: true,
      };
    }
    if (specifier === "next/server")
      return nextResolve("next/server.js", context);
    return nextResolve(specifier, context);
  },
});
const { requireGuestOrder, guestOwnsTicket } =
  await import("../lib/order-access.ts");
const ticketRoute = await import("../app/api/tickets/[id]/route.ts");
const archiveRoute = await import("../app/api/tickets/order/[id]/route.ts");
const { revokeGuestAccess } = await import("../lib/order-token-actions.ts");
const source = (path) =>
  readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("tracking token parsing rejects malformed, repeated and unbounded input", () => {
  for (const value of [
    null,
    undefined,
    [token],
    {},
    "a".repeat(31),
    "a".repeat(201),
    "../" + token,
    token + "\n",
  ]) {
    assert.equal(orderAccessToken(value), undefined);
  }
  assert.equal(orderAccessToken(token), token);
  assert.equal(orderAccessHash("bad"), null);
});

test("tracking hash matching fails closed for expired, revoked or missing validity", () => {
  assert.equal(
    guestAccessMatches(
      { guest_token_hash: hash, guest_access_active: true },
      hash,
    ),
    true,
  );
  for (const active of [false, null, undefined, "true"]) {
    assert.equal(
      guestAccessMatches(
        { guest_token_hash: hash, guest_access_active: active },
        hash,
      ),
      false,
    );
  }
  assert.equal(
    guestAccessMatches(
      { guest_token_hash: hash, guest_access_active: true },
      "other-order-hash",
    ),
    false,
  );
  assert.equal(
    guestAccessMatches(
      { guest_token_hash: null, guest_access_active: true },
      null,
    ),
    false,
  );
});

test("requireGuestOrder scopes token and account-owner authorization to ID and demo mode", async () => {
  state = fixture();
  assert.equal(await requireGuestOrder(orderId), null);
  assert.equal(state.queries.length, 0);
  state.cookieHash = hash;
  state.user = { id: ticketId, role: "FINANCE" };
  state.demo = true;
  await requireGuestOrder(orderId);
  const { query, values } = state.queries[0];
  assert.match(query, /WHERE id=\? AND is_demo=\?/);
  assert.match(
    query,
    /guest_access_expires_at>now\(\)\s+AND guest_access_revoked_at IS NULL\) OR user_id=\?/,
  );
  assert.deepEqual(values, [orderId, true, hash, ticketId]);
  assert.doesNotMatch(query, /role=|ADMIN|FINANCE/);
  assert.equal(await requireGuestOrder("invalid"), null);
  assert.equal(state.queries.length, 1);
});

test("cookie ticket authorization binds allocation, order, mode, sold status and token lifetime", async () => {
  state = fixture();
  state.cookieHash = hash;
  assert.equal(await guestOwnsTicket(orderId, ticketId), false);
  const { query, values } = state.queries[0];
  assert.match(
    query,
    /o\.guest_access_expires_at>now\(\) AND o\.guest_access_revoked_at IS NULL/,
  );
  assert.match(query, /o\.is_demo=\? AND t\.is_demo=\? AND t\.status='SOLD'/);
  assert.match(query, /o\.status='CONFIRMED'/);
  assert.match(query, /a\.ticket_id=\?/);
  assert.deepEqual(values, [orderId, hash, false, false, ticketId]);
});

for (const [name, route, id] of [
  ["PDF", ticketRoute, ticketId],
  ["ZIP", archiveRoute, orderId],
]) {
  test(`${name} denies inactive tracking, preserves active tracking, signed downloads and owner access`, async () => {
    for (const scenario of [
      "expired",
      "revoked",
      "active",
      "signed",
      "owner",
      "other-owner",
      "wrong-token",
      "cookie",
      "cookie-expired",
      "cookie-revoked",
    ]) {
      state = fixture();
      const active = ["active", "wrong-token", "cookie"].includes(scenario);
      state.rows = [
        [
          {
            id,
            order_id: orderId,
            user_id: orderId,
            buyer_phone: null,
            guest_token_hash: hash,
            guest_access_active: active,
          },
        ],
        [{ id: ticketId }],
      ];
      if (scenario === "signed") state.signed = true;
      if (scenario.includes("owner"))
        state.user = {
          id: scenario === "owner" ? orderId : ticketId,
          role: "ADMIN",
        };
      if (scenario.startsWith("cookie")) {
        state.cookieHash = hash;
        // The PDF route calls the real guestOwnsTicket query.
        if (name === "PDF")
          state.rows = [state.rows[0], active ? [{ allowed: 1 }] : []];
      }
      const supplied = scenario.startsWith("cookie")
        ? ""
        : `?access=${scenario === "wrong-token" ? "b".repeat(43) : token}${scenario === "signed" ? `&token=${token}` : ""}`;
      const response = await route.GET(
        new Request(`https://example.test/${id}${supplied}`),
        { params: Promise.resolve({ id }) },
      );
      const allowed = ["active", "signed", "owner", "cookie"].includes(
        scenario,
      );
      assert.equal(response.status, allowed ? 200 : 404, scenario);
      if (name === "PDF") assert.equal(state.opened, allowed ? 1 : 0, scenario);
      assert.match(
        state.queries[0].query,
        /guest_access_expires_at>now\(\) AND .*guest_access_revoked_at IS NULL/,
      );
      if (scenario === "signed")
        assert.deepEqual(
          state.signedArgs,
          name === "PDF" ? [token, orderId, ticketId] : [token, orderId],
        );
    }
  });
}

test("buyer pages gate the first data query before rendering or fetching details", async () => {
  for (const path of [
    "app/orders/[id]/page.tsx",
    "app/donations/[id]/page.tsx",
  ]) {
    const page = await source(path);
    const gate = page.slice(
      page.indexOf("const snapshot =") >= 0
        ? page.indexOf("const snapshot =")
        : page.indexOf("const [donation] ="),
      page.indexOf("if (!order)") >= 0
        ? page.indexOf("if (!order)")
        : page.indexOf("if (!donation)"),
    );
    assert.match(gate, /WHERE id=\$\{.*?\} AND is_demo=\$\{demo\}/);
    assert.match(
      gate,
      /AND \(\(\(guest_token_hash=.*? OR guest_token_hash=.*?\)\s+AND guest_access_expires_at>now\(\) AND guest_access_revoked_at IS NULL\)\s+OR user_id=\$\{user\?\.id \?\? null\}\)/s,
    );
    if (path.includes("/orders/")) {
      const denied = page.slice(page.indexOf("if (!order)"), page.indexOf("const expired ="));
      assert.match(denied, /if \(!order\)\s+return\s*\(/);
      assert.match(denied, /Order link unavailable/);
      assert.match(denied, /Tautan pesanan tidak tersedia/);
      assert.doesNotMatch(denied, /db\(\)|order\.|accessToken|guest_token_hash|expireReservations\(|<form/);
    } else {
      assert.match(page, /if \(!donation\) notFound\(\)/);
    }
    assert.match(page, /orderAccessToken\(\(await searchParams\)\.access\)/);
  }
});

test("donation receipts separate guest lifetime from owner and receipt delivery credentials", async () => {
  const receipt = await source("app/api/donations/[id]/receipt/route.ts");
  assert.match(receipt, /d\.is_demo=false/);
  assert.match(
    receipt,
    /d\.guest_access_expires_at>now\(\) AND d\.guest_access_revoked_at IS NULL\)\s+OR d\.user_id=.*? OR EXISTS/s,
  );
  assert.match(receipt, /t\.donation_id=d\.id/);
  assert.match(
    receipt,
    /t\.token_hash=\$\{deliveryHash\} AND t\.expires_at>now\(\)/,
  );
});

test("revocation is admin-only, scoped, idempotent, and audit failure prevents commit", async () => {
  const form = new FormData();
  form.set("id", orderId);
  form.set("reason", "Buyer requested revocation");
  for (const scope of ["ORDER", "DONATION"]) {
    form.set("scope", scope);
    state = fixture();
    state.rows = [[{ id: orderId }], [{ id: orderId }], []];
    await revokeGuestAccess(form);
    assert.equal(state.committed, true);
    assert.match(
      state.queries[0].query,
      /role='ADMIN' AND is_demo=\? FOR UPDATE/,
    );
    assert.match(
      state.queries[1].query,
      new RegExp(
        `UPDATE ${scope === "ORDER" ? "orders" : "donations"} SET guest_access_revoked_at=now\\(\\)`,
      ),
    );
    assert.match(
      state.queries[1].query,
      /is_demo=\? AND guest_access_revoked_at IS NULL/,
    );
    assert.match(state.queries[2].query, /INSERT INTO audit_logs/);
    assert.deepEqual(state.queries[2].values.at(-1), {
      scope,
      reason: "Buyer requested revocation",
      is_demo: false,
    });
  }
  state = fixture();
  state.admin = null;
  await assert.rejects(revokeGuestAccess(form), /denied/);
  assert.equal(state.queries.length, 0);
  state = fixture();
  await assert.rejects(revokeGuestAccess(form), /Akses ditolak/);
  assert.equal(state.queries.length, 1);
  state = fixture();
  state.rows = [[{ id: orderId }], []];
  await revokeGuestAccess(form);
  assert.equal(state.queries.length, 2);
  state = fixture();
  state.query = async (query) => {
    if (query.includes("INSERT INTO audit_logs"))
      throw new Error("audit unavailable");
    return [{ id: orderId }];
  };
  await assert.rejects(revokeGuestAccess(form), /audit unavailable/);
  assert.equal(state.committed, false);
});

test("migration 030 grants legacy records thirty days once without changing hashes or delivery tokens", async () => {
  const migration = await source("db/migrations/030-order-access.sql");
  for (const table of ["orders", "donations"]) {
    assert.match(
      migration,
      new RegExp(
        `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS guest_access_expires_at timestamptz NOT NULL DEFAULT \\(now\\(\\) \\+ interval '30 days'\\)`,
      ),
    );
    assert.match(
      migration,
      new RegExp(
        `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS guest_access_revoked_at timestamptz;`,
      ),
    );
  }
  assert.doesNotMatch(
    migration,
    /UPDATE|guest_token_hash|download_tokens|receipt_tokens|idempotency_key/,
  );
});
