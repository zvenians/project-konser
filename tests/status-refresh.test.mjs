import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";

const require = createRequire(import.meta.url);
const id = "11111111-1111-4111-8111-111111111111";
const StatusRefresh = () => null;
const PaymentSuccess = () => null;
const OrganizerSupport = () => null;
const jsx = (type, props, key) => ({ type, props, key });
function nodes(node) {
  if (!node || typeof node !== "object") return [];
  return [node, ...[node.props?.children].flat(Infinity).flatMap(nodes)];
}
async function render(kind, status, deliveries = [], tickets = [], submission, expired = false) {
  const queries = [];
  const imports = {
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "next/link": { default: "a" },
    "next/navigation": { notFound() { throw Error("NOT_FOUND"); } },
    zod: require("zod"),
    "@/components/status-refresh": { StatusRefresh },
    "@/components/payment-success": { PaymentSuccess },
    "@/components/organizer-support": { OrganizerSupport },
    "@/lib/buyer-order": { orderAccessToken: () => undefined, orderAccessHash: () => null, guestAccessMatches: () => false },
    "@/lib/buyer-access": { paymentProofError: () => undefined },
    "@/lib/auth": { currentUser: async () => ({ id }) },
    "@/lib/guest": { guestOrderTokenHash: async () => null, guestDonationTokenHash: async () => null },
    "@/lib/i18n": { getLocale: async () => "en" },
    "@/lib/demo-config": { demoModeEnabled: () => false },
    "@/lib/locale-format": { formatRupiah: String },
    "@/lib/delivery-labels": { deliveryStatus: String },
    "@/lib/db": { db: () => async (strings) => {
      const sql = strings.join("?"); queries.push(sql);
      if (/FROM (orders|donations) WHERE/.test(sql)) return [{ id, status, total: 100, amount: 100, expired, expires_at: new Date() }];
      if (sql.includes("FROM order_items")) return [{ mode: "VENUE", name: "Gold", quantity: 1, unit_price: 100 }];
      if (sql.includes("FROM delivery_jobs")) return deliveries;
      if (sql.includes("FROM ticket_inventory")) return tickets;
      if (sql.includes("FROM payment_submissions")) return submission ? [submission] : [];
      throw Error(sql);
    } },
  };
  const code = ts.transpileModule(readFileSync(new URL(`../app/${kind}/[id]/page.tsx`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const loaded = { exports: {} };
  new Function("require", "module", "exports", code)((name) => imports[name] ?? {}, loaded, loaded.exports);
  return { queries, tree: nodes(await loaded.exports.default({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) })) };
}

for (const kind of ["orders", "donations"]) {
  const approved = kind === "orders" ? "CONFIRMED" : "VERIFIED";
  test(`${kind}: review polls; rejected/pending proof forms and closed records do not`, async () => {
    const review = await render(kind, "PAYMENT_REVIEW", [], [], { status: "SUBMITTED" });
    assert.equal(review.tree.filter(n => n.type === StatusRefresh).length, 1);
    assert.equal(review.tree.some(n => n.type === "form"), false);
    for (const status of ["PENDING", "PAYMENT_REJECTED", "REJECTED", "EXPIRED", "REFUNDED"]) {
      const f = await render(kind, status, [], [], { status: "REJECTED" }, ["EXPIRED", "REFUNDED"].includes(status));
      assert.equal(f.tree.some(n => n.type === StatusRefresh), false);
    }
  });
  test(`${kind}: approval starts fulfillment polling even before jobs/tickets exist`, async () => {
    const f = await render(kind, approved);
    assert.equal(f.tree.find(n => n.type === StatusRefresh).props.settled, false);
    const review = await render(kind, "PAYMENT_REVIEW", [], [], { status: "SUBMITTED" });
    assert.notEqual(f.tree.find(n => n.type === StatusRefresh).key, review.tree.find(n => n.type === StatusRefresh).key);
  });
  test(`${kind}: confirmation/downloads survive failed delivery; SENT still polls, terminal delivery backs off`, async () => {
    for (const status of ["PENDING", "PROCESSING", "SENT", "FAILED", "UNKNOWN", "DELIVERED", "READ"]) {
      const f = await render(kind, approved, [{ channel: "EMAIL", status }], [{ id, name: "Gold" }]);
      assert.equal(f.tree.find(n => n.type === StatusRefresh).props.settled, ["FAILED", "UNKNOWN", "DELIVERED", "READ"].includes(status));
      assert.ok(f.tree.some(n => n.type === "a" && n.props.href.includes(kind === "orders" ? "/api/tickets/" : "/receipt")));
      if (kind === "orders") assert.ok(f.tree.some(n => n.type === PaymentSuccess));
    }
  });
}
test("missing venue tickets keep fulfillment polling active even when delivery is terminal", async () => {
  const f = await render("orders", "CONFIRMED", [{ channel: "EMAIL", status: "DELIVERED" }]);
  assert.equal(f.tree.find(n => n.type === StatusRefresh).props.settled, false);
  assert.ok(f.tree.some(n => n.type === PaymentSuccess));
});
test("order organizer support appears before the private-link reminder", async () => {
  const f = await render("orders", "CONFIRMED");
  const support = f.tree.findIndex(n => n.type === OrganizerSupport);
  const reminder = f.tree.findIndex(n => n.type === "p" && String(n.props.children).includes("Save this private order link"));
  assert.ok(support >= 0 && support < reminder);
  assert.equal(f.tree[support].props.locale, "en");
});
test("donation delivery query selects latest job per channel and verification overrides stale submission", async () => {
  const f = await render("donations", "VERIFIED", [], [], { status: "SUBMITTED" });
  assert.match(f.queries.find(sql => sql.includes("FROM delivery_jobs")), /DISTINCT ON \(channel\).*created_at DESC,id DESC/);
  assert.ok(f.tree.some(n => n.type === StatusRefresh));
  assert.ok(f.tree.some(n => n.type === "a" && n.props.href.includes("/receipt")));
});
