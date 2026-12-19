import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createServer } from "node:http";
import ts from "typescript";
import { chromium } from "playwright";

// Exercise the owned client components with real React and browser storage, without database writes.
const require = createRequire(import.meta.url);
const sources = {};
for (const [id, pkg, file] of [
  ["react", "react", "react.development.js"],
  ["react/jsx-runtime", "react", "react-jsx-runtime.development.js"],
  ["react-dom", "react-dom", "react-dom.development.js"],
  ["react-dom/client", "react-dom", "react-dom-client.development.js"],
  ["scheduler", "scheduler", "scheduler.development.js"],
])
  sources[id] = readFileSync(
    join(dirname(require.resolve(`${pkg}/package.json`)), "cjs", file),
    "utf8",
  );
for (const [id, file] of [
  ["@/lib/giving", "lib/giving.ts"],
  ["./schedule.ts", "lib/schedule.ts"],
  ["@/lib/secondary-messages", "lib/secondary-messages.ts"],
  ["@/components/donation-form", "components/donation-form.tsx"],
  ["checkout", "components/checkout-cart.tsx"],
  ["qris", "components/qris-payment.tsx"],
])
  sources[id] = ts.transpileModule(
    readFileSync(new URL(`../${file}`, import.meta.url), "utf8"),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        target: ts.ScriptTarget.ES2022,
      },
    },
  ).outputText;
sources["next/navigation"] =
  `exports.unstable_rethrow = e => { if(e?.digest?.startsWith('NEXT_REDIRECT')) throw e; };`;
sources["next/link"] = `module.exports = 'a';`;
sources["next/image"] =
  `module.exports = ({unoptimized, ...props}) => require('react').createElement('img', props);`;
sources["lucide-react"] =
  `exports.ArrowRight = exports.Minus = exports.Plus = exports.Copy = exports.Check = exports.Download = () => null;`;
sources["@/lib/event"] =
  `exports.contributionTiers = [{name:'Pilar Iman',price:2000000}];`;
sources["@/lib/cart"] =
  `exports.useCart = () => [{'11111111-1111-4111-8111-111111111111':1}, () => {}];`;
sources["@/lib/locale-format"] =
  `exports.formatRupiah = n => 'Rp'+n.toLocaleString('id-ID');`;
