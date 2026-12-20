import * as giving from "../lib/giving.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";

const initialKey = "11111111-1111-4111-8111-111111111111";
const source = (file) =>
  readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
function load(file, imports = {}, extra = "") {
  const code = ts.transpileModule(source(file) + extra, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  new Function("require", "exports", code)((name) => {
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (name in imports) return imports[name];
    throw new Error(`Unexpected import: ${name}`);
  }, exports);
  return exports;
}
function environment() {
  const values = new Map();
  const events = new EventTarget();
  globalThis.sessionStorage = {
    getItem: (k) => values.get(k) ?? null,
    setItem: (k, v) => values.set(k, v),
  };
  globalThis.window = events;
  return values;
}
const messages = load("lib/secondary-messages.ts",{"./schedule.ts":await import("../lib/schedule.ts")});
function donationModule(react = {}, action = async () => "INVALID_INPUT") {
  return load(
    "components/donation-form.tsx",
    {
      react,
      "next/navigation": {
        unstable_rethrow: (e) => {
          if (e?.digest?.startsWith("NEXT_REDIRECT")) throw e;
        },
      },
      "@/lib/giving": giving,
      "@/lib/buyer-checkout": { submitDonationWithFeedback: action },
      "@/lib/event": {
        contributionTiers: [{ name: "Pilar Iman", price: 2000000 }],
      },
      "@/lib/secondary-messages": messages,
    },
    "\nexport { emptyDraft, prepareSubmission };",
  );
}
function form(fields = {}) {
  const f = new FormData();
  for (const [k, v] of Object.entries({
    name: "Buyer",
    phone: "081234567890",
    email: "buyer@example.com",
    amount: "100000",
    ...fields,
  }))
    f.set(k, v);
  return f;
}
function nodes(node) {
  if (!node || typeof node !== "object") return [];
  return [node, ...[node.props?.children].flat(Infinity).flatMap(nodes)];
}
function hooks(root = null) {
  const effects = [],
    states = [];
  let action;
  return {
    effects,
    states,
    get action() {
      return action;
    },
    react: {
      useCallback: (fn) => fn,
      useRef: (initial) => ({ current: root ?? initial }),
      useEffect: (fn) => effects.push(fn),
      useState: (value) => {
        const i = states.length;
        states.push(typeof value === "function" ? value() : value);
        return [
          states[i],
          (v) => {
            states[i] = v;
          },
        ];
      },
      useSyncExternalStore: (_, snapshot) => snapshot(),
      useActionState: (fn) => {
        action = fn;
        return ["", fn, false];
      },
    },
  };
}

test("retry credentials stay local to one attempt and rotate on changed details",()=>{
 const mod=donationModule(),draft=mod.emptyDraft(initialKey);
 const first=form();
 mod.prepareSubmission(draft,first);
 const retry=form({locale:"en"});
 mod.prepareSubmission(draft,retry);
 assert.match(draft.recoveryToken,/^[A-Za-z0-9_-]{43}$/);
 for(const key of ["idempotencyKey","recoveryToken"]) assert.equal(first.get(key),retry.get(key));
 for(const change of [{items:"cart"},{tier:"tier"},{email:"another@example.org"}]){
 const before={...draft};
 mod.prepareSubmission(draft,form(change));
 assert.notEqual(before.idempotencyKey,draft.idempotencyKey);
 assert.notEqual(before.recoveryToken,draft.recoveryToken);
 }
});
test("same-name buyers never inherit contacts or retry credentials in either form",()=>{
 const values=environment();
 for(const scope of ["checkout","donation"]){
 const key="sof_"+scope+"_draft_v1";
 values.set(key,JSON.stringify({name:"Maria",phone:"081234567890",email:"private@example.com",recoveryToken:"x".repeat(43)}));
 const h=hooks(), mod=donationModule(h.react);
 const first=mod.useBuyerDraft(scope,initialKey);
 first.update({name:"Maria",phone:"081234567890",email:"private@example.com"});
 first.prepare(form());
 const second=mod.useBuyerDraft(scope,initialKey);
 second.update({name:"Maria"});
 for(const field of ["phone","email","recoveryToken","signature"])assert.equal(h.states.at(-1)[field],"");
 }
});
test("donation tier is read-only and both forms send recovery fields through action-state wrappers", async () => {
  environment();
  const h = hooks();
  let sent;
  const mod = donationModule(h.react, async (_, f) => {
    sent = f;
    return "STOCK_UNAVAILABLE";
  });
  const tree = mod.DonationForm({
    locale: "en",
    tier: "Pilar Iman",
    idempotencyKey: initialKey,
  });
  const inputs = nodes(tree).filter((n) => n.type === "input");
  assert.equal(
    inputs.find((n) => n.props.name === "amount").props.readOnly,
    true,
  );
  assert.equal(
    inputs.find((n) => n.props.name === "amount").props.value,
    2000000,
  );
  for (const field of ["idempotencyKey", "recoveryToken", "website"])
    assert.ok(inputs.some((n) => n.props.name === field));
  assert.equal(await h.action("", form()), "STOCK_UNAVAILABLE");
  assert.match(sent.get("recoveryToken"), /^[A-Za-z0-9_-]{43}$/);
  const offline = hooks(),
    offlineMod = donationModule(offline.react, async () => {
      throw Error("offline");
    });
  offlineMod.DonationForm({ locale: "id", idempotencyKey: initialKey });
  assert.equal(await offline.action("", form()), "REQUEST_FAILED");
  const redirect = hooks(),
    redirectMod = donationModule(redirect.react, async () => {
      throw { digest: "NEXT_REDIRECT;replace;/donations/id;307;" };
    });
  redirectMod.DonationForm({ locale: "id", idempotencyKey: initialKey });
  await assert.rejects(redirect.action("", form()), (e) =>
    e.digest.startsWith("NEXT_REDIRECT"),
  );
  const checkout = source("components/checkout-cart.tsx");
  assert.match(checkout, /useActionState/);
  assert.match(checkout, /reserveWithFeedback/);
  for (const field of ["idempotencyKey", "recoveryToken", "website"])
    assert.ok(checkout.includes(`name="${field}"`));
});

test("customer feedback codes are localized without exposing unknown server text", () => {
  for (const code of [
    "INVALID_INPUT",
    "RATE_LIMITED",
    "ACTIVE_RESERVATION_LIMIT",
    "REQUEST_CONFLICT",
    "SALES_NOT_READY",
    "STOCK_UNAVAILABLE",
    "REQUEST_FAILED",
  ]) {
    assert.notEqual(
      messages.customerFeedback("id", code),
      messages.customerFeedback("en", code),
    );
    assert.notEqual(messages.customerFeedback("en", code), code);
  }
  assert.equal(
    messages.customerFeedback("en", "private database error"),
    messages.customerFeedback("en", "REQUEST_FAILED"),
  );
});

test("proof preview validates selection and revokes replaced/unmounted object URLs; copy handles denial", async () => {
  environment();
  let valid = "";
  const input = new EventTarget();
  input.files = [];
  input.setCustomValidity = (text) => {
    valid = text;
  };
  const root = {
    closest: () => ({
      querySelector: (selector) =>
        selector.includes('type="file"')
          ? input
          : { value: "abcdef12-1234-4123-8123-123456789012" },
    }),
  };
  const h = hooks(root),
    revoked = [];
  const originalCreate = URL.createObjectURL,
    originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = (f) => `blob:${f.name}`;
  URL.revokeObjectURL = (url) => revoked.push(url);
  try {
    const mod = load("components/qris-payment.tsx", {
      react: h.react,
      "lucide-react": {},
      "next/image": { default: "img" },
    });
    const tree = mod.QrisPayment({ amount: 100000, locale: "en" });
    const cleanup = h.effects[1]();
    input.files = [new File(["image"], "proof.png", { type: "image/png" })];
    input.dispatchEvent(new Event("change"));
    assert.equal(h.states[2].url, "blob:proof.png");
    input.files = [new File(["text"], "bad.txt", { type: "text/plain" })];
    input.dispatchEvent(new Event("change"));
    assert.ok(valid.includes("4 MB"));
    assert.equal(h.states[2], null);
    assert.ok(revoked.includes("blob:proof.png"));
    input.files = [new File(["image"], "new.png", { type: "image/png" })];
    input.dispatchEvent(new Event("change"));
    cleanup();
    assert.ok(revoked.includes("blob:new.png"));
    const copied = [];
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { clipboard: { writeText: async (value) => copied.push(value) } },
    });
    const buttons = nodes(tree).filter((n) => n.type === "button");
    await buttons[0].props.onClick();
    await buttons[1].props.onClick();
    assert.deepEqual(copied, ["100000", "ABCDEF12"]);
    navigator.clipboard.writeText = async () => {
      throw Error("denied");
    };
    await buttons[0].props.onClick();
    assert.equal(h.states[1], true);
  } finally {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

test("reservation countdown refreshes once at expiry and clears its only interval", () => {
  environment();
  const originalNow = Date.now;
  let now = 1000,
    ticks,
    refreshes = 0,
    clears = 0,
    intervals = 0;
  Date.now = () => now;
  window.setInterval = (fn) => {
    ticks = fn;
    intervals++;
    return 1;
  };
  window.clearInterval = () => {
    clears++;
  };
  try {
    const h = hooks();
    const mod = load("components/reservation-countdown.tsx", {
      react: h.react,
      "next/navigation": { useRouter: () => ({ refresh: () => refreshes++ }) },
    });
    mod.ReservationCountdown({
      expiresAt: new Date(2000).toISOString(),
      locale: "en",
    });
    const cleanup = h.effects[0]();
    now = 2001;
    ticks();
    ticks();
    assert.equal(intervals, 1);
    assert.equal(refreshes, 1);
    cleanup();
    assert.ok(clears > 0);
  } finally {
    Date.now = originalNow;
  }
});

test("verified receipts retain program, amount and language for downloads and email", async () => {
  const pdf = await import("pdf-lib");
  for (const locale of ["id", "en"]) {
    const details = { locale, contribution_tier: giving.CUSTOM_NAME };
    const { renderDonationReceipt } = load("lib/donation-receipts.ts", {
      "server-only": {},
      "@/lib/event-content": { eventOrganizer: "Symphony of Faith" },
      "@/lib/db": { db: () => async () => [details] },
      "@/lib/guest": {},
      "pdf-lib": pdf,
    });
    const donation = {
      id: initialKey,
      amount: "12345",
      verified_at: new Date(),
    };
    for (const input of [donation, { ...donation, ...details }]) {
      const receipt = await pdf.PDFDocument.load(
        await renderDonationReceipt(input),
      );
      assert.equal(receipt.getPageCount(), 1);
      assert.ok(
        receipt
          .getTitle()
          .startsWith(
            locale === "en" ? "Contribution receipt" : "Bukti kontribusi",
          ),
      );
      const content = receipt.getPage(0).node.Contents().lookup(0);
      const commands = Buffer.from(
        pdf.decodePDFRawStream(content).decode(),
      ).toString();
      for (const label of ["Persembahan Sukacita", "Rp12.345"]) {
        assert.ok(
          commands.includes(Buffer.from(label).toString("hex").toUpperCase()),
        );
      }
    }
  }
});

test("reorder confirms even an empty cart, rejects stale checks and commits once", async()=>{
 const original=globalThis.confirm;
 try{
 for(const [cart,confirm,allowed,expected] of [[{},false,true,0],[{other:2},false,true,0],[{other:1},true,false,0],[{},true,true,1],[{other:1},true,true,1]]){
 let writes=0,pushes=0;
 globalThis.confirm=()=>confirm;
 const {Reorder}=load("components/payment-help.tsx",{
 react:hooks().react,
 "next/navigation":{useRouter:()=>({refresh(){},push(path){assert.equal(path,"/checkout");pushes++}})},
 "./payment-time":{}, "@/lib/payment-help":{},
 "@/lib/cart":{readCart:()=>cart,saveCart(value){assert.deepEqual(value,{gold:1});writes++}},
 });
 const button=nodes(Reorder({en:true,cart:{gold:1},check:async()=>allowed})).find(n=>n.type==="button");
 await Promise.all([button.props.onClick(),button.props.onClick()]);
 assert.equal(writes,expected);assert.equal(pushes,expected);
 }
 }finally{globalThis.confirm=original;}
});

test("both checkout redirects discard the bearer before leaving the server",async()=>{
 const navigation=await import("next/navigation.js");
 const id=crypto.randomUUID();
 for(const [fn,kind] of [["reserveWithFeedback","orders"],["submitDonationWithFeedback","donations"]]){
 const mod=load("lib/buyer-checkout.ts",{
 "next/navigation":navigation,
 "next/dist/client/components/redirect":await import("next/dist/client/components/redirect.js"),
 "next/dist/client/components/redirect-error":await import("next/dist/client/components/redirect-error.js"),
 "@/app/actions":{[fn]:async()=>navigation.redirect("/"+kind+"/"+id+"?access=secret")},
 });
 await assert.rejects(mod[fn]("",form()),e=>e.digest==="NEXT_REDIRECT;replace;/"+kind+"/"+id+";307;");
 }
});
