import assert from "node:assert/strict";
import postgres from "postgres";
import * as diagnostics from "node:diagnostics_channel";
import {isolatedModule} from "./helpers/isolated-module.mjs";
const url='postgres://postgres@127.0.0.1:58431/sof_operations_test';
const waits=[];let closed=0;
const {registerDatabaseLifecycle}=isolatedModule('../lib/database-lifecycle.ts',{'node:diagnostics_channel':diagnostics,'@vercel/functions':{waitUntil:p=>waits.push(p)}},{process:{env:{VERCEL_REGION:'test',VERCEL_ENV:'preview'}}});
const detach=registerDatabaseLifecycle(url,1);
const sql=postgres(url,{max:1,min:0,idle_timeout:1,connect_timeout:3,onclose:()=>closed++});
try{
 await sql.begin(async tx=>{await tx`SELECT 1`;await new Promise(r=>setTimeout(r,1300));assert.equal(closed,0,'Active transaction must remain connected');});
 assert.ok(waits.length>0,'Actual driver idle event must hold the Vercel lifecycle');
 await Promise.all(waits);assert.equal(closed,1,'Idle socket closes before the lifecycle hold expires');
 assert.equal((await sql`SELECT 2 AS n`)[0].n,2,'Pool remains reusable after idle cleanup');
 console.log('PASS: actual PostgreSQL transaction preserved, idle socket naturally released, lifecycle hold observed and next query reconnected.');
}finally{detach();await sql.end();}
