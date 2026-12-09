import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import * as buyer from "../lib/buyer-order.ts";
import * as feedback from "../lib/buyer-access.ts";
import { cleanupUnreferencedPaymentProof } from "../lib/payment-proof-cleanup.ts";

const require = createRequire(import.meta.url);
const id = "11111111-1111-4111-8111-111111111111";
const token = "a".repeat(43), wrong = "b".repeat(43);
const jsx = (type, props) => ({ type, props });
function load(file, imports) {
  const output = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", output)((name) => {
    if (name in imports) return imports[name];
    if (name.endsWith(".css")) return {};
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (name === "@/lib/buyer-order") return buyer;
    if (name === "@/lib/buyer-access") return feedback;
    if (name === "zod") return require("zod");
    if (name === "node:crypto") return require(name);
    return {};
  }, module, module.exports);
  return module.exports;
}
function nodes(node) {
  if (!node || typeof node !== "object") return [];
  return [node, ...[node.props?.children].flat(Infinity).flatMap(nodes)];
}
function pageFixture(kind, supplied = wrong, active = true) {
  let first = true;
  const row = { id, status: "PENDING", total: 100000, amount: 100000, is_demo: false,
    expires_at: new Date(Date.now() + 3600000), guest_token_hash: buyer.orderAccessHash(token), guest_access_active: active };
  const page = load(`app/${kind}/[id]/page.tsx`, {
    "next/navigation": { notFound() { throw new Error("NOT_FOUND"); } },
    "@/lib/db": { db: () => async () => { if (first) { first = false; return [row]; } return []; } },
    "@/lib/auth": { currentUser: async () => null },
    "@/lib/guest": { guestOrderTokenHash: async () => buyer.orderAccessHash(token), guestDonationTokenHash: async () => buyer.orderAccessHash(token) },
    "@/lib/i18n": { getLocale: async () => "en" },
    "@/lib/demo-config": { demoModeEnabled: () => false },
    "@/lib/uat-policy": { isUatMode: () => false },
    "@/lib/locale-format": { formatRupiah: (value) => String(value) },
  });
  return { metadata: page.metadata, render: () => page.default({ params: Promise.resolve({ id }), searchParams: Promise.resolve({ access: supplied }) }) };
}

for (const kind of ["orders", "donations"]) {
  test(`${kind} forwards only the matching active URL credential into native proof forms`, async () => {
    for (const [supplied, active, expected] of [[wrong, true, undefined], [token, false, undefined], [token, true, token]]) {
      const fixture = pageFixture(kind, supplied, active);
      const inputs = nodes(await fixture.render()).filter((node) => node.type === "input" && node.props.name === "accessToken");
      assert.equal(inputs[0]?.props.value, expected);
    }
  });
  test(`${kind} keeps native POST origins same-site without cross-site referrer leakage`, () => {
    assert.equal(pageFixture(kind).metadata.referrer, "same-origin");
  });
}

function actionFixture({ owner = false, allowed = true, locked = true, uploadError = false } = {}) {
  const queries = [], puts = [], deletes = [];
  const redirect = (url) => { const error = new Error(url); error.digest = "NEXT_REDIRECT"; throw error; };
  const sql = async (strings, ...values) => {
    const query = strings.join("?"); queries.push({ query, values });
    if (query.includes("SELECT id,status,expires_at")) return allowed ? [{ id, status: "PENDING", expires_at: new Date(Date.now() + 3600000) }] : [];
    if (query.includes("SELECT id FROM") && query.includes("FOR UPDATE")) return [{ id }];
    if (query.includes("FOR UPDATE")) return locked ? [{ id, status: "PENDING" }] : [];
    return [];
  };
  sql.begin = (...args) => args.at(-1)(sql);
  const actions = load("app/actions.ts", {
    "next/navigation": { redirect, unstable_rethrow: (error) => { if (error?.digest === "NEXT_REDIRECT") throw error; } },
    "@/lib/event": { venueClasses: [], livestreamPackages: [], contributionTiers: [] },
    "@/lib/auth": { currentUser: async () => owner ? { id } : null },
    "@/lib/db": { db: () => sql },
    "@/lib/demo-config": { demoModeEnabled: () => false },
    "@/lib/guest": { guestOrderTokenHash: async () => owner ? null : buyer.orderAccessHash(token), guestDonationTokenHash: async () => owner ? null : buyer.orderAccessHash(token), tokenDigest: buyer.orderAccessHash },
    "@/lib/payment-proof": { validatePaymentProof: async (file) => { if (!(file instanceof File) || !file.size) throw new Error("invalid proof"); return file; } },
    "@/lib/payment-proof-cleanup": { cleanupUnreferencedPaymentProof },
    "@/lib/private-storage": { putPrivateObject: async (...args) => { puts.push(args); if (uploadError) throw new Error("R2 unavailable"); return { key: "r2:proof/test.png" }; }, deletePrivateObject: async (key) => { deletes.push(key); } },
  });
  function form(kind, credential = token, file = true) {
    const data = new FormData(); data.set(kind === "Order" ? "orderId" : "donationId", id);
    if (credential) data.set("accessToken", credential);
    if (file) data.set("proof", new File(["bytes"], "proof.png", { type: "image/png" }));
    return data;
  }
  return { actions, form, queries, puts, deletes };
}

