import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { isolatedModule } from "./helpers/isolated-module.mjs";
import * as policy from "../lib/readiness-policy.ts";

const day = 86_400_000;
const now = Date.parse("2026-12-09T12:00:00Z");
const jsx = (type, props) => ({ type, props });
function nodes(node) {
  return node && typeof node === "object" ? [node, ...[node.props?.children].flat(Infinity).flatMap(nodes)] : [];
}
function text(node) {
  return Array.isArray(node) ? node.map(text).join(" ") : node && typeof node === "object" ? text(node.props?.children) : String(node ?? "");
}

test("readiness validity defaults to 30 days and permits only integer days 1 through 90", () => {
  const { readinessValidityDays } = isolatedModule("../lib/readiness-policy.ts", {}, { process: { env: {} } });
  assert.equal(readinessValidityDays(), 30);
  assert.equal(readinessValidityDays(""), 30);
  for (let days = 1; days <= 90; days++) {
    assert.equal(readinessValidityDays(days), days);
    assert.equal(readinessValidityDays(String(days)), days);
  }
  for (const value of [0, -1, 91, 1.5, NaN, Infinity, "bad", " ", "1.5", null]) assert.throws(() => readinessValidityDays(value));
  const configured = isolatedModule("../lib/readiness-policy.ts", {}, { process: { env: { READINESS_VALID_DAYS: "14" } } });
  assert.equal(configured.readinessValidityDays(), 14);
  const invalid = isolatedModule("../lib/readiness-policy.ts", {}, { process: { env: { READINESS_VALID_DAYS: "91" } } });
  assert.throws(() => invalid.readinessValidityDays());
});

test("readiness expiry is exclusive and warnings include the exact seven-day boundary", () => {
  assert.equal(policy.READINESS_WARNING_DAYS, 7);
  for (const [offset, expected] of [[-1, "expired"], [0, "expired"], [1, "expiring"], [7 * day - 1, "expiring"], [7 * day, "expiring"], [7 * day + 1, "verified"]]) {
    for (const expires_at of [new Date(now + offset), new Date(now + offset).toISOString()]) {
      assert.equal(policy.readinessReviewState({ verified: true, expires_at }, now), expected);
    }
  }
  for (const expires_at of [null, "invalid", "", new Date(NaN)]) assert.equal(policy.readinessReviewState({ verified: true, expires_at }, now), "pending");
  assert.equal(policy.readinessReviewState({ verified: false, expires_at: new Date(now + 30 * day) }, now), "pending");
  const checks = policy.requiredReadiness("VENUE").map(key => ({ key, verified: true, expires_at: new Date(now + 1) }));
  assert.deepEqual(policy.readinessMissing("VENUE", checks, now), []);
  assert.deepEqual(policy.readinessMissing("VENUE", checks, now + 1), policy.requiredReadiness("VENUE"));
});

function actionFixture({ authorized = true, defaultDays } = {}) {
  const queries = [];
  let transactions = 0;
  const sql = async (strings, ...values) => { queries.push({ sql: strings.join("?"), values }); return []; };
  sql.json = value => value;
  sql.begin = async run => { transactions++; return run(sql); };
  const { readinessValidityDays } = isolatedModule("../lib/readiness-policy.ts", {}, { process: { env: { READINESS_VALID_DAYS: defaultDays } } });
  const { recordReadiness } = isolatedModule("../lib/readiness-actions.ts", {
    zod: { z }, "next/navigation": { redirect: url => { throw new Error("REDIRECT:" + url); } },
    "@/lib/auth": { requireAdmin: async () => { if (!authorized) throw new Error("denied"); return { id: "fixture-admin" }; } },
    "@/lib/db": { db: () => sql }, "@/lib/readiness-policy": { ...policy, readinessValidityDays },
  });
  const form = change => {
    const result = new FormData();
    for (const [key, value] of Object.entries({ key: "qris_workflow", verified: "true", evidence: "Reviewed actual QRIS test evidence and receipt", ...change })) {
      if (value !== undefined) result.set(key, value);
    }
    return result;
  };
  return { recordReadiness, form, queries, transactions: () => transactions };
}

