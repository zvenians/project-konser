// Set SOF_TEST_PG_BIN to the directory containing initdb and pg_ctl.
// Never accept a database URL. Each run owns an empty loopback-only cluster.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { isolatedModule } from "./helpers/isolated-module.mjs";

const bin = process.env.SOF_TEST_PG_BIN;
async function cluster(t) {
  const host = "127.0.0.1";
  const socket = createServer();
  await new Promise((resolve,reject) => socket.once("error",reject).listen(0,host,resolve));
  const {port} = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const root = mkdtempSync(join(tmpdir(), "sof-workers-"));
  const data = join(root, "data");
  const password = randomUUID();
  const pwfile = join(root, "pw");
  const run = (cmd,...args) => execFileSync(join(bin,cmd),args,{windowsHide:true,timeout:60000,stdio:"ignore"});
  let started = false;
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map(sql => sql.end({timeout:2})));
    if (started) run("pg_ctl","-D",data,"-m","fast","-w","stop");
    rmSync(root,{recursive:true,force:true});
  });
  writeFileSync(pwfile,password+"\n",{mode:0o600});
  run("initdb","-D",data,"-U","fixture","--pwfile="+pwfile,"-A","scram-sha-256","--no-locale","-E","UTF8");
  run("pg_ctl","-D",data,"-l",join(root,"log"),"-o",`-h ${host} -p ${port} -c statement_timeout=10000`,"-w","start");
  started = true;
  for (let i=0;i<2;i++) clients.push(postgres({host,port,username:"fixture",password,database:"postgres",ssl:false,max:1,onnotice:()=>{}}));
  const [a,b] = clients;
  assert.notEqual((await a`SELECT pg_backend_pid() AS pid`)[0].pid,(await b`SELECT pg_backend_pid() AS pid`)[0].pid);
  const dir = new URL("../db/migrations/",import.meta.url);
  for (const file of readdirSync(dir).sort().filter(f=>/^0(0[1-9]|[1-4]\d|5[01234])-.*\.sql$/.test(f))) {
    await a.unsafe(readFileSync(new URL(file,dir),"utf8")).simple();
  }
  return clients;
}

const expiry = sql => isolatedModule("../lib/orders.ts",{
  "server-only":{}, "@/lib/db":{db:()=>sql}, "@/lib/demo-config":{demoModeEnabled:()=>false}
}).expireReservations;

function worker(sql, send) {
  return isolatedModule("../lib/delivery-worker.ts", {
    "server-only":{}, "@/lib/db":{db:()=>sql},
    "@/lib/event-content": {eventOrganizer:"Fixture"},
    "@/lib/private-storage":{}, "@/lib/download-tokens":{}, "@/lib/donation-receipts":{},
    "@/lib/providers":{realTransactionsEnabled:()=>true,ProviderSendError:class extends Error{},productionProviders:{email:{send}}},
    "@/lib/payment-mail-data":{preparePaymentMail:async()=>({subject:"fixture",html:"fixture",text:"fixture"})},
    "@/lib/brevo-quota":{}, "@/lib/delivery-events":{replayDeliveryEvents:async()=>{}},
    "@/lib/stream-access-codes":{}, "@/lib/stream-access-code-crypto":{},
  },{process:{env:{PAYMENT_REMINDER_SCHEDULER_ENABLED:"true",NEXT_PUBLIC_APP_URL:"https://example.test"}}});
}

