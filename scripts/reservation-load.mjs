// Disposable local Postgres only. Exercises the real PDF lock and expiry query.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFileSync,readdirSync} from "node:fs";
import postgres from "postgres";
import {reservePdfPool} from "../lib/shared-inventory.ts";
import {isolatedModule} from "../tests/helpers/isolated-module.mjs";
const base="postgres://postgres@127.0.0.1:58431/";
const name="sof_load_"+randomUUID().replaceAll("-","");
const admin=postgres(base+"postgres",{max:1});
let sql;
try {
  await admin`CREATE DATABASE ${admin(name)}`;
  sql=postgres(base+name,{max:8,onnotice(){}});
  for (const file of readdirSync("db/migrations").filter(s=>s.endsWith(".sql")).sort())
    await sql.unsafe(readFileSync("db/migrations/"+file,"utf8")).simple();
  const {expireReservations}=isolatedModule("../lib/orders.ts",{
    "server-only":{},"@/lib/db":{db:()=>sql},"@/lib/demo-config":{demoModeEnabled:()=>false}
  });
  const [pool]=await sql`SELECT * FROM ticket_classes WHERE mode='VENUE' ORDER BY price DESC LIMIT 1`;
  await sql`INSERT INTO ticket_inventory(class_id,file_key,file_hash,barcode,status)
    SELECT ${pool.id},gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'AVAILABLE' FROM generate_series(1,77)`;
  for(const count of [100,250,500,1000]){
    for(const phase of ["reserve","reorder"]){
      const start=performance.now();
      const times=[], sold=new Set();
      let unavailable=0;
      await Promise.all(Array.from({length:count},async()=>{
        try {
          const ticket=await sql.begin(async tx=>{
            const [ticket]=await reservePdfPool(tx,pool,1);
            const [order]=await tx`INSERT INTO orders(idempotency_key,total,expires_at)
              VALUES(gen_random_uuid(),${pool.price},now()+interval '24 hours') RETURNING id`;
            const [item]=await tx`INSERT INTO order_items(order_id,class_id,quantity,unit_price)
              VALUES(${order.id},${pool.id},1,${pool.price}) RETURNING id`;
            await tx`INSERT INTO ticket_allocations(ticket_id,item_id) VALUES(${ticket},${item.id})`;
            return ticket;
          });
          sold.add(ticket);
        } catch(e){if(e.message!=="STOCK_UNAVAILABLE")throw e;unavailable++}
        times.push(Math.round(performance.now()-start));
      }));
      assert.equal(sold.size,77);
      assert.equal(unavailable,count-77);
      times.sort((a,b)=>a-b);
      const release=performance.now();
      await sql`UPDATE orders SET expires_at=now()-interval '1 minute', created_at=now()-interval '25 hours' WHERE status='PENDING'`;
      await Promise.all([expireReservations(),expireReservations()]);
      assert.equal((await sql`SELECT id FROM ticket_inventory WHERE status='AVAILABLE'`).length,77);
      console.log(JSON.stringify({phase,count,pool:8,unavailable,p50:times[Math.floor(count*.5)],p95:times[Math.floor(count*.95)],p99:times[Math.floor(count*.99)],rps:Math.round(count*1000/(release-start)),releaseMs:Math.round(performance.now()-release)}));
    }
  }
}finally{
  if(sql){await sql.end();await admin`DROP DATABASE ${admin(name)}`}
  await admin.end();
}