sources["@/lib/buyer-checkout"] =
  `exports.reserveWithFeedback = exports.submitDonationWithFeedback = async (_, form) => {
  window.submissions.push(Object.fromEntries(form)); return 'INVALID_INPUT';
};`;
const bundle = `window.process={env:{NODE_ENV:'development'}};window.submissions=[];
const sources=${JSON.stringify(sources)}, cache={};
function require(id){if(cache[id])return cache[id].exports;const m=cache[id]={exports:{}};new Function('require','module','exports',sources[id])(require,m,m.exports);return m.exports;}
const React=require('react');const root=require('react-dom/client').createRoot(document.getElementById('root'));
window.renderForm=(locale='en',tier,kind='donation')=>root.render(React.createElement(kind==='checkout'?require('checkout').CheckoutCart:require('@/components/donation-form').DonationForm,{locale,tier,giving:{min:1,max:10000000},idempotencyKey:crypto.randomUUID(),options:[{id:'11111111-1111-4111-8111-111111111111',name:'GOLD',mode:'VENUE',price:500000,available:10,active:true}]}));
window.renderQris=()=>root.render(React.createElement(require('qris').QrisPayment,{locale:'en',amount:100000}));
renderForm();`;
const server = createServer((req, res) => {
  if (req.url === "/bundle.js") {
    res.setHeader("Content-Type", "application/javascript");
    res.end(bundle);
  } else {
    res.setHeader("Content-Type", "text/html");
    res.end(
      '<!doctype html><html lang="en"><title>Customer UX test</title><body><main><div id="root"></div><form id="proof"><input name="orderId" type="hidden" value="abcdef12-1234-4123-8123-123456789012"><input type="file" name="proof"></form></main><script src="/bundle.js"></script></body></html>',
    );
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on(
    "pageerror",
    (error) => (errors.push(error.message), console.error(error.message)),
  );
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const name = page.locator('input[name="name"]');
  await name.fill("Maria Example");
  await page.locator('input[name="phone"]').fill("081234567890");
  await page.locator('input[name="email"]').fill("maria@example.com");
  await page.locator('input[name="amount"]').fill("100000");
  await page.locator('#root button[type="submit"]').click();
  await page.getByRole("alert").waitFor();
  const first = await page.evaluate(() => submissions[0]);
  await page.evaluate(() => renderForm("id"));
  await page.getByText("Nama donatur", { exact: true }).waitFor();
  assert.equal(await name.inputValue(), "Maria Example");
  await page.locator('#root button[type="submit"]').click();
  await page.waitForFunction(() => submissions.length === 2);
  const retry = await page.evaluate(() => submissions[1]);
  assert.equal(retry.idempotencyKey, first.idempotencyKey);
  assert.equal(retry.recoveryToken, first.recoveryToken);
  await page.reload();
  await name.waitFor();
  assert.equal(await name.inputValue(),"");
  assert.equal(await page.locator('input[name="phone"]').inputValue(),"");
  assert.equal(await page.locator('input[name="email"]').inputValue(),"");
  await page.evaluate(() => renderForm("en", "Pilar Iman"));
  await name.fill("Maria Example");
  await page.locator('input[name="phone"]').fill("081234567892");
  await page.locator('input[name="email"]').fill("other@example.com");
  await page.waitForFunction(
    () => document.querySelector('input[name="amount"]').readOnly,
  );
  assert.equal(
    await page.locator('input[name="amount"]').inputValue(),
    "2000000",
  );
  await page.locator('#root button[type="submit"]').click();
  await page.waitForFunction(() => submissions.length === 1);
  const changed = await page.evaluate(() => submissions[0]);
  assert.notEqual(changed.idempotencyKey, first.idempotencyKey);
  assert.notEqual(changed.recoveryToken, first.recoveryToken);
  await page.evaluate(() => renderForm("en", undefined, "checkout"));
  await page.getByRole("heading", { name: "Your tickets" }).waitFor();
  await name.fill("Checkout Buyer");
  await page.locator('input[name="phone"]').fill("081234567891");
  await page.locator('input[name="email"]').fill("checkout@example.com");
  await page.locator('#root button[type="submit"]').click();
  await page.waitForFunction(() => submissions.length === 2);
  assert.equal((await page.evaluate(() => submissions[1])).website, "");
  await page.evaluate(() => renderForm("id", undefined, "checkout"));
  assert.equal(await name.inputValue(), "Checkout Buyer");
  await page.evaluate(() => renderForm("id", "persembahan-sukacita"));
  const amount = page.getByLabel("Mau berkontribusi berapa?");
  for (const bad of [
    "0",
    "-1",
    "1.5",
    "1e5",
    "10000001",
    "999999999999999999999",
  ]) {
    await amount.fill(bad);
    assert.equal(await amount.evaluate((el) => el.checkValidity()), false);
  }
  assert.equal(await name.inputValue(),"");
  await name.fill("New Buyer");
  await page.locator('input[name="phone"]').fill("081234567899");
  await amount.fill("12345");
  await page.getByText("Persembahan Sukacita · Rp12.345").waitFor();
  await page.locator('#root button[type="submit"]').click();
  await page.waitForFunction(() => submissions.length === 3);
  const gift = await page.evaluate(() => submissions[2]);
  assert.equal(gift.amount, "12345");
  assert.equal(gift.tier, "persembahan-sukacita");
  assert.equal(gift.locale, "id");
  assert.equal(changed.locale, "en");
  assert.equal(changed.tier, "Pilar Iman");
  await page.evaluate(() => renderQris());
  await page.getByRole("button", { name: "Copy amount" }).waitFor();
  await page.locator('input[type="file"]').setInputFiles({
    name: "proof.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAE0lEQVQImWP4z8DwnwGM/zMwAAAf7gP9qS/A4gAAAABJRU5ErkJggg==",
      "base64",
    ),
  });
  await page.getByAltText("Preview of your selected payment proof").waitFor();
  assert.equal(await page.locator("figcaption").textContent(), "proof.png");
  assert.deepEqual(errors, []);
  console.log(
    "PASS: real React donation retry/refresh/language/tier rotation, checkout draft, proof preview at 390px; no page errors.",
  );
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
