import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { parse } from "csv-parse/sync";
import { staffHome, visibleAdminSections } from "../lib/admin-routes.ts";
import { browserLaunchOptions } from "./browser-launch.mjs";

const origin = new URL(process.env.APP_URL).origin;
assert.ok(origin === "https://symphonyoffaith.vercel.app" || /^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(origin));
const records = await Promise.all(process.argv.slice(2).map(async file => JSON.parse(await readFile(file,"utf8"))));
const staff = records.flatMap(record => record.accounts ?? record);
assert.deepEqual(new Set(staff.map(x=>x.role)), new Set(["ADMIN","FINANCE","CHECK_IN","STREAM_OPERATOR"]));
const browser = await chromium.launch(browserLaunchOptions());
try {
  for (const account of staff) {
    const page = await browser.newPage({viewport:{width:390,height:844},locale:"id-ID"});
    try {
      await page.goto(origin+"/admin/login");
      const form = page.locator("form").filter({has:page.locator('[name="password"]')});
      await form.locator('[name="email"]').fill(account.email);
      await form.locator('[name="password"]').fill(account.password);
      await form.locator("button").click();
      await page.waitForURL(origin+staffHome(account.role));
      for (const section of visibleAdminSections(account.role)) {
        const result = await page.goto(origin+section.path);
        assert.equal(result.status(),200);
        await page.locator("#operations-content h1").first().waitFor({ timeout: 12000 }).catch(() => {
          throw new Error(`${account.role} ${section.path}: missing page heading at ${new URL(page.url()).pathname}`);
        });
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),section.path);
      }
      if (["ADMIN","FINANCE"].includes(account.role)) {
        const report = await page.request.get(origin+"/api/admin/reports?kind=venue-capacity");
        assert.equal(report.status(),200);
        const rows = parse(await report.text(),{columns:true,bom:true});
        assert.equal(rows.reduce((total,row)=>total+Number(row.capacity),0),985);
      } else {
        assert.equal((await page.request.get(origin+"/api/admin/reports?kind=venue-capacity")).status(),403);
      }
      await page.locator("form button").filter({hasText:/Keluar|Sign out|Log out/i}).first().click();
      await page.waitForURL(origin+"/admin/login");
      console.log(account.role+" login, menus, access control and logout passed");
    } finally {
      await page.close();
    }
  }
  const publicPage = await browser.newPage({viewport:{width:390,height:844}});
  for (const path of ["/","/checkout"]) {
    assert.equal((await publicPage.goto(origin+path)).status(),200);
    assert.equal(await publicPage.getByText("Demo Preview",{exact:true}).count(),0);
  }
} finally {
  await browser.close();
}
