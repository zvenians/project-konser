// No live writes. Rehearsals always roll back and require a local restored database.
import postgres from "postgres";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { schedule } from "../lib/schedule.ts";
const url = process.env.DATABASE_URL;
const id = process.env.SOF_EVENT_ID;
const mode = process.argv[2] || "--preflight";
assert.ok(id && url && ["--preflight","--dry-run","--postflight"].includes(mode));
const rehearsal = mode === "--dry-run";
if (rehearsal) assert.ok(["localhost","127.0.0.1","[::1]"].includes(new URL(url).hostname));
const migration = readFileSync("db/migrations/052-reschedule.sql","utf8").trim().slice(6,-7);
const sql = postgres(url,{max:1});
const rollback = Error("rollback");
async function report(tx, post) {
  const rows = await tx`SELECT id,starts_at,ends_at,timezone,venue,checkin_opens_at,checkin_closes_at FROM events WHERE title='Symphony of Faith'`;
  assert.equal(rows.length,1);
  const event = rows[0];
  assert.equal(event.id,id);
  assert.equal(event.timezone,schedule.timezone);
  assert.equal(event.venue,"Tiara Convention Hall, Medan");
  const [setting] = await tx`SELECT value FROM site_settings WHERE key='stream'`;
  const cfg = typeof setting?.value==="string" ? JSON.parse(setting.value) : setting?.value;
  for (const [stamp,field,current] of [[event.starts_at,"scheduledStart",schedule.startsAt],[event.ends_at,"scheduledEnd",schedule.endsAt]]) {
    assert.ok(+stamp===Date.parse(current) || (!post && +stamp===Date.parse(current)-28*86400000));
    if(post || cfg?.[field]!=null) assert.equal(Date.parse(cfg?.[field]),+stamp);
  }
  const counts = {};
  for(const table of ["ticket_inventory","ticket_classes","orders","order_items","stream_entitlements","stream_slots","stream_identities","stream_access_codes","stream_code_aliases","claim_sessions","donations"]){
    const [row]=await tx`SELECT count(*)::int n FROM ${tx(table)}`;
    counts[table]=row.n;
  }
  const [rights]=await tx`SELECT count(*)::int AS outdated FROM stream_access_codes c JOIN stream_slots s USING(order_id)
    WHERE s.event_id=${id} AND c.expires_at='2027-02-07 15:00Z'`;
  if(post) assert.equal(rights.outdated,0);
  console.log(JSON.stringify({event,counts,rights}));
  return counts;
}
try {
  await sql.begin(rehearsal?"":"isolation level repeatable read read only",async tx=>{
    const counts=await report(tx,mode==="--postflight");
    if(rehearsal){
      await tx`select set_config('sof.event_id',${id},true)`;
      for(let n=0;n<2;n++){
        await tx.unsafe(migration);
        assert.deepEqual(await report(tx,true),counts);
      }
      throw rollback;
    }
  });
} catch(e) {
  if(e!==rollback) throw e;
  console.log("Rehearsal rolled back");
} finally {await sql.end()}
