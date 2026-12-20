import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { dateWib, pageNumber } from "../lib/admin-view.ts";
import { deliveryStatus } from "../lib/delivery-labels.ts";

const require = createRequire(import.meta.url);
const statuses = [
  "PENDING",
  "PROCESSING",
  "SENT",
  "DELIVERED",
  "READ",
  "FAILED",
  "UNKNOWN",
  "SIMULATED",
  "CANCELLED",
];
const now = new Date("2026-12-09T12:00:00Z");
const id = "11111111-1111-4111-8111-111111111111";
const jsx = (type, props) => ({ type, props });
const retryDelivery = () => {};
const reconcileDelivery = () => {};
function nodes(node) {
  if (!node || typeof node !== "object") return [];
  return [node, ...[node.props?.children].flat(Infinity).flatMap(nodes)];
}
function text(node) {
  if (Array.isArray(node)) return node.map(text).join(" ");
  return node && typeof node === "object"
    ? text(node.props?.children)
    : String(node ?? "");
}
function load(path, imports) {
  const code = ts.transpileModule(
    readFileSync(new URL(path, import.meta.url), "utf8"),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        target: ts.ScriptTarget.ES2022,
      },
    },
  ).outputText;
  const loaded = { exports: {} };
  new Function("require", "module", "exports", code)(
    (name) => {
      assert.ok(name in imports, `Unexpected import: ${name}`);
      return imports[name];
    },
    loaded,
    loaded.exports,
  );
  return loaded.exports;
}
function job(status, extra = {}) {
  return {
    id,
    order_id: id,
    channel: "EMAIL",
    kind: "ORDER_FULFILLMENT",
    status,
    attempts: 5,
    manual_retry_count: 0,
    failure_class: null,
    created_at: now,
    updated_at: now,
    next_attempt_at: now,
    dispatch_key: id,
    ...extra,
  };
}
async function render(params = {}, rows = [], locale = "en", health = {}) {
  const queries = [];
  const sql = async (strings, ...values) => {
    const query = strings.join("?");
    queries.push({ query, values });
    if (query.includes(" AS due,"))
      return [
        {
          minutes: 0,
          overdue: 0,
          due: 0,
          unknown_count: 0,
          suppressed: 0,
          on_time: 0,
          overdue_donations: 0,
          ...health,
        },
      ];
    return query.includes("SELECT now()") ? [{ current_at: now }] : rows;
  };
  const page = load("../app/admin/deliveries/page.tsx", {
    "next/navigation": {
      redirect: (url) => {
        throw new Error(url);
      },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "next/link": { default: "a" },
    "@/lib/admin-access": { staffPage: async () => {} },
    "@/lib/db": { db: () => sql },
    "@/lib/demo-config": { demoModeEnabled: () => true },
    "@/lib/i18n": { getLocale: async () => locale },
    "@/lib/admin-view": { dateWib, pageNumber },
    "@/lib/delivery-labels": { deliveryStatus },
    "@/lib/delivery-admin-actions": { retryDelivery, reconcileDelivery },
    "./monitor.module.css": { default: {} },
    "@/lib/brevo-quota": {},
    "@/lib/providers": { realTransactionsEnabled: () => true },
  });
  const tree = await page.default({ searchParams: Promise.resolve(params) });
  return {
    tree,
    all: nodes(tree),
    query: queries.find(
      ({ query }) =>
        query.includes("FROM delivery_jobs") && !query.includes(" AS due,"),
    ),
  };
}

test("scheduler delay is visible on an empty queue, separately from daily expiry", async () => {
  const run = { at: now, status: 200, durationMs: 4300, disabled: false };
  const metrics = {
    delivery_run: { ...run, at: new Date(now - 351 * 60000) },
    expire_run: run,
    suppressed: 7,
    on_time: 11,
    unknown_count: 2,
  };
  const f = await render({}, [], "en", metrics);
  const summary = text(f.tree).replace(/\s+/g, " ");
  assert.match(summary, /delivery.*351 min/i);
  assert.match(summary, /expire.*HTTP 200.*4300 ms/i);
  assert.match(summary, /11 on time.*7 suppressed/i);
  assert.match(summary, /2 UNKNOWN/);
  assert.match(summary, /GitHub Actions.*dispatch.*do not resend/i);
  assert.ok(f.all.some((n) => n.props?.role === "alert"));
  for (const [delivery_run, expire_run, alert] of [
    [run, run, false],
    [null, run, true],
    [{ ...run, disabled: true }, run, true],
    [{ ...run, status: 503 }, run, true],
    [run, { ...run, at: new Date(now - 26 * 3600000) }, true],
    [{ ...run, at: new Date(now - 15 * 60000) }, run, true],
  ]) {
    const result = await render({}, [], "id", { delivery_run, expire_run });
    assert.equal(
      result.all.some((n) => n.props?.role === "alert"),
      alert,
    );
    assert.match(text(result.tree), /pemulihan/i);
  }
});

test("an accepted reference on UNKNOWN cannot be overridden as NOT_ACCEPTED", async () => {
  const row = job("UNKNOWN", { provider_reference: "fixture-accepted" });
  const f = await render({}, [row]);
  assert.equal(
    f.all.some((n) => n.type === "option" && n.props.value === "NOT_ACCEPTED"),
    false,
  );
  const sql = async (strings) =>
    strings.join("").includes("SELECT") ? [row] : [];
  sql.begin = async (run) => run(sql);
  sql.json = (value) => value;
  const actions = load("../lib/delivery-admin-actions.ts", {
    "next/navigation": {
      redirect: (url) => {
        throw new Error(url);
      },
    },
    zod: require("zod"),
    "@/lib/auth": { requireFinance: async () => ({ id }) },
    "@/lib/db": { db: () => sql },
    "@/lib/providers": { realTransactionsEnabled: () => true },
    "@/lib/delivery-worker": {},
    "@/lib/admin-view": { pageNumber },
  });
  for (const providerReference of ["", row.provider_reference]) {
    const form = new FormData();
    for (const [k, v] of Object.entries({
      id,
      dispatchKey: id,
      reason: "Synthetic provider evidence",
      outcome: "NOT_ACCEPTED",
      providerReference,
    }))
      form.set(k, v);
    await assert.rejects(actions.reconcileDelivery(form), /result=unavailable/);
  }
});

test("delivery status filter accepts only actual statuses and binds the SQL value", async () => {
  for (const status of [
    ...statuses,
    "FAILED' OR true --",
    "constructor",
    "failed",
    ["FAILED", "SENT"],
    "",
  ]) {
    const f = await render({ status });
    const select = f.all.find(
      (n) => n.type === "select" && n.props.name === "status",
    );
    assert.ok(select, "status selector is rendered");
    const expected = statuses.includes(status) ? status : "";
    assert.equal(select.props.defaultValue, expected);
    assert.deepEqual(
      nodes(select)
        .filter((n) => n.type === "option")
        .map((n) => n.props.value),
      ["", ...statuses],
    );
    assert.match(f.query.query, /OR j\.status=\?/);
    assert.ok(f.query.values.includes(expected));
    assert.ok(!f.query.query.includes("OR true"));
  }
});

test("delivery pagination and both action forms preserve validated search context", async () => {
  const params = { q: "Buyer", channel: "EMAIL", status: "FAILED", page: "2" };
  const f = await render(params, [
    job("FAILED", { failure_class: "PERMANENT" }),
    job("UNKNOWN"),
    ...Array.from({ length: 24 }, () => job("READ")),
  ]);
  for (const link of f.all.filter(
    (n) => n.type === "a" && n.props.href.startsWith("/admin/deliveries?"),
  )) {
    const search = new URL(link.props.href, "https://example.test")
      .searchParams;
    for (const key of ["q", "channel", "status"])
      assert.equal(search.get(key), params[key]);
    assert.ok(["1", "3"].includes(search.get("page")));
  }
  for (const action of [retryDelivery, reconcileDelivery]) {
    const form = f.all.find(
      (n) => n.type === "form" && n.props.action === action,
    );
    assert.ok(form, "expected action remains available");
    const hidden = Object.fromEntries(
      nodes(form)
        .filter((n) => n.type === "input" && n.props.type === "hidden")
        .map((n) => [n.props.name, String(n.props.value)]),
    );
    for (const [key, value] of Object.entries(params))
      assert.equal(hidden[key], value);
  }
});

test("delivery guidance follows actual failure, acceptance, OTP and retry states", async () => {
  const cases = [
    [job("UNKNOWN"), /reconcile.*before.*retry/i, false],
    [
      job("SENT", { updated_at: new Date(now - 16 * 60_000) }),
      /confirmation is overdue/i,
      false,
    ],
    [
      job("PROCESSING", { updated_at: new Date(now - 6 * 60_000) }),
      /processing.*five minutes/i,
      false,
    ],
    [
      job("FAILED", { failure_class: "TEMPORARY", attempts: 2 }),
      /automatic retry/i,
      true,
    ],
    [job("FAILED", { failure_class: "PERMANENT" }), /review.*correct/i, true],
    [
      job("FAILED", { failure_class: "PERMANENT", manual_retry_count: 3 }),
      /manual retry limit/i,
      false,
    ],
    [
      job("FAILED", {
        failure_class: "PERMANENT",
        last_manual_retry_at: new Date(now - 60_000),
      }),
      /five minutes.*manual retry/i,
      false,
    ],
    [
      job("FAILED", { failure_class: "PERMANENT", kind: "TICKET_OTP" }),
      /new verification code/i,
      false,
    ],
    [job("DELIVERED"), /delivered.*do not resend/i, false],
    [job("READ"), /read.*do not resend/i, false],
    [job("SIMULATED"), /simulation.*no.*message.*sent/i, false],
  ];
  for (const [row, guidance, canRetry] of cases) {
    const f = await render({}, [row]);
    assert.match(text(f.tree), guidance, row.status);
    assert.equal(
      f.all.some((n) => n.type === "form" && n.props.action === retryDelivery),
      canRetry,
      row.status,
    );
  }
  const indonesian = await render(
    { status: "UNKNOWN" },
    [job("UNKNOWN")],
    "id",
  );
  assert.match(text(indonesian.tree), /Perlu perhatian/);
  assert.match(text(indonesian.tree), /rekonsiliasi/i);
});

test("retry/reconcile redirects retain allowlisted status and q/channel/page on success and unavailable", async () => {
  for (const action of ["retryDelivery", "reconcileDelivery"]) {
    for (const enabled of [true, false]) {
      for (const status of [...statuses, "invalid", "constructor"]) {
        const sql = async (strings) =>
          strings.join("").includes("SELECT")
            ? [{ id, status: "UNKNOWN" }]
            : [];
        sql.begin = async (run) => run(sql);
        sql.json = (value) => value;
        const actions = load("../lib/delivery-admin-actions.ts", {
          "next/navigation": {
            redirect: (url) => {
              throw new Error(url);
            },
          },
          zod: require("zod"),
          "@/lib/auth": { requireFinance: async () => ({ id }) },
          "@/lib/db": { db: () => sql },
          "@/lib/providers": { realTransactionsEnabled: () => enabled },
          "@/lib/delivery-worker": { retryDeliveryJob: async () => true },
          "@/lib/admin-view": { pageNumber },
        });
        const form = new FormData();
        for (const [key, value] of Object.entries({
          id,
          dispatchKey: id,
          reason: "Verified fixture evidence",
          outcome: "READ",
          providerReference: "fixture",
          q: "Buyer",
          channel: "EMAIL",
          page: "2",
          status,
        }))
          form.set(key, value);
        await assert.rejects(actions[action](form), (error) => {
          const url = new URL(error.message, "https://example.test");
          assert.equal(url.pathname, "/admin/deliveries");
          assert.equal(
            url.searchParams.get("status"),
            statuses.includes(status) ? status : "",
          );
          assert.equal(url.searchParams.get("q"), "Buyer");
          assert.equal(url.searchParams.get("channel"), "EMAIL");
          assert.equal(url.searchParams.get("page"), "2");
          assert.equal(
            url.searchParams.get("result"),
            enabled
              ? action === "retryDelivery"
                ? "queued"
                : "reconciled"
              : "unavailable",
          );
          return true;
        });
      }
    }
  }
});

test("empty out-of-range delivery pages return to page one with filters intact", async () => {
  await assert.rejects(
    render({ page: "5", q: "Buyer", channel: "EMAIL", status: "FAILED" }, []),
    (error) => {
      const url = new URL(error.message, "https://example.test");
      assert.equal(url.searchParams.get("page"), "1");
      assert.equal(url.searchParams.get("status"), "FAILED");
      assert.equal(url.searchParams.get("q"), "Buyer");
      return true;
    },
  );
});
