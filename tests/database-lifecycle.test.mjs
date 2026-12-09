import test from "node:test";
import assert from "node:assert/strict";
import { isolatedModule } from "./helpers/isolated-module.mjs";

test("Fluid lifecycle waits for natural idle cleanup, ignores foreign pools and never closes active transactions", async () => {
  const callbacks = {}, timers = new Map(), waits = [], warnings=[];
  let serial=0;
  const source = name => ({subscribe:fn=>{callbacks[name]=fn;},unsubscribe:()=>{delete callbacks[name];}});
  const {registerDatabaseLifecycle}=isolatedModule("../lib/database-lifecycle.ts",{
    "node:diagnostics_channel":{channel:()=>source('pool'),tracingChannel:()=>({start:source('start'),error:source('error')})},
    "@vercel/functions":{waitUntil:promise=>waits.push(promise)},
  },{process:{env:{VERCEL_REGION:'iad1',VERCEL_ENV:'preview'}},performance:{now:()=>1000},
    setTimeout:(fn,delay)=>{const id=++serial;timers.set(id,{fn,delay});return id;},clearTimeout:id=>timers.delete(id),console:{warn:value=>warnings.push(value)}});
  const cleanup=registerDatabaseLifecycle('postgres://user:SECRET@db.neon.tech/test',5);
  callbacks.pool({event:'idle',host:'foreign.neon.tech',database:'test',stats:{idle:1}});assert.equal(waits.length,0);
  callbacks.pool({event:'idle',host:'db.neon.tech',database:'test',stats:{idle:0}});assert.equal(waits.length,0);
  callbacks.pool({event:'idle',host:'db.neon.tech',database:'test',stats:{idle:1}});assert.equal(waits.length,1);
  callbacks.pool({event:'idle',host:'db.neon.tech',database:'test',stats:{idle:1}});await waits[0];assert.equal(timers.size,1);
  const [{fn,delay}]=timers.values();assert.equal(delay,5150);fn();await waits[1];
  const event={host:'db.neon.tech',database:'test',error:{code:'CONNECT_TIMEOUT',password:'SECRET'}};callbacks.start(event);callbacks.error(event);
  assert.match(warnings[0],/CONNECT_TIMEOUT/);assert.doesNotMatch(warnings[0],/SECRET|db.neon.tech|postgres:\/\//);
  cleanup();assert.deepEqual(Object.keys(callbacks),[]);
});