test("Independent workers skip held reservations and share one reminder lease",{skip:!bin},async t=>{
  const [a,b]=await cluster(t);
  const [event]=await a`INSERT INTO events(title,starts_at,ends_at,timezone,venue,instagram)
    VALUES('Test',now(),now()+interval '1 day','Asia/Jakarta','Hall','test') RETURNING id`;
  const [category]=await a`INSERT INTO ticket_classes(event_id,name,mode,price,capacity)
    VALUES(${event.id},'Category','VENUE',20000,3) RETURNING id`;
  async function reserve() {
    const [order]=await a`INSERT INTO orders(idempotency_key,total,expires_at) VALUES(gen_random_uuid(),20000,now()+interval '1 minute') RETURNING id`;
    const [item]=await a`INSERT INTO order_items(order_id,class_id,quantity,unit_price) VALUES(${order.id},${category.id},1,20000) RETURNING id`;
    const [ticket]=await a`INSERT INTO ticket_inventory(class_id,file_key,file_hash,barcode,status) VALUES(${category.id},${randomUUID()},${randomUUID()},${randomUUID()},'RESERVED') RETURNING id`;
    await a`INSERT INTO ticket_allocations(ticket_id,item_id) VALUES(${ticket.id},${item.id})`;
    return order.id;
  }
  const first=await reserve(), second=await reserve(), review=await reserve();
  await a`INSERT INTO payment_submissions(source_type,source_id,receipt_file_key,receipt_name,receipt_mime,receipt_size) VALUES('ORDER',${review},'fixture','fixture','image/png',1)`;
  await a`UPDATE orders SET status='PAYMENT_REVIEW' WHERE id=${review}`;
  await a`UPDATE orders SET expires_at=now()-interval '25 hours'`;
  // Keep A's release uncommitted while B sweeps the same due set.
  await a.begin(async tx=>{
    assert.equal(await expiry({begin:fn=>fn(tx)})(first),1);
    assert.equal(await expiry(b)(),1);
    assert.equal((await b`SELECT status FROM orders WHERE id=${second}`)[0].status,"EXPIRED");
  });
  assert.deepEqual(await Promise.all([expiry(a)(),expiry(b)()]),[0,0]);
  assert.equal((await a`SELECT id FROM orders WHERE released_units=1 AND status='EXPIRED'`).length,2);
  assert.equal((await a`SELECT order_id FROM order_status_history WHERE to_status='EXPIRED'`).length,2);
  assert.equal((await a`SELECT id FROM ticket_inventory WHERE status='AVAILABLE'`).length,2);
  assert.equal((await a`SELECT 1 FROM ticket_allocations a JOIN order_items i ON i.id=a.item_id
    JOIN ticket_inventory t ON t.id=a.ticket_id JOIN orders o ON o.id=i.order_id
    WHERE o.id=${review} AND o.status='PAYMENT_REVIEW' AND t.status='RESERVED'`).length,1);

  await a`UPDATE site_settings SET value=value||'{"reminders":true}' WHERE key='giving'`;
  const [pending]=await a`INSERT INTO orders(idempotency_key,total,expires_at,buyer_email)
    VALUES(gen_random_uuid(),20000,now()+interval '58 minutes','fixture@example.test') RETURNING id`;
  await a`UPDATE delivery_jobs SET status='CANCELLED' WHERE order_id=${pending.id}`;
  const sent=[];
  const right=worker(b,async()=>{sent.push("B");return {reference:randomUUID()}});
  let concurrent;
  const left=worker(a,async()=>{
    sent.push("A");
    concurrent=await right.processDeliveryJobs(1);
    return {reference:randomUUID()};
  });
  const counts=await Promise.all([left.schedulePaymentMail(),right.schedulePaymentMail()]);
  assert.deepEqual(counts.sort(),[0,1]);
  assert.equal((await left.processDeliveryJobs(1)).processed,1);
  assert.equal(concurrent.claimed,0);
  assert.equal((await right.processDeliveryJobs(1)).claimed,0);
  assert.deepEqual(sent,["A"]);
  const rows=await b`SELECT status,attempts FROM delivery_jobs WHERE kind LIKE 'MAIL:REMINDER:%'`;
  assert.equal(rows.length,1);
  assert.equal(rows[0].status,"SENT");
  assert.equal(rows[0].attempts,1);
});

