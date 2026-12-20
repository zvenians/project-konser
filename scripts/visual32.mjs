// Run inside the isolated verify-release environment, with the local server.
import { chromium, firefox, webkit } from "playwright";
import { assertIntegrationEnvironment } from "./s3-test-server.mjs";
import { mkdir } from "node:fs/promises";
import assert from "node:assert/strict";
const { app } = assertIntegrationEnvironment();
const folder = process.env.SOF_SHOTS;
assert(folder);
await mkdir(folder, { recursive: true });
const issues = [];
for (const engine of [chromium, firefox, webkit]) {
  const browser = await engine.launch();
  // WebKit upgrades local HTTP assets under the production CSP. Serve real
  // responses through a loopback-only Playwright HTTPS origin for this engine.
  const origin =
    engine === webkit ? app.origin.replace("http:", "https:") : app.origin;
  try {
    for (const locale of ["id", "en"]) {
      const context = await browser.newContext({
        locale: locale === "id" ? "id-ID" : "en-US",
        timezoneId: "America/Los_Angeles",
        reducedMotion: "reduce",
      });
      await context.addCookies([
        { name: "sof_locale", value: locale, url: origin },
      ]);
      await context.route("**/*", async (r) => {
        const url = new URL(r.request().url());
        if (url.origin !== origin) return r.abort();
        if (engine !== webkit) return r.continue();
        const response = await r.fetch({
          url: app.origin + url.pathname + url.search,
          maxRedirects: 0,
        });
        await r.fulfill({ response });
      });
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      page.on("pageerror", (err) => issues.push([engine.name(), err.name]));
      await page.addInitScript(() => {
        window.shift = 0;
        if (PerformanceObserver.supportedEntryTypes?.includes("layout-shift"))
          new PerformanceObserver((l) =>
            l.getEntries().forEach((e) => {
              if (!e.hadRecentInput) window.shift += e.value;
            }),
          ).observe({ type: "layout-shift", buffered: true });
      });
      for (const path of [
        "/",
        "/checkout",
        "/claim-ticket",
        "/donate",
        "/admin/login",
        "/livestream/giving",
      ]) {
        const res = await page.goto(origin + path, {
          waitUntil: "load",
          timeout: 45000,
        });
        assert(res.ok(), path);
        await page.evaluate(() => document.fonts.ready);
        assert(
          await page.evaluate(
            () =>
              document.styleSheets.length > 0 &&
              getComputedStyle(document.body).marginTop === "0px",
          ),
          "Missing styles on " + path,
        );
        await page.waitForTimeout(path === "/" ? 2000 : 500);
        for (const width of [320, 360, 390, 430, 768, 1024, 1440]) {
          await page.setViewportSize({
            width,
            height: width === 768 ? 390 : 850,
          });
          await page.waitForTimeout(90);
          const diff = await page.evaluate(
            () => document.documentElement.scrollWidth - innerWidth,
          );
          if (diff > 1) issues.push([engine.name(), locale, path, width, diff]);
          if (path === "/" && [390, 1440].includes(width)) {
            const btn = page.locator(".info-button").first();
            await btn.evaluate((el) =>
              el.scrollIntoView({ block: "center", behavior: "instant" }),
            );
            await page.waitForTimeout(300);
            await btn.focus();
            if (width === 390) await btn.click();
            else await btn.press("Enter");
            const modal = page.locator("dialog[open]").first();
            await modal.waitFor();
            await page.waitForTimeout(240);
            await page.screenshot({
              path:
                folder +
                "/" +
                engine.name() +
                "-" +
                locale +
                "-ticket-" +
                width +
                ".png",
            });
            await page.keyboard.press("Escape");
            await modal.waitFor({ state: "hidden" });
          }
        }
        console.log(
          engine.name(),
          locale,
          path,
          await page.evaluate(() => ({
            shift: window.shift,
            js: performance
              .getEntriesByType("resource")
              .filter((e) => e.name.includes(".js"))
              .reduce((n, e) => n + (e.transferSize || 0), 0),
          })),
        );
      }
      await context.close();
    }
  } finally {
    await browser.close();
  }
}
console.log("visual issues", issues);
assert.deepEqual(issues, []);
