import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { chromium } from "playwright";
import { browserLaunchOptions } from "../scripts/browser-launch.mjs";

// Verify browser Origin behavior without a database, account, or storage request.
const policies = Object.fromEntries(["orders", "donations"].map((kind) => {
  const source = readFileSync(new URL(`../app/${kind}/[id]/page.tsx`, import.meta.url), "utf8");
  return [kind, /referrer:\s*"([^"]+)"/.exec(source)[1]];
}));
const requests = [];
const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (req.method === "POST") {
    for await (const _ of req) { /* Drain only local fixture form data. */ }
    requests.push({ origin: req.headers.origin, referer: req.headers.referer });
    // Same Host/Origin comparison enforced by Next's action handler; no allowlist bypass.
    const allowed = req.headers.origin === `http://${req.headers.host}`;
    res.writeHead(allowed ? 200 : 403, { "Content-Type": "text/html" });
    res.end(`<h1>${allowed ? "Accepted" : "CSRF denied"}</h1>`);
    return;
  }
  const policy = url.pathname === "/reproduce" ? "no-referrer" : policies[url.pathname.slice(1)] ?? "same-origin";
  const destination = url.searchParams.get("cross") ? `http://127.0.0.1:${server.address().port}` : "";
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(`<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="${policy}"></head><body><form method="post" enctype="multipart/form-data" action="${destination}/submit"><label>Payment proof<input type="file" name="proof" required></label><input type="hidden" name="accessToken" value="${"a".repeat(43)}"><button type="submit">Submit proof</button></form></body></html>`);
});
await new Promise((resolve) => server.listen(0, "0.0.0.0", resolve));
const port = server.address().port;
let browser;
try {
  browser = await chromium.launch(browserLaunchOptions());
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    for (const javaScriptEnabled of [false, true]) {
      const context = await browser.newContext({ viewport, javaScriptEnabled });
      const page = await context.newPage();
      async function submit(host, path) {
        await page.goto(`http://${host}:${port}${path}`);
        await page.locator('input[name="proof"]').setInputFiles({ name: "proof.png", mimeType: "image/png", buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]) });
        await Promise.all([page.waitForURL("**/submit"), page.getByRole("button", { name: "Submit proof" }).click()]);
      }
      await submit("127.0.0.1", "/reproduce?access=private");
      assert.equal(requests.at(-1).origin, "null");
      assert.equal(await page.locator("h1").textContent(), "CSRF denied");
      for (const kind of ["orders", "donations"]) {
        await submit("127.0.0.1", `/${kind}?access=private`);
        assert.equal(requests.at(-1).origin, `http://127.0.0.1:${port}`);
        assert.equal(await page.locator("h1").textContent(), "Accepted");
      }
      await submit("127.0.0.2", "/orders?cross=1&access=private");
      assert.equal(requests.at(-1).referer, undefined);
      assert.equal(await page.locator("h1").textContent(), "CSRF denied");
      await context.close();
      console.log(`PASS ${viewport.width}px JS=${javaScriptEnabled}: reproduced opaque Origin; both fixed policies accepted; cross-site rejected without referrer`);
    }
  }
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
