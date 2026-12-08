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
function fixture({ demo = false, ready = false, missing = [], locale = "en" } = {}) {
  const calls = [];
  const imports = {
    "node:crypto": { randomUUID },
    "@/app/actions": { submitDemoDonation() {} },
    "next/link": { default: "a" },
    "@/components/donation-form": { DonationForm },
    "@/lib/i18n": { getLocale: async () => locale },
    "@/lib/secondary-messages": { secondaryMessages },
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
  return { calls, render: () => module.exports.default({ searchParams: Promise.resolve({ tier: "VIP" }) }) };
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
