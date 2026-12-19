import assert from "node:assert/strict";
import { schedule } from "../lib/schedule.ts";
import { origin, localOnly } from "./visual31-checks.mjs";

export async function checkCountdown(browser) {
  for (const locale of ["id","en"]) {
    const ctx=await browser.newContext({timezoneId:"America/Los_Angeles",reducedMotion:"reduce"});
    try {
      await ctx.addCookies([{name:"sof_locale", value:locale, url:origin}]);
      const page=await ctx.newPage();
      const errors=[];
      page.on("pageerror",()=>errors.push("page error"));
      page.on("console",m=>{if(m.type()==="error" && /hydration|react error/i.test(m.text())) errors.push("hydration")});
      let now=Date.parse(schedule.startsAt)-123*86400000-3600000;
      let live=false;
      let offline=false;
      await page.route("**/*",r=>{
        const url=r.request().url();
        if(!localOnly(url))return r.abort();
        if(new URL(url).pathname==="/api/event-time")return offline?r.abort():r.fulfill({json:{now,live}});
        return r.continue();
      });
      await page.goto(origin, {waitUntil:"domcontentloaded",timeout:90000});
      const timer=page.locator(".event-countdown");
      await timer.getByText("123",{exact:true}).waitFor();
      assert.equal(await timer.locator("..").locator("time").textContent(),schedule.date[locale]);
      for(const width of [320,360,375,390,430,768,1024,1280,1440,1920]){
        await page.setViewportSize({width,height:900});
        await page.waitForTimeout(180);
        const over=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
        assert.ok(over<=1,locale+" overflow "+width+" by "+over);
        assert.equal(await timer.locator(".countdown-units b").count(),4);
        const pos=await timer.boundingBox();
        assert.ok(pos.x>=0 && pos.x+pos.width<=width+1);
      }
      await page.keyboard.press("Tab");
      assert.ok(await page.evaluate(()=>document.activeElement!==document.body));
      await page.evaluate(()=>{document.documentElement.style.fontSize="200%"});
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      const sync=async re=>{
        await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
        await timer.getByText(re).waitFor({timeout:6000});
      };
      offline=true;
      await sync(/sinkron|estimated/i);
      offline=false;
      now=Date.parse(schedule.startsAt);
      await sync(/dijadwalkan|scheduled/i);
      live=true;
      await sync(/berlangsung|in progress/i);
      now=Date.parse(schedule.endsAt);
      await sync(/selesai|has ended/i);
      assert.deepEqual(errors,[]);
      console.log(locale,"countdown, offline, phase boundaries, keyboard and 10 widths passed");
    } finally {await ctx.close()}
  }
}
