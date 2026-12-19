import * as scheduleData from "../lib/schedule.ts";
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
async function render(
  kind,
  status,
  deliveries = [],
  tickets = [],
  submission,
  expired = false,
  locale = "en",
  overrides = {},
) {
  const queries = [];
  let expiryCalls = 0;
  const imports = {
    "@/lib/orders": { expireReservations: async (target) => { assert.equal(target,id); expiryCalls++; return 0; } },
    "@/lib/production-readiness": { productionReadiness: async () => ({ ready: true }) },
    "@/lib/ticket-availability": { ticketAvailability: () => ({ active: true, available: 1 }) },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "next/link": { default: "a" },
    "next/navigation": {
      notFound() {
        throw Error("NOT_FOUND");
      },
    },
    zod: require("zod"),
    "@/components/status-refresh": { StatusRefresh },
    "@/components/payment-success": { PaymentSuccess },
    "@/components/organizer-support": { OrganizerSupport },
    "@/lib/buyer-order": {
      orderAccessToken: () => undefined,
      orderAccessHash: () => null,
      guestAccessMatches: () => false,
    },
    "@/lib/buyer-access": { paymentProofError: () => undefined },
    "@/lib/auth": { currentUser: async () => ({ id }) },
    "@/lib/guest": {
      guestOrderTokenHash: async () => null,
      guestDonationTokenHash: async () => null,
    },
    "@/lib/i18n": { getLocale: async () => locale },
    "@/lib/demo-config": { demoModeEnabled: () => false },
    "@/lib/uat-policy": { isUatMode: () => false },
    "@/lib/schedule": scheduleData,
    "@/lib/locale-format": { formatRupiah: String },
    "@/lib/delivery-labels": { deliveryStatus: String },
    "@/lib/db": {
      db: () => async (strings) => {
        const sql = strings.join("?");
        queries.push(sql);
        if (/FROM (orders|donations) WHERE/.test(sql))
          return [
            {
              id,
              status,
              total: 100,
              amount: 100,
              expired,
              verified_at: new Date(),
              ...(typeof overrides==="function"?overrides(expiryCalls):overrides),
              server_now: new Date(),
              rejections: 0,
              expires_at: new Date(),
            },
          ];
        if (sql.includes("FROM payment_exceptions p LEFT JOIN payment_help_requests")) return [];
        if (sql.includes("FROM ticket_classes c WHERE c.id IN"))
          return [{ id, event_id: id, mode: "VENUE", price: 100, name: "Gold", max_per_order: 1 }];
        if (sql.includes("FROM ticket_inventory")) return tickets;
        if (sql.includes("FROM order_items"))
          return [
            {
              mode: "VENUE",
              class_id: id,
              purchased_event: id,
              pdf_units_per_unit: 1,
              name: "Gold",
              quantity: 1,
              unit_price: 100,
            },
          ];
        if (sql.includes("FROM delivery_jobs")) return deliveries;
        if (sql.includes("FROM payment_submissions"))
          return submission ? [submission] : [];
        throw Error(sql);
      },
    },
  };
  const code = ts.transpileModule(
    readFileSync(
      new URL(`../app/${kind}/[id]/page.tsx`, import.meta.url),
      "utf8",
    ),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
      },
    },
  ).outputText;
  const loaded = { exports: {} };
  new Function("require", "module", "exports", code)(
    (name) => imports[name] ?? {},
    loaded,
    loaded.exports,
  );
  return {
    queries,
    get expiryCalls() { return expiryCalls; },
    tree: nodes(
      await loaded.exports.default({
        params: Promise.resolve({ id }),
        searchParams: Promise.resolve({}),
      }),
    ),
  };
}

