import * as giving from "../lib/giving.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { randomUUID } from "node:crypto";
import { secondaryMessages } from "../lib/secondary-messages.ts";

const DonationForm = () => null;
const jsx = (type, props) => ({ type, props });
function nodes(node) {
  if (!node || typeof node !== "object") return [];
  return [node, ...[node.props?.children].flat(Infinity).flatMap(nodes)];
}
function fixture({ demo = false, ready = false, missing = [], custom = true, locale = "en" } = {}) {
  const calls = [];
  const imports = {
    "node:crypto": { randomUUID },
    "@/app/actions": { submitDemoDonation() {} },
    "next/link": { default: "a" },
    "@/components/donation-form": { DonationForm },
    "@/lib/i18n": { getLocale: async () => locale },
    "@/lib/secondary-messages": { secondaryMessages },
    "@/lib/giving": giving,
    "../contribution.css": {},
    "@/lib/giving-settings": { givingSettings: async () => ({ ...giving.DEFAULT_GIVING, custom }) },
    "@/lib/demo-config": { demoModeEnabled: () => demo },
    "@/lib/event": { contributionTiers: [{ name: "VIP", price: 100000 }] },
    "@/lib/production-readiness": { productionReadiness: async (mode) => {
      calls.push(mode);
      return { ready, missing };
    } },
    "react/jsx-runtime": { jsx, jsxs: jsx },
  };
  const output = ts.transpileModule(readFileSync(new URL("../app/donate/page.tsx", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", output)((name) => {
    assert.ok(name in imports, `Unexpected import: ${name}`);
    return imports[name];
  }, module, module.exports);
  return { calls, render: (tier = "VIP") => module.exports.default({ searchParams: Promise.resolve({ tier }) }) };
}

test("donation page withholds real form and payment instructions whenever readiness blocks sales", async () => {
  for (const locale of ["id", "en"]) {
    for (const reason of ["real_transactions_disabled", "qris_workflow", "private_storage"]) {
      const f = fixture({ locale, missing: [reason] });
      const tree = await f.render();
      assert.deepEqual(f.calls, ["DONATION"]);
      assert.equal(nodes(tree).some(n => n.type === DonationForm || n.type === "form"), false);
      assert.ok(JSON.stringify(tree).includes(secondaryMessages(locale).donate.donationsAreNotOpenYetOfficial));
      assert.equal(nodes(tree).some(n => n.props?.className === "payment-box"), false);
    }
  }
});

test("ready donations retain the selected tier and demo donations bypass real readiness", async () => {
  const ready = fixture({ ready: true });
  const form = nodes(await ready.render()).find(n => n.type === DonationForm);
  assert.equal(form.props.tier, "VIP");
  assert.deepEqual(ready.calls, ["DONATION"]);
  const demo = fixture({ demo: true });
  assert.ok(nodes(await demo.render()).some(n => n.type === "form"));
  assert.deepEqual(demo.calls, []);
});

test("custom gifts respect availability without changing fixed tiers", async () => {
  for (const locale of ["id","en"]) {
    const page = fixture({ready:true, locale});
    const tree = await page.render(giving.CUSTOM_SLUG);
    const form = nodes(tree).find(n=>n.type===DonationForm);
    assert.equal(form.props.tier, "persembahan-sukacita");
    assert.equal(form.props.locale,locale);
    assert.ok(JSON.stringify(tree).includes(locale==="id" ? "tidak termasuk tiket konser" : "does not include a concert ticket"));
    const off=fixture({ready:true,custom:false,locale});
    assert.ok(!nodes(await off.render(giving.CUSTOM_SLUG)).some(n=>n.type===DonationForm));
    assert.ok(nodes(await off.render()).some(n=>n.type===DonationForm && n.props.tier==="VIP"));
    const demo = await fixture({demo:true,locale}).render(giving.CUSTOM_SLUG);
    assert.ok(nodes(demo).some(n=>n.props?.name==="locale" && n.props.value===locale));
  }
});
