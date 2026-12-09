import assert from "node:assert/strict";
import test from "node:test";
import { brevoQuotaConfiguration } from "../lib/brevo-quota-policy.ts";
import { isolatedModule } from "./helpers/isolated-module.mjs";

test("Brevo defaults to 300 daily attempts with 30 reserved for OTP", () => {
  for (const env of [{}, { BREVO_DAILY_LIMIT: "", BREVO_OTP_RESERVE: " " }]) {
    assert.deepEqual(brevoQuotaConfiguration(env), { dailyLimit: 300, otpReserve: 30 });
  }
  assert.deepEqual(brevoQuotaConfiguration({ BREVO_DAILY_LIMIT: "1000", BREVO_OTP_RESERVE: "100" }), { dailyLimit: 1000, otpReserve: 100 });
  assert.deepEqual(brevoQuotaConfiguration({ BREVO_DAILY_LIMIT: "1" }), { dailyLimit: 1, otpReserve: 0 });
  assert.deepEqual(brevoQuotaConfiguration({ BREVO_DAILY_LIMIT: "20" }), { dailyLimit: 20, otpReserve: 19 });
  assert.deepEqual(brevoQuotaConfiguration({ BREVO_DAILY_LIMIT: " 300 ", BREVO_OTP_RESERVE: "0" }), { dailyLimit: 300, otpReserve: 0 });
  assert.deepEqual(brevoQuotaConfiguration({ BREVO_DAILY_LIMIT: "100000", BREVO_OTP_RESERVE: "99999" }), { dailyLimit: 100000, otpReserve: 99999 });
});

test("Brevo rejects malformed bounds and a reserve that consumes the entire daily limit", () => {
  for (const value of ["0", "-1", "100001", "1.5", "NaN", "Infinity", "invalid", "9007199254740992"]) {
    assert.throws(() => brevoQuotaConfiguration({ BREVO_DAILY_LIMIT: value }), /BREVO_DAILY_LIMIT/);
  }
  for (const value of ["-1", "300", "301", "1.5", "NaN", "Infinity", "invalid"]) {
    assert.throws(() => brevoQuotaConfiguration({ BREVO_OTP_RESERVE: value }), /BREVO_OTP_RESERVE/);
  }
  assert.throws(() => brevoQuotaConfiguration({ BREVO_DAILY_LIMIT: "20", BREVO_OTP_RESERVE: "30" }), /BREVO_OTP_RESERVE/);
});

test("quota runtime fails before DB use on bad configuration and uses configured regular/OTP thresholds", async () => {
  let queries = 0;
  const load = env => isolatedModule("../lib/brevo-quota.ts", {
    "server-only": {}, "@/lib/db": { db: () => { queries++; throw new Error("Unexpected DB access"); } },
    "./brevo-quota-policy.ts": { brevoQuotaConfiguration: () => brevoQuotaConfiguration(env) },
  });
  assert.throws(() => load({ BREVO_DAILY_LIMIT: "0" }), /BREVO_DAILY_LIMIT/);
  assert.throws(() => load({ BREVO_OTP_RESERVE: "300" }), /BREVO_OTP_RESERVE/);
  assert.equal(queries, 0);
  const quota = load({ BREVO_DAILY_LIMIT: "500", BREVO_OTP_RESERVE: "50" });
  assert.equal(quota.BREVO_DAILY_LIMIT, 500);
  assert.equal(quota.BREVO_OTP_RESERVE, 50);
  for (const [isOtp, expectedOffset] of [[false, 449], [true, 499]]) {
    const calls = [];
    const retryAt = new Date("2026-12-10T12:00:00Z");
    const tx = async (strings, ...values) => {
      const sql = strings.join("?"); calls.push({ sql, values });
      return sql.includes("AS retry_at") ? [{ retry_at: retryAt }] : [];
    };
    assert.equal(await quota.reserveBrevoAttempt(tx, "fixture-dispatch", isOtp), retryAt);
    assert.equal(calls.find(row => row.sql.includes("OFFSET")).values[0], expectedOffset);
    assert.equal(calls.some(row => row.sql.includes("INSERT INTO")), false, "blocked attempts do not consume another slot");
  }
});