test("a crash after email acceptance cannot cause a second dispatch after lease expiry",{skip:!bin},async t=>{
  const [a,b]=await cluster(t);
  const [order]=await a`INSERT INTO orders(idempotency_key,total,expires_at,buyer_email)
    VALUES(gen_random_uuid(),20000,now()+interval '50 minutes','crash@example.test') RETURNING id`;
  const [job]=await a`SELECT id,dispatch_key FROM delivery_jobs WHERE order_id=${order.id} AND kind LIKE 'MAIL:CHECKOUT:%'`;
  const accepted=[];
  const send=async message=>{
    accepted.push(message.reference);
    return {reference:"synthetic-receipt"};
  };
  // Lose both the acknowledgement and the catch-path write. The lease is durable.
  const offline=(...args)=>{
    if(accepted.length) throw Error("simulated worker loss");
    return a(...args);
  };
  offline.begin=fn=>a.begin(fn);
  const scope={jobId:job.id};
  await assert.rejects(worker(offline,send).processDeliveryJobs(1,scope),/worker loss/);
  const [inFlight]=await b`SELECT status,submission_started_at FROM delivery_jobs WHERE id=${job.id}`;
  assert.equal(inFlight.status,"PROCESSING");
  assert.ok(inFlight.submission_started_at);
  await b`UPDATE delivery_jobs SET updated_at=now()-interval '6 minutes' WHERE id=${job.id}`;
  const recovery=worker(b,send);
  for(let i=0;i<2;i++) assert.equal((await recovery.processDeliveryJobs(1,scope)).claimed,0);
  const [held]=await a`SELECT status,attempts,attempt_lease FROM delivery_jobs WHERE id=${job.id}`;
  assert.deepEqual({...held},{status:"UNKNOWN",attempts:1,attempt_lease:null});
  assert.deepEqual(accepted,[job.dispatch_key]);
});

test("post-lock proof deadline and source-first concurrent recovery",{skip:!bin},async t=>{
 const [a,b]=await cluster(t);
 const [order]=await a`INSERT INTO orders(idempotency_key,total,expires_at) VALUES(gen_random_uuid(),50000,now()+interval '2 hours') RETURNING id`;
 let blocked;
 await a.begin(async tx=>{
   await tx`UPDATE orders SET expires_at=clock_timestamp()+interval '300 milliseconds' WHERE id=${order.id}`;
   blocked=b`INSERT INTO payment_submissions(source_type,source_id,receipt_file_key,receipt_name,receipt_mime,receipt_size) VALUES('ORDER',${order.id},'proof','proof','image/png',12)`.then(()=>null,e=>e);
   await tx`select pg_sleep(0.45)`;
 });
 assert.match((await blocked).message,/PAYMENT_UNAVAILABLE/);
 const [p]=await a`INSERT INTO payment_exceptions(source_type,source_id,kind,expected_amount,received_amount,reason) VALUES('ORDER',${order.id},'LATE',50000,50000,'fixture') RETURNING id`;
 const [actor]=await a`insert into users(name,email,password_hash,role) values('Operator','operator@example.test','fixture','ADMIN') returning id,is_demo`;
 await a`UPDATE orders SET status='EXPIRED' WHERE id=${order.id}`;
 const [backend]=await b`select pg_backend_pid() pid`;
 const actions=isolatedModule("../lib/payment-exception-actions.ts",{
   zod:await import("zod"),"next/navigation":{redirect:path=>{throw Error(path)}},
   "@/lib/orders":{},"@/lib/auth":{requireFinance:async()=>actor},"@/lib/db":{db:()=>b},
   "@/lib/demo-config":{},"@/lib/qris-review":{},"@/lib/shared-inventory":{}
 });
 const f=new FormData();f.set("id",p.id);f.set("reason","Request refund review");
 let review;
 await a.begin(async tx=>{
   await tx`SELECT id FROM orders WHERE id=${order.id} FOR UPDATE`;
   review=actions.reviewRefund(f).catch(e=>e);
   for(let n=0;n<60;n++){
    const [state]=await tx`SELECT cardinality(pg_blocking_pids(${backend.pid})) AS waits`;
    if(state.waits)break;
    assert.ok(n<59,"second worker must be blocked on the order");
    await tx`select pg_sleep(0.01)`;
   }
   await tx`SELECT id FROM payment_exceptions WHERE id=${p.id} FOR UPDATE NOWAIT`;
 });
 assert.match((await review).message,/reconciliation/);
 assert.equal((await a`select id from payment_exceptions where refund_review_at is not null`).length,1);
});