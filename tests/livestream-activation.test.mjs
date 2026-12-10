import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { isolatedModule } from "./helpers/isolated-module.mjs";
import { broadcastStates, parseStreamVideoSource } from "../lib/streaming.ts";
function harness(ready) {
  const writes = [];
  let calls = 0;
  const sql = async (s, ...v) => {
    writes.push(s.join("?"));
    return [];
  };
  sql.json = (v) => v;
  sql.begin = (fn) => fn(sql);
  const actions = isolatedModule("../app/admin/livestream/actions.ts", {
    zod: { z },
    "next/navigation": {
      redirect: (url) => {
        throw Error("REDIRECT:" + url);
      },
    },
    "@/lib/auth": {
      requireStreamOperator: async () => ({ id: "test", is_demo: false }),
    },
    "@/lib/db": { db: () => sql },
    "@/lib/settings": { settingValue: (v) => v ?? {} },
    "@/lib/streaming": { broadcastStates, parseStreamVideoSource },
    "@/lib/production-readiness": {
      productionReadiness: async (mode, purpose) => {
        calls++;
        assert.equal(mode, "LIVESTREAM");
        assert.equal(purpose, "playback");
        return { ready };
      },
    },
  });
  return { actions, writes, calls: () => calls };
}
function form(state) {
  const f = new FormData();
  for (const [k, v] of Object.entries({
    provider: "youtube",
    videoSource: "abcdefghijk",
    state,
    scheduledStart: "2027-02-07T19:00:00+07:00",
    scheduledEnd: "2027-02-07T22:00:00+07:00",
    sessionLimit: "1",
    maintenanceMessage: "",
    viewerAccess: "on",
  }))
    f.set(k, v);
  return f;
}
test("LIVE playback activation fails closed without verified playback evidence before any settings write", async () => {
  const h = harness(false);
  await assert.rejects(
    h.actions.updateLivestreamOperations(form("LIVE")),
    /error=readiness/,
  );
  assert.equal(h.writes.length, 0);
  assert.equal(h.calls(), 1);
});
test("waiting-room settings do not require active video playback evidence or touch package sales", async () => {
  const h = harness(false);
  await assert.rejects(
    h.actions.updateLivestreamOperations(form("WAITING")),
    /saved=settings/,
  );
  assert.equal(h.calls(), 0);
  assert.ok(h.writes.some((s) => s.includes("UPDATE events")));
  assert.ok(!h.writes.some((s) => s.includes("ticket_classes")));
});
