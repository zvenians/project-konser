import postgres from "postgres";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { schedule } from "../lib/schedule.ts";
const sql = postgres("postgres://postgres@127.0.0.1:58431/sof_operations_test", { max:1 });
const body = readFileSync("db/migrations/052-reschedule.sql","utf8").trim().slice(6,-7);
const rollback = Error("expected rollback");
const old = new Date("2027-02-07T15:00Z");
try {
  await sql.begin(async tx=>{
    const [tier]=await tx`select id,event_id from ticket_classes where mode='LIVESTREAM' limit 1`;
    await tx`update events set starts_at='2027-02-07 12:00Z',ends_at=${old},checkin_opens_at='2027-02-07 12:00Z',checkin_closes_at=${old} where id=${tier.event_id}`;
    const cfg={videoId:"fixture",viewerAccess:true,provider:"youtube",state:"LIVE",extra:{key:1}};
    await tx`update site_settings set value=to_jsonb(${JSON.stringify(cfg)}::text) where key='stream'`;
    const ids=[randomUUID(),randomUUID()];
    for(const [n,id] of ids.entries()){
      await tx`insert into orders(id,buyer_email,idempotency_key,status,total,expires_at) values(${id},${id+"@example.test"},${randomUUID()},'CONFIRMED',500000,now())`;
      await tx`insert into order_items(order_id,class_id,quantity,unit_price,email_only) values(${id},${tier.id},5,100000,true)`;
      await tx`insert into stream_entitlements(order_id,event_id,active) values(${id},${tier.event_id},${!n})`;
      await tx`insert into stream_access_codes(order_id,code_hash,code_encrypted,expires_at) values(${id},'unchanged','unchanged',${old})`;
      await tx`insert into stream_code_aliases(order_id,code_hash,expires_at) values(${id},'alias',${old})`;
    }
    const snapshot=()=>tx`select to_jsonb(o) financial,to_jsonb(i) items,to_jsonb(e) rights from orders o join order_items i on i.order_id=o.id join stream_entitlements e on e.order_id=o.id where o.id=any(${ids}::uuid[]) order by o.id`;
    const before=await snapshot();
    await assert.rejects(tx.savepoint(async t=>{
      await t`insert into events(title,starts_at,ends_at,timezone,venue,instagram) select title,starts_at,ends_at,timezone,venue,instagram from events limit 1`;
      await t.unsafe(body);
    }),/more than one row/);
    for(let i=0;i<2;i++){
      await tx.unsafe(body);
      assert.deepEqual(await snapshot(),before);
      const [event]=await tx`select * from events where id=${tier.event_id}`;
      assert.equal(+event.starts_at,Date.parse(schedule.startsAt));
      assert.equal(+event.checkin_closes_at,Date.parse(schedule.endsAt));
      const [stream]=await tx`select value from site_settings where key='stream'`;
      assert.deepEqual(JSON.parse(stream.value),{...cfg,scheduledStart:schedule.startsAt,scheduledEnd:schedule.endsAt});
      for(const [n,id] of ids.entries()){
        const [c]=await tx`select c.*,a.expires_at alias from stream_access_codes c join stream_code_aliases a using(order_id) where order_id=${id}`;
        assert.equal(+c.expires_at,n?+old:Date.parse(schedule.endsAt));
        assert.equal(+c.alias,+c.expires_at);
        assert.equal(c.code_hash,"unchanged");
        assert.equal(c.code_encrypted,"unchanged");
      }
    }
    throw rollback;
  });
} catch(e) {
  if(e!==rollback) throw e;
  console.log("Reschedule twice, ambiguous event, rights, aliases and payment invariants passed");
} finally {await sql.end()}
