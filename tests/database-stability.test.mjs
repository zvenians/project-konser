import test from "node:test";
import assert from "node:assert/strict";
import { databasePoolOptions, isDatabaseUnavailable } from "../lib/database-policy.ts";
import { retryDatabaseRead } from "../lib/database-read-retry.ts";

test("Neon uses bounded small pools, longer startup budget and direct TLS without changing the database target", () => {
  const options = databasePoolOptions("postgres://user:secret@host-pooler.neon.tech/db?sslmode=require", { VERCEL: "1" });
  assert.deepEqual({max:options.max,min:options.min,idle:options.idle_timeout,connect:options.connect_timeout,query:options.query_timeout,queue:options.queue_timeout,prepare:options.prepare,tls:options.sslnegotiation}, {max:2,min:0,idle:5,connect:30,query:30,queue:30,prepare:false,tls:"direct"});
  assert.equal(databasePoolOptions("postgres://localhost/test", {}).sslnegotiation, undefined);
  for(const key of ["DB_POOL_MAX","DB_IDLE_TIMEOUT_SECONDS","DB_CONNECT_TIMEOUT_SECONDS","DB_QUERY_TIMEOUT_SECONDS","DB_QUEUE_TIMEOUT_SECONDS"])
    for(const value of ["", "0", "-1", "NaN", "1.5", "999"]) assert.throws(()=>databasePoolOptions("postgres://localhost/test", {[key]:value}));
});
test("only read-only connection failures get one retry; query/commit ambiguity is propagated", async () => {
  let calls=0, pauses=0;
  assert.equal(await retryDatabaseRead(async()=>{if(++calls===1)throw {code:"CONNECT_TIMEOUT"};return "session";},async()=>{pauses++;}),"session");
  assert.equal(calls,2);assert.equal(pauses,1);
  for(const code of ["QUERY_TIMEOUT","CONNECTION_DESTROYED","40001","23505"]){let n=0;await assert.rejects(retryDatabaseRead(async()=>{n++;throw {code};},async()=>{}),error=>error.code===code);assert.equal(n,1);}
  calls=0;await assert.rejects(retryDatabaseRead(async()=>{calls++;throw {code:"CONNECT_TIMEOUT"};},async()=>{}));assert.equal(calls,2);
  assert.equal(isDatabaseUnavailable({code:"CONNECT_TIMEOUT"}),true);assert.equal(isDatabaseUnavailable(new Error("forbidden")),false);
});
