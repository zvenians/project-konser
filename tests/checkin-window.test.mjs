import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { checkinWindowInput, parseWibInput, wibInputValue } from "../lib/checkin-window.ts";

const eventId = "11111111-1111-4111-8111-111111111111";
const valid = { eventId, opensAt: "2027-02-07T17:00", closesAt: "2027-02-07T23:00" };
function load(file, imports) {
  const code = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  new Function("require", "exports", code)((name) => {
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    assert.ok(name in imports, `Unexpected import: ${name}`);
    return imports[name];
  }, exports);
  return exports;
}

test("WIB input is explicit UTC+7, preserves seconds and rejects calendar rollovers", () => {
  assert.equal(parseWibInput("2027-02-07T17:00"), "2027-02-07T10:00:00.000Z");
  assert.equal(parseWibInput("2028-02-29T00:01:02"), "2028-02-28T17:01:02.000Z");
  assert.equal(wibInputValue("2027-02-07T10:00:05Z"), "2027-02-07T17:00:05");
  for (const input of ["", "2027-02-29T17:00", "2027-04-31T17:00", "2027-02-07T24:00", "2027-02-07T17:60", "2027-02-07T17:00Z", "2027-02-07T17:00+08:00"])
    assert.equal(parseWibInput(input), undefined, input);
  assert.equal(checkinWindowInput.parse(valid).opensAt, "2027-02-07T10:00:00.000Z");
  for (const input of [{ ...valid, eventId: "invalid" }, { ...valid, opensAt: "" }, { ...valid, closesAt: valid.opensAt }, { ...valid, closesAt: "2027-02-06T12:00" }])
    assert.equal(checkinWindowInput.safeParse(input).success, false);
});

function actionHarness({ role = "ADMIN", adminPresent = true, eventPresent = true, failure = false } = {}) {
  const calls = [], refreshed = [];
  const tx = async (strings, ...values) => {
    const query = strings.join("?");
    calls.push({ query, values });
    if (failure) throw new Error("synthetic failure");
    if (query.includes("FROM users")) return adminPresent ? [{ id: "actor" }] : [];
    if (query.includes("FROM events")) return eventPresent ? [{ checkin_opens_at: "before-open", checkin_closes_at: "before-close" }] : [];
    return [];
  };
  tx.json = (value) => value;
  const { saveCheckinWindow } = load("app/admin/check-in/actions.ts", {
    "next/cache": { revalidatePath: (path) => refreshed.push(path) },
    "@/lib/auth": { currentUser: async () => role ? { id: "actor", role } : null },
    "@/lib/db": { db: () => ({ begin: (callback) => callback(tx) }) },
    "@/lib/demo-config": { demoModeEnabled: () => false },
    "@/lib/logger": { serverLog: () => {} },
    "@/lib/checkin-window": { checkinWindowInput },
  });
  return { save: (fields = valid) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    return saveCheckinWindow({}, form);
  }, calls, refreshed };
}

test("window edits are ADMIN-only, including direct action calls and a revoked admin", async () => {
  for (const role of [null, "CUSTOMER", "CHECK_IN", "FINANCE", "STREAM_OPERATOR"]) {
    const action = actionHarness({ role });
    assert.deepEqual(await action.save(), { code: "forbidden" });
    assert.equal(action.calls.length, 0);
  }
  const action = actionHarness({ adminPresent: false });
  assert.deepEqual(await action.save(), { code: "forbidden" });
  assert.equal(action.calls.length, 1);
});

test("window action validates dates/order, saves only check-in fields and audits atomically", async () => {
  const action = actionHarness();
  assert.deepEqual(await action.save({ ...valid, opensAt: "" }), { code: "invalidDate" });
  assert.deepEqual(await action.save({ ...valid, closesAt: valid.opensAt }), { code: "invalidOrder" });
  assert.equal(action.calls.length, 0);
  assert.deepEqual(await action.save(), { code: "saved" });
  const update = action.calls.find(({ query }) => query.startsWith("UPDATE events"));
  assert.deepEqual(update.values, ["2027-02-07T10:00:00.000Z", "2027-02-07T16:00:00.000Z", eventId]);
  assert.doesNotMatch(update.query, /\b(starts_at|ends_at)\b/);
  assert.ok(action.calls.some(({ query }) => query.includes("FOR UPDATE")));
  assert.ok(action.calls.some(({ query }) => query.includes("SET_CHECKIN_WINDOW")));
  assert.deepEqual(action.refreshed, ["/admin/check-in"]);
  const missing = actionHarness({ eventPresent: false });
  assert.deepEqual(await missing.save(), { code: "missing" });
  assert.equal(missing.calls.some(({ query }) => query.startsWith("UPDATE")), false);
  assert.deepEqual(await actionHarness({ failure: true }).save(), { code: "unexpected" });
});