for (const kind of ["orders", "donations"]) {
  const approved = kind === "orders" ? "CONFIRMED" : "VERIFIED";
  test(`${kind}: review polls; rejected/pending proof forms and closed records do not`, async () => {
    const review = await render(kind, "PAYMENT_REVIEW", [], [], {
      status: "SUBMITTED",
    });
    assert.equal(review.tree.filter((n) => n.type === StatusRefresh).length, 1);
    assert.equal(review.expiryCalls, 0);
    assert.equal(
      review.tree.some((n) => n.type === "form"),
      false,
    );
    for (const status of [
      "PENDING",
      "PAYMENT_REJECTED",
      "REJECTED",
      "EXPIRED",
      "REFUNDED",
    ]) {
      const f = await render(
        kind,
        status,
        [],
        [],
        { status: "REJECTED" },
        ["EXPIRED", "REFUNDED"].includes(status),
      );
      assert.equal(f.expiryCalls, Number(kind === "orders" && status === "EXPIRED"));
      assert.equal(
        f.tree.some((n) => n.type === StatusRefresh),
        false,
      );
    }
  });
  test(`${kind}: approval starts fulfillment polling even before jobs/tickets exist`, async () => {
    const f = await render(kind, approved);
    assert.equal(
      f.tree.find((n) => n.type === StatusRefresh).props.settled,
      false,
    );
    const review = await render(kind, "PAYMENT_REVIEW", [], [], {
      status: "SUBMITTED",
    });
    assert.notEqual(
      f.tree.find((n) => n.type === StatusRefresh).key,
      review.tree.find((n) => n.type === StatusRefresh).key,
    );
  });
  test(`${kind}: forwards the page locale to status refresh`, async () => {
    for (const locale of ["id", "en"]) {
      const f = await render(kind, approved, [], [], undefined, false, locale);
      assert.equal(
        f.tree.find((n) => n.type === StatusRefresh).props.locale,
        locale,
      );
    }
  });
  test(`${kind}: confirmation/downloads survive failed delivery; SENT still polls, terminal delivery backs off`, async () => {
    for (const status of [
      "PENDING",
      "PROCESSING",
      "SENT",
      "FAILED",
      "UNKNOWN",
      "DELIVERED",
      "READ",
    ]) {
      const f = await render(
        kind,
        approved,
        [{ channel: "EMAIL", status }],
        [{ id, name: "Gold" }],
      );
      assert.equal(
        f.tree.find((n) => n.type === StatusRefresh).props.settled,
        ["FAILED", "UNKNOWN", "DELIVERED", "READ"].includes(status),
      );
      assert.ok(
        f.tree.some(
          (n) =>
            n.type === "a" &&
            n.props.href.includes(
              kind === "orders" ? "/api/tickets/" : "/receipt",
            ),
        ),
      );
      if (kind === "orders")
        assert.ok(f.tree.some((n) => n.type === PaymentSuccess));
    }
  });
}
test("missing venue tickets keep fulfillment polling active even when delivery is terminal", async () => {
  const f = await render("orders", "CONFIRMED", [
    { channel: "EMAIL", status: "DELIVERED" },
  ]);
  assert.equal(
    f.tree.find((n) => n.type === StatusRefresh).props.settled,
    false,
  );
  assert.ok(f.tree.some((n) => n.type === PaymentSuccess));
});
test("order organizer support stays available without advertising a bearer link", async () => {
  const f = await render("orders", "CONFIRMED");
  assert.equal(f.tree.find(n=>n.type===OrganizerSupport).props.locale,"en");
  assert.ok(!JSON.stringify(f.tree).includes("?access="));
});
test("order re-reads after scoped expiry when approval wins",async()=>{
 const f=await render("orders","PENDING",[],[],undefined,true,"en",calls=>calls?{status:"CONFIRMED"}:{});
 assert.equal(f.expiryCalls,1);
 assert.ok(f.tree.some(n=>n.type===PaymentSuccess));
 assert.ok(!f.tree.some(n=>n.type==="form"));
});
test("only verified eligible donations offer the receipt, including moderated names",async()=>{
 for(const [overrides,eligible] of [[{excluded_at:new Date()},false],[{verified_at:null},false],[{moderated:true,excluded_at:null},true]]){
 const f=await render("donations","VERIFIED",[],[],undefined,false,"en",overrides);
 assert.equal(f.tree.some(n=>n.type==="a"&&n.props.href.includes("/receipt")),eligible);
 }
});
test("donation delivery query selects latest job per channel and verification overrides stale submission", async () => {
  const f = await render("donations", "VERIFIED", [], [], {
    status: "SUBMITTED",
  });
  assert.match(
    f.queries.find((sql) => sql.includes("FROM delivery_jobs")),
    /DISTINCT ON \(channel\).*created_at DESC,id DESC/,
  );
  assert.ok(f.tree.some((n) => n.type === StatusRefresh));
  assert.ok(
    f.tree.some((n) => n.type === "a" && n.props.href.includes("/receipt")),
  );
});

