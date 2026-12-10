import test from "node:test";
import assert from "node:assert/strict";
import {readinessMissing,requiredReadiness} from "../lib/readiness-policy.ts";

test("venue readiness is independent from livestream and fails closed on expired evidence",()=>{
  const now=Date.now();
  const checks=requiredReadiness("VENUE").map(key=>({key,verified:true,expires_at:new Date(now+60_000)}));
  assert.deepEqual(readinessMissing("VENUE",checks,now),[]);
  assert.ok(readinessMissing("LIVESTREAM",checks,now).includes("livestream_sales_approval"));
  assert.ok(readinessMissing("LIVESTREAM",checks,now,"playback").includes("livestream_playback_3h"));
  assert.equal(readinessMissing("VENUE",checks,now+60_001).length,checks.length);
  assert.equal(readinessMissing("VENUE",checks.map(row=>({...row,verified:false})),now).length,checks.length);
});
