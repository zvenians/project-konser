import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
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
const locale=new URLSearchParams(location.search).get('locale')||'id';
const root=require('react-dom/client').createRoot(document.getElementById('root'));
window.server={status:'review',settled:false}; window.checks=0;
window.router={refresh(){window.checks++;window.update({...window.server});}};
function Snapshot({record}){
  if(window.flight) React.use(window.flight);
  return h(React.Fragment,null,
    h('h1',null,record.status),h('p',{id:'delivery'},record.delivery||''));
}
function App(){const [record,setRecord]=React.useState(window.server);window.update=setRecord;
return h(React.Fragment,null,
  ['review','approved'].includes(record.status) ? h(Refresh,{key:record.status+record.settled,settled:record.settled,locale}):null,
  h(React.Suspense,{fallback:'Loading'},h(Snapshot,{record})));}
root.render(h(App));`;
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.route('https://status-refresh.test/**', route => route.fulfill({
    contentType: route.request().url().endsWith('/bundle.js') ? 'application/javascript; charset=utf-8' : 'text/html; charset=utf-8',
    body: route.request().url().endsWith('/bundle.js') ? bundle : '<!doctype html><html lang="en"><meta charset="utf-8"><title>Status refresh test</title><div id="root"></div><form id="draft"><input name="note"><input type="file" name="proof"><button type="submit">Submit</button></form><script>document.querySelector("form").onsubmit=e=>e.preventDefault()</script><script src="/bundle.js"></script></html>',
  }));
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.clock.install();
  const url = 'https://status-refresh.test/';
  async function count() { return page.evaluate(() => window.checks); }
  async function waitForRefreshCompletion() {
    await page.waitForFunction(() => {
      const button = document.querySelector('#root button');
      return button?.getAttribute('aria-busy') === 'false' && !button.disabled;
    });
  }
  async function tick(ms, expected) {
    await page.clock.runFor(ms);
    if (expected !== undefined) await page.waitForFunction(n => window.checks === n, expected);
    await page.clock.runFor(1);
  }
  for (const locale of ['id', 'en']) {
  const copy = locale === 'id'
    ? {refresh:'Perbarui Status', pending:'Memperbarui status…', protected:'Selesaikan atau reset formulir terlebih dahulu; draf, berkas, dan pengiriman dilindungi.', offline:'Pastikan halaman terbuka dan koneksi aktif.'}
    : {refresh:'Refresh status', pending:'Refreshing status…', protected:'Finish or reset the form first; drafts, files and submissions are protected.', offline:'Keep this page visible and reconnect to refresh.'};
  async function fresh() {
    await page.goto(url + '?locale=' + locale);
    await page.waitForFunction(() => window.update && document.querySelector('h1')?.textContent === 'review');
    // Let effects attach before advancing the clock.
    await page.clock.runFor(1);
  }
  await fresh();
  const refresh = page.getByRole('button', {name: copy.refresh, exact: true});
  assert.equal(await refresh.count(), 1, 'manual refresh uses only the selected language');
  assert.equal(await refresh.evaluate(button => button.closest('form')), null, 'manual refresh works outside a form');
  await refresh.click();
  assert.equal(await count(), 1);
  await waitForRefreshCompletion();
  await tick(15_000, 2);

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
  await waitForRefreshCompletion();
  await refresh.click();
  assert.equal(await page.getByRole('status').textContent(), copy.offline);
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
  await refresh.click();
  assert.equal(await count(), 0, 'manual refresh protects blurred drafts');
  assert.equal(await page.getByRole('status').textContent(), copy.protected);
  await page.evaluate(() => document.querySelector('form').reset());
  await page.locator('input[type="file"]').setInputFiles({name:'proof.png',mimeType:'image/png',buffer:Buffer.from('draft')});
  await tick(60_000);
  assert.equal(await count(), 0);
  assert.equal(await page.locator('input[type="file"]').evaluate(input => input.files[0].name), 'proof.png');
  await refresh.click();
  assert.equal(await count(), 0, 'manual refresh protects selected files');
  await page.evaluate(() => document.querySelector('form').reset());
  await page.getByRole('button', {name:'Submit'}).click();
  await page.locator('h1').click();
  await tick(60_000);
  assert.equal(await count(), 0, 'submitted form is protected even after blur');
  await refresh.click();
  assert.equal(await count(), 0, 'manual refresh protects submitted forms');
  await page.evaluate(() => document.querySelector('form').reset());
  await refresh.click();
  assert.equal(await count(), 1, 'reset releases manual form protection');
  await waitForRefreshCompletion();
  assert.equal(await page.getByRole('status').textContent(), '', 'successful refresh clears blocked feedback');

  await fresh();
  await page.evaluate(() => {
    window.flight = new Promise(resolve => window.finish = () => {window.flight=null;resolve();});
  });
  await refresh.click();
  assert.equal(await count(), 1);
  await page.waitForFunction(() => document.querySelector('#root button')?.getAttribute('aria-busy') === 'true');
  assert.equal(await page.getByRole('button', {name: copy.pending, exact: true}).isDisabled(), true);
  assert.equal(await page.getByRole('status').textContent(), copy.pending);
  await tick(60_000);
  assert.equal(await count(), 1, 'pending refresh never overlaps');
  await page.evaluate(() => window.finish());
  await waitForRefreshCompletion();
  assert.equal(await refresh.isEnabled(), true);
  assert.equal(await page.getByRole('status').textContent(), '', 'pending feedback clears when refresh completes');
  await tick(15_000, 2);

  await fresh();
  await page.evaluate(() => { window.server={status:'rejected'}; });
  await tick(15_000, 1);
  await page.waitForFunction(() => document.querySelector('h1').textContent === 'rejected');
  await tick(900_000);
  assert.equal(await count(),1,'rejection unmounts the active timer');

  await fresh();
  await page.evaluate(() => { window.server={status:'expired'}; });
  await tick(15_000, 1);
  await page.waitForFunction(() => document.querySelector('h1').textContent === 'expired');
  await tick(900_000);
  assert.equal(await count(),1,'expired reservations stop polling');

  await fresh();
  for (let n=1;n<=60;n++) await tick(n<=8 ? 15_000 : n<=30 ? 60_000 : 300_000, n);
  await tick(900_000);
  assert.equal(await count(), 60, 'active checks stop at the budget');
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
  });
  assert.equal(await count(), 60, 'resume events cannot bypass the exhausted budget');
  await refresh.click();
  assert.equal(await count(), 61, 'manual refresh remains available after the automatic budget');
  await tick(900_000);
  assert.equal(await count(), 61, 'manual refresh does not restart the automatic budget');
  await page.evaluate(() => { window.server={status:'approved',settled:true};window.update(window.server); });
  await page.waitForFunction(() => document.querySelector('h1').textContent === 'approved');
  await page.clock.runFor(1);
  for(let n=62;n<=67;n++) await tick(300_000,n);
  await tick(900_000);
  assert.equal(await count(),67,'settled checks also stop');
  await refresh.click();
  assert.equal(await count(),68,'settled records still support manual refresh');
  await tick(900_000);
  assert.equal(await count(),68,'settled manual refresh does not restart polling');
  await page.evaluate(() => { window.server={status:'rejected'};window.update(window.server); });
  await page.waitForFunction(() => document.querySelector('h1').textContent === 'rejected');
  await tick(900_000);
  assert.equal(await count(),68);
  }
  assert.deepEqual(errors, []);
  console.log('PASS: ID/EN single-language controls outside forms, approval, delivery, hidden/offline resume, throttling, drafts, submitted forms, stable pending completion, cart preservation, backoff, budgets and cleanup.');
} finally {
  await browser?.close();
}