test("donation owner may submit without a guest cookie and retains ownership checks under lock", async () => {
  const f = actionFixture({ owner: true });
  await assert.rejects(f.actions.submitDonationProof(f.form("Donation", null)), (error) => error.digest === "NEXT_REDIRECT");
  assert.equal(f.puts.length, 1);
  for (const { query } of f.queries.filter(({ query }) => query.includes("SELECT id,status"))) {
    assert.match(query, /user_id=/);
    assert.match(query, /guest_access_expires_at>now\(\)/);
    assert.match(query, /guest_access_revoked_at IS NULL/);
  }
});

for (const kind of ["Order", "Donation"]) {
  const action = kind === "Order" ? "submitPaymentProof" : "submitDonationProof";
  const wrapper = `${action}WithFeedback`;
  test(`${kind} proof rejects malformed/duplicate credentials before storage`, async () => {
    for (const invalid of ["bad token", new File(["x"], "token.txt"), [token, wrong]]) {
      const f = actionFixture(), data = f.form(kind);
      data.delete("accessToken");
      for (const value of Array.isArray(invalid) ? invalid : [invalid]) data.append("accessToken", value);
      await assert.rejects(f.actions[action](data), /INVALID_INPUT/);
      assert.equal(f.puts.length, 0);
      assert.equal(f.queries.length, 0);
    }
  });
  test(`${kind} proof denies expired/revoked access and rechecks before mutation`, async () => {
    const denied = actionFixture({ allowed: false });
    await assert.rejects(denied.actions[action](denied.form(kind)), /PAYMENT_UNAVAILABLE/);
    assert.equal(denied.puts.length, 0);
    const raced = actionFixture({ locked: false });
    await assert.rejects(raced.actions[action](raced.form(kind)), /PAYMENT_UNAVAILABLE/);
    assert.deepEqual(raced.deletes, ["r2:proof/test.png"]);
    assert.equal(raced.queries.some(({ query }) => query.includes("INSERT INTO payment_submissions")), false);
    for (const { query } of raced.queries.filter(({ query }) => query.includes("SELECT id,status"))) {
      assert.match(query, /guest_access_expires_at>now\(\)/);
      assert.match(query, /guest_access_revoked_at IS NULL/);
      assert.match(query, /is_demo=/);
    }
  });
  test(`${kind} native/hydrated feedback preserves credential, success control flow and safe errors`, async () => {
    for (const [options, file, code] of [[{}, false, "INVALID_PROOF"], [{ uploadError: true }, true, "STORAGE_UNAVAILABLE"], [{ locked: false }, true, "PAYMENT_UNAVAILABLE"]]) {
      const f = actionFixture(options);
      await assert.rejects(f.actions[wrapper](f.form(kind, token, file)), (error) =>
        error.digest === "NEXT_REDIRECT" && error.message.includes(`proofError=${code}&access=${token}`));
    }
    const ok = actionFixture();
    await assert.rejects(ok.actions[wrapper](ok.form(kind)), (error) => error.digest === "NEXT_REDIRECT" && error.message.includes(`submitted=1&access=${token}`));
    assert.equal(ok.deletes.length, 0);
  });
}

test("proof error display accepts only known codes without reflecting arbitrary input", () => {
  for (const value of ["<script>", "constructor", "toString", ["INVALID_PROOF"], undefined])
    assert.equal(feedback.paymentProofError(value, true), "");
  assert.match(feedback.paymentProofError("INVALID_PROOF", true), /4 MB/);
  assert.match(feedback.paymentProofError("STORAGE_UNAVAILABLE", false), /coba lagi/);
});
