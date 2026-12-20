import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import * as giving from "../lib/giving.ts";
import { isolatedModule } from "./helpers/isolated-module.mjs";
const id = "11111111-1111-4111-8111-111111111111";
function fixture({
  owner = true,
  prior,
  live = false,
  submitted = false,
  expired = true,
} = {}) {
  const writes = [];
  const tx = async (strings, ...values) => {
    const sql = strings.join("?");
    if (sql.includes("FROM donations")) {
      assert.match(sql, /FOR UPDATE/);
      if (live)
        assert.match(sql, /donor_digest=.*event_id=|event_id=.*donor_digest=/s);
      else assert.match(sql, /guest_access_revoked_at IS NULL/);
      return owner ? [{ id, amount: 150000, status: "PENDING", expired }] : [];
    }
    if (sql.includes("FROM payment_submissions"))
      return [{ submitted, rejections: 0 }];
    if (sql.includes("FROM payment_exceptions")) return prior ? [prior] : [];
    if (sql.includes("INSERT INTO payment_exceptions")) {
      assert.match(sql, /'DONATION'/);
      writes.push(values);
      return [{ id, status: "OPEN" }];
    }
    if (sql.includes("INSERT INTO audit_logs")) return [];
    throw Error("Unexpected SQL");
  };
  tx.json = (x) => x;
  const { POST } = isolatedModule("../app/api/donations/[id]/help/route.ts", {
    zod: { z },
    "@/lib/giving": giving,
    "@/lib/db": { db: () => ({ begin: (fn) => fn(tx) }) },
    "@/lib/guest": { guestDonationTokenHash: () => "test" },
    "@/lib/auth": { currentUser: () => null },
    "@/lib/demo-config": { demoModeEnabled: () => false },
    "@/lib/security-rate-limit": { consumeRateLimit: () => true },
    "@/lib/live-giving": {
      donor: () => ({ event: "event", digest: "test" }),
      donorScope: () => "scope",
      lockDonor: () => {},
    },
  });
  return {
    writes,
    call: (origin = "https://example.test", amount = "150000", extra = {}) =>
      POST(
        new Request("https://example.test/api/donations/" + id + "/help", {
          method: "POST",
          headers: {
            origin,
            ...extra,
            "content-type": "application/json",
            ...(live ? { "x-gift-scope": "scope" } : {}),
          },
          body: JSON.stringify({ source: live ? "LIVE" : "PUBLIC", amount }),
        }),
        { params: Promise.resolve({ id }) },
      ),
  };
}
test("donation help requires same origin, ownership and an expired or capped gift without active proof", async () => {
  for (const options of [
    { owner: false },
    { expired: false },
    { submitted: true },
    { owner: false, live: true },
  ]) {
    const f = fixture(options);
    assert.ok([403, 404, 409].includes((await f.call()).status));
    assert.equal(f.writes.length, 0);
  }
  const f = fixture();
  assert.equal((await f.call("https://elsewhere.test")).status, 403);
  assert.equal((await f.call(undefined, "1e5")).status, 400);
  assert.equal(f.writes.length, 0);
});
test("public and LIVE report only declared funds to DONATION and do not overwrite existing cases", async () => {
  for (const live of [true, false]) {
    const f = fixture({ live });
    const res = await f.call(undefined, "100000");
    assert.equal(res.status, 200);
    assert.equal(f.writes.length, 1);
    assert.ok(f.writes[0].includes("UNDERPAID"));
    assert.ok(f.writes[0].includes(100000));
    const repeat = fixture({ live, prior: { id, status: "OPEN" } });
    const data = await (await repeat.call()).json();
    assert.equal(data.existing, true);
    assert.equal(repeat.writes.length, 0);
  }
});

test("internal Next URL can differ from the exact public HTTPS origin without trusting foreign origins", async () => {
  const f = fixture({});
  const host = "donor.example.test";
  assert.equal(
    (await f.call("https://example.test", "150000", { host })).status,
    403,
  );
  assert.equal(
    (await f.call("http://" + host, "150000", { host })).status,
    403,
  );
  assert.equal(
    (
      await f.call("https://" + host, "150000", {
        host,
        "sec-fetch-site": "cross-site",
      })
    ).status,
    403,
  );
  assert.equal(
    (await f.call("https://" + host, "1".repeat(1050), { host })).status,
    413,
  );
  assert.equal(f.writes.length, 0);
  assert.equal(
    (await f.call("https://" + host, "150000", { host })).status,
    200,
  );
});
