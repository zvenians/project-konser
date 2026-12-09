import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createServer } from "node:http";
import ts from "typescript";
import { chromium } from "playwright";

// Local React harness: mock only the Next router/server snapshots; never contact a database.
const require = createRequire(import.meta.url);
const sources = {};
for (const [id, pkg, file] of [
  ["react", "react", "react.development.js"],
  ["react/jsx-runtime", "react", "react-jsx-runtime.development.js"],
  ["react-dom", "react-dom", "react-dom.development.js"],
  ["react-dom/client", "react-dom", "react-dom-client.development.js"],
  ["scheduler", "scheduler", "scheduler.development.js"],
]) sources[id] = readFileSync(join(dirname(require.resolve(`${pkg}/package.json`)), "cjs", file), "utf8");
sources.refresh = ts.transpileModule(readFileSync(new URL("../components/status-refresh.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
sources["next/navigation"] = "exports.useRouter=()=>window.router;";
const bundle = `window.process={env:{NODE_ENV:'development'}};
const sources=${JSON.stringify(sources)},cache={};
function require(id){if(cache[id])return cache[id].exports;const m=cache[id]={exports:{}};new Function('require','module','exports',sources[id])(require,m,m.exports);return m.exports;}
const React=require('react'),h=React.createElement;
const Refresh=require('refresh').StatusRefresh;
const root=require('react-dom/client').createRoot(document.getElementById('root'));
window.server={status:'review',settled:false}; window.checks=0;
window.router={refresh(){window.checks++;window.update({...window.server});}};
function Snapshot({record}){
  if(window.flight) React.use(window.flight);
  return h(React.Fragment,null,
    record.status!=='rejected' && record.status!=='closed' ? h(Refresh,{key:record.status+record.settled,settled:record.settled}):null,
    h('h1',null,record.status),h('p',{id:'delivery'},record.delivery||''));
}
function App(){const [record,setRecord]=React.useState(window.server);window.update=setRecord;
return h(React.Suspense,{fallback:'Loading'},h(Snapshot,{record}));}
root.render(h(App));`;
const server = createServer((req, res) => {
  res.setHeader("Content-Type", req.url === "/bundle.js" ? "application/javascript" : "text/html");
  res.end(req.url === "/bundle.js" ? bundle : '<!doctype html><html lang="en"><title>Status refresh test</title><div id="root"></div><form id="draft"><input name="note"><input type="file" name="proof"><button type="submit">Submit</button></form><script>document.querySelector("form").onsubmit=e=>e.preventDefault()</script><script src="/bundle.js"></script></html>');
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.clock.install();
  const url = `http://127.0.0.1:${server.address().port}`;
  async function fresh() {
    await page.goto(url);
    await page.waitForFunction(() => window.update && document.querySelector('h1')?.textContent === 'review');
    // Let effects attach before advancing the clock.
    await page.clock.runFor(1);
  }
  async function count() { return page.evaluate(() => window.checks); }
  async function tick(ms, expected) {
    await page.clock.runFor(ms);
    if (expected !== undefined) await page.waitForFunction(n => window.checks === n, expected);
    await page.clock.runFor(1);
  }
  await fresh();
  await page.evaluate(() => localStorage.setItem('cart-test', '{"gold":2}'));
  await tick(15_000, 1);
  await page.evaluate(() => { window.server = {status:'approved',settled:false,delivery:'PENDING'}; });
  await tick(15_000, 2);
  await page.waitForFunction(() => document.querySelector('h1').textContent === 'approved');
  await page.evaluate(() => { window.server = {status:'approved',settled:false,delivery:'SENT'}; });
  await tick(15_000, 3);
  assert.equal(await page.locator('#delivery').textContent(), 'SENT');
  await page.evaluate(() => { window.server = {status:'approved',settled:true,delivery:'READ'}; });
  await tick(15_000, 4);
  assert.equal(await page.locator('#delivery').textContent(), 'READ');
  await tick(60_000);
  assert.equal(await count(), 4);
  await tick(240_000, 5);
  assert.equal(await page.evaluate(() => localStorage.getItem('cart-test')), '{"gold":2}');

  await fresh();
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', {configurable:true,value:'hidden'});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await tick(60_000);
  assert.equal(await count(), 0);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', {configurable:true,value:'visible'});
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForFunction(() => window.checks === 1);
  await page.context().setOffline(true);
  await tick(60_000);
  assert.equal(await count(), 1);
  await page.context().setOffline(false);
  await page.waitForFunction(() => window.checks === 2);

  await fresh();
  await page.locator('input[name="note"]').fill('Keep this draft');
  await page.locator('h1').click();
  await tick(60_000);
  assert.equal(await count(), 0);
  assert.equal(await page.locator('input[name="note"]').inputValue(), 'Keep this draft');
  await page.evaluate(() => document.querySelector('form').reset());
  await page.locator('input[type="file"]').setInputFiles({name:'proof.png',mimeType:'image/png',buffer:Buffer.from('draft')});
  await tick(60_000);
  assert.equal(await count(), 0);
  assert.equal(await page.locator('input[type="file"]').evaluate(input => input.files[0].name), 'proof.png');
  await page.evaluate(() => document.querySelector('form').reset());
  await page.getByRole('button', {name:'Submit'}).click();
  await page.locator('h1').click();
  await tick(60_000);
  assert.equal(await count(), 0, 'submitted form is protected even after blur');

  await fresh();
  await page.evaluate(() => {
    window.flight = new Promise(resolve => window.finish = () => {window.flight=null;resolve();});
  });
  await tick(15_000, 1);
  await tick(60_000);
  assert.equal(await count(), 1, 'pending refresh never overlaps');
  await page.evaluate(() => window.finish());
  await page.clock.runFor(1);
  await tick(15_000, 2);

  await fresh();
  await page.evaluate(() => { window.server={status:'rejected'}; });
  await tick(15_000, 1);
  await page.waitForFunction(() => document.querySelector('h1').textContent === 'rejected');
  await tick(900_000);
  assert.equal(await count(),1,'rejection unmounts the active timer');

  await fresh();
  for (let n=1;n<=60;n++) await tick(n<=8 ? 15_000 : n<=30 ? 60_000 : 300_000, n);
  await tick(900_000);
  assert.equal(await count(), 60, 'active checks stop at the budget');
  await page.evaluate(() => { window.server={status:'approved',settled:true};window.update(window.server); });
  await page.waitForFunction(() => document.querySelector('h1').textContent === 'approved');
  await page.clock.runFor(1);
  for(let n=61;n<=66;n++) await tick(300_000,n);
  await tick(900_000);
  assert.equal(await count(),66,'settled checks also stop');
  await page.evaluate(() => { window.server={status:'rejected'};window.update(window.server); });
  await page.waitForFunction(() => document.querySelector('h1').textContent === 'rejected');
  await tick(900_000);
  assert.equal(await count(),66);
  assert.deepEqual(errors, []);
  console.log('PASS: React/browser clock approval, delivery, hidden/offline resume, throttling, file/text drafts, submitted forms, pending refresh, cart preservation, backoff, budgets and cleanup.');
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