test("recordReadiness cannot renew verified evidence without an explicit actual-test attestation", async () => {
  for (const confirmed of [undefined, "", "false", "true"]) {
    const f = actionFixture();
    await assert.rejects(f.recordReadiness(f.form({ confirmed })), /Konfirmasi/);
    assert.equal(f.transactions(), 0);
    assert.deepEqual(f.queries, [], "neither expiry nor audit is written without attestation");
  }
});

test("recordReadiness authenticates and validates before writing, and audits an attested renewal", async () => {
  const denied = actionFixture({ authorized: false });
  await assert.rejects(denied.recordReadiness(denied.form({ confirmed: "on" })), /denied/);
  assert.equal(denied.transactions(), 0);
  for (const change of [{ key: "unknown" }, { evidence: "too short" }, { validDays: "0" }, { validDays: "91" }, { validDays: "1.5" }]) {
    const f = actionFixture();
    await assert.rejects(f.recordReadiness(f.form({ confirmed: "on", ...change })));
    assert.equal(f.transactions(), 0);
  }
  for (const validDays of [undefined, "1", "90"]) {
    const f = actionFixture();
    await assert.rejects(f.recordReadiness(f.form({ confirmed: "on", validDays })), /REDIRECT:\/admin\/settings\?readiness=1/);
    assert.equal(f.transactions(), 1);
    assert.equal(f.queries.length, 2);
    assert.match(f.queries[0].sql, /expires_at=now\(\)\+\(\? \* interval '1 day'\)/);
    assert.equal(f.queries[0].values[0], true);
    assert.equal(f.queries[0].values[3], Number(validDays ?? 30));
    assert.match(f.queries[1].sql, /READINESS_REVIEW/);
    assert.deepEqual(f.queries[1].values.at(-1), { verified: true, evidence: "Reviewed actual QRIS test evidence and receipt", validDays: Number(validDays ?? 30) });
  }
  const revoked = actionFixture();
  await assert.rejects(revoked.recordReadiness(revoked.form({ verified: "false" })), /REDIRECT:/);
  assert.equal(revoked.queries[0].values[0], false, "marking unverified cannot leave a verified renewal");
});

test("readiness alerts include expiring, expired and pending checks with role-appropriate actions", async () => {
  const rows = [
    { key: "privacy", verified: true, expires_at: new Date(now + 7 * day) },
    { key: "qris_workflow", verified: true, expires_at: new Date(now) },
    { key: "recovery", verified: false, expires_at: null },
    { key: "email_fulfillment", verified: true, expires_at: new Date(now + 7 * day + 1) },
  ];
  for (const role of ["ADMIN", "FINANCE", "CHECK_IN", "CUSTOMER"]) {
    for (const demo of [false, true]) {
      for (const locale of ["en", "id"]) {
        let queries = 0;
        const sql = (strings, ...values) => {
          if (!strings.raw) return strings;
          queries++;
          assert.deepEqual(values[0], policy.requiredReadiness("VENUE"));
          return rows;
        };
        const { ReadinessAlert } = isolatedModule("../components/readiness-alert.tsx", {
          "react/jsx-runtime": { jsx, jsxs: jsx }, "next/link": { default: "a" },
          "@/lib/db": { db: () => sql }, "@/lib/demo-config": { demoModeEnabled: () => demo },
          "@/lib/readiness-policy": { ...policy, readinessReviewState: check => policy.readinessReviewState(check, now) },
        });
        const tree = await ReadinessAlert({ role, locale });
        if (demo || !["ADMIN", "FINANCE"].includes(role)) {
          assert.equal(tree, null);
          assert.equal(queries, 0);
          continue;
        }
        assert.equal(queries, 1);
        assert.equal(nodes(tree).filter(n => n.type === "li").length, 3);
        assert.doesNotMatch(text(tree), /Real order email delivery|Pengiriman email pesanan nyata/);
        assert.match(text(tree), locale === "en" ? /Existing tickets remain valid/ : /Tiket yang sudah dibeli tetap berlaku/);
        const links = nodes(tree).filter(n => n.type === "a");
        assert.equal(links.length, role === "ADMIN" ? 1 : 0);
        if (links.length) assert.equal(links[0].props.href, "/admin/settings#readiness");
        else assert.match(text(tree), /Administrator/);
      }
    }
  }
});