test("check-in operators get read-only windows; admins get per-event forms", async () => {
  for (const role of ["CHECK_IN", "ADMIN"]) {
    const WindowForm = () => null;
    const { default: Page } = load("app/admin/check-in/page.tsx", {
      "next/link": { default: () => null },
      "@/lib/admin-access": { staffPage: async () => ({ role }) },
      "@/lib/db": { db: () => async (strings) => strings.join("").includes("FROM events")
        ? [{ id: eventId, title: "Concert", checkin_opens_at: "2027-02-07T10:00:00Z", checkin_closes_at: "2027-02-07T16:00:00Z" }] : [] },
      "@/lib/demo-config": { demoModeEnabled: () => false },
      "@/lib/i18n": { getLocale: async () => "en" },
      "@/lib/admin-view": { dateWib: (value) => value + " WIB", pageNumber: () => 1 },
      "@/components/demo-check-in": { DemoCheckIn: () => null },
      "@/lib/checkin-window": { wibInputValue },
      "./window-form": { CheckinWindowForm: WindowForm },
    });
    const tree = await Page({ searchParams: Promise.resolve({}) });
    function nodes(node) { return !node || typeof node !== "object" ? [] : [node, ...[node.props?.children].flat(Infinity).flatMap(nodes)]; }
    assert.equal(nodes(tree).filter((node) => node.type === WindowForm).length, role === "ADMIN" ? 1 : 0);
    assert.match(JSON.stringify(tree), /WIB/);
  }
});

test("manual and camera scans show distinct localized closed, invalid and duplicate outcomes", async () => {
  const originalFetch = globalThis.fetch, originalWindow = globalThis.window;
  try {
    for (const camera of [false, true]) for (const locale of ["id", "en"]) {
      const messages = [];
      const callbacks = [], effects = [];
      let stateIndex = 0, refIndex = 0, timer, resultCode = "CHECK_IN_CLOSED";
      const scanned = [];
      globalThis.fetch = async (_url, options) => {
        scanned.push(JSON.parse(options.body).barcode);
        return { ok: false, json: async () => ({ code: resultCode }) };
      };
      globalThis.window = {
        BarcodeDetector: class { async detect() { return [{ rawValue: "official-original-qr" }]; } },
        setInterval: (callback) => { timer = callback; return 1; }, clearInterval() {},
      };
      const { DemoCheckIn } = load("components/demo-check-in.tsx", {
        react: {
          useState: (initial) => {
            const index = stateIndex++;
            return [index === 0 ? "official-original-qr" : index === 2 ? camera : initial, (value) => { if (index === 1) messages.push(value); }];
          },
          useRef: () => ({ current: refIndex++ === 0 ? {} : refIndex === 2 ? { getTracks: () => [] } : false }),
          useCallback: (callback) => { callbacks.push(callback); return callback; },
          useEffect: (callback) => effects.push(callback),
        },
        "next/navigation": { useRouter: () => ({ refresh() {} }) },
        "@/lib/qr-camera": { createCameraQrReader: async () => async () => "official-original-qr" },
        "lucide-react": { Camera: () => null, ScanLine: () => null },
        sonner: { toast: { success() {}, error() {} } },
      });
      const tree = DemoCheckIn({ locale, demo: false });
      if (camera) { effects[0](); await timer(); }
      else { tree.props.onSubmit({ preventDefault() {} }); await new Promise((resolve) => setImmediate(resolve)); }
      assert.deepEqual(scanned, ["official-original-qr"]);
      assert.match(messages.at(-1), locale === "en" ? /Outside the check-in window/ : /Di luar jadwal check-in/);
      for (const code of ["INVALID", "ALREADY_USED", "SERVICE_UNAVAILABLE"]) {
        resultCode = code;
        await callbacks[1]("official-original-qr");
        assert.match(messages.at(-1), code === "SERVICE_UNAVAILABLE" ? (locale === "en" ? /Check the history/ : /Periksa riwayat/) : code === "INVALID" ? (locale === "en" ? /not found/ : /tidak dikenal/) : (locale === "en" ? /already been used/ : /sudah digunakan/));
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});