function refreshFixture({
  pending = false,
  online = true,
  forms = [],
  locale,
} = {}) {
  let refreshes = 0,
    feedback = null;
  const listeners = new Map();
  const document = {
    forms,
    visibilityState: "visible",
    activeElement: null,
    addEventListener: (name, listener) => listeners.set(name, listener),
    removeEventListener() {},
  };
  const imports = {
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "next/navigation": {
      useRouter: () => ({
        refresh: () => {
          refreshes++;
        },
      }),
    },
    react: {
      useRef: (value) => ({ current: value }),
      useCallback: (callback) => callback,
      useState: () => [
        feedback,
        (value) => {
          feedback = value;
        },
      ],
      useTransition: () => [pending, (callback) => callback()],
      useEffect: (callback) => {
        callback();
      },
    },
  };
  const code = ts.transpileModule(
    readFileSync(
      new URL("../components/status-refresh.tsx", import.meta.url),
      "utf8",
    ),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
      },
    },
  ).outputText;
  const loaded = { exports: {} };
  class Form {}
  new Function(
    "require",
    "module",
    "exports",
    "document",
    "navigator",
    "window",
    "HTMLFormElement",
    "Element",
    "setTimeout",
    "clearTimeout",
    code,
  )(
    (name) => imports[name],
    loaded,
    loaded.exports,
    document,
    { onLine: online },
    { addEventListener() {}, removeEventListener() {} },
    Form,
    class {},
    () => 0,
    () => {},
  );
  const render = () => nodes(loaded.exports.StatusRefresh({ locale }));
  const tree = render();
  return {
    button: tree.find((n) => n.type === "button"),
    status: tree.find((n) => n.props.role === "status"),
    refreshes: () => refreshes,
    feedback: () =>
      render().find((n) => n.props.role === "status").props.children,
    submit: () => listeners.get("submit")({ target: forms[0], type: "submit" }),
    Form,
    document,
  };
}

test("manual refresh defaults to Indonesian, uses one language and prevents overlapping requests", () => {
  for (const [locale, label, pending] of [
    [undefined, "Perbarui Status", "Memperbarui status…"],
    ["id", "Perbarui Status", "Memperbarui status…"],
    ["en", "Refresh status", "Refreshing status…"],
  ]) {
    const idle = refreshFixture({ locale });
    assert.equal(idle.button.props.type, "button");
    assert.equal(idle.button.props.children, label);
    idle.button.props.onClick();
    idle.button.props.onClick();
    assert.equal(idle.refreshes(), 1, "same-tick clicks cannot overlap");
    const busy = refreshFixture({ pending: true, locale });
    assert.equal(busy.button.props.disabled, true);
    assert.equal(busy.button.props["aria-busy"], true);
    assert.equal(busy.status.props.children, pending);
    assert.equal(busy.button.props.children, pending);
    busy.button.props.onClick();
    assert.equal(busy.refreshes(), 0);
  }
});

test("manual refresh refuses offline, focused, file and submitted forms with useful feedback", () => {
  const offline = refreshFixture({ online: false, locale: "en" });
  offline.button.props.onClick();
  assert.equal(offline.refreshes(), 0);
  assert.match(offline.feedback(), /reconnect/);
  for (const protection of ["focus", "file", "submit"]) {
    const forms = [];
    const f = refreshFixture({ forms, locale: "en" });
    const form = Object.assign(new f.Form(), {
      contains: () => protection === "focus",
      querySelectorAll: () => (protection === "file" ? [{ files: [{}] }] : []),
    });
    forms.push(form);
    if (protection === "submit") f.submit();
    f.button.props.onClick();
    assert.equal(f.refreshes(), 0, protection);
    assert.match(f.feedback(), /drafts, files and submissions/);
  }
});
