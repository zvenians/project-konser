import assert from "node:assert/strict";
import {createRequire,registerHooks} from "node:module";
import {pathToFileURL} from "node:url";
import {randomUUID,randomBytes} from "node:crypto";
import postgres from "postgres";
const url=new URL(process.env.DATABASE_URL);
assert.equal(url.hostname,"127.0.0.1");assert.equal(url.pathname,"/sof_operations_test");
const require=createRequire(import.meta.url);
const server=pathToFileURL(require.resolve("next/server")).href;
let allow=false;
globalThis.checkoutGate=()=>{if(!allow)throw Error("SALES_NOT_READY");};
registerHooks({resolve(specifier,context,next){
  if(specifier==="server-only")return{url:"data:text/javascript,export {}",shortCircuit:true};
  if(specifier==="next/headers")return{url:"data:text/javascript,export async function headers(){return new Headers({'x-forwarded-for':'127.0.0.7'})};export async function cookies(){return {get(){return undefined},set(){}}}",shortCircuit:true};
  if(specifier==="next/navigation")return{url:"data:text/javascript,export function redirect(url){throw Error('REDIRECT:'+url)};export function unstable_rethrow(){}",shortCircuit:true};
  if(specifier==="@/lib/production-readiness")return{url:"data:text/javascript,export async function requireSalesReady(){globalThis.checkoutGate()}",shortCircuit:true};
  if(specifier==="next/server")return next(server,context);
  if(specifier.startsWith("@/"))return next(new URL('../'+specifier.slice(2)+'.ts',import.meta.url).href,context);
  if(context.parentURL?.startsWith(new URL('../lib/',import.meta.url).href)&&specifier.startsWith('./')&&!/\.[a-z]+$/i.test(specifier))return next(new URL(specifier+'.ts',context.parentURL).href,context);
  return next(specifier,context);
}});
Object.assign(process.env,{DEMO_MODE:"false",REAL_TRANSACTIONS_ENABLED:"false",VERCEL_ENV:"preview"});
const {reserve,submitDonation}=await import('../app/actions.ts');
const {db}=await import('../lib/db.ts');
const sql=postgres(url.href);
const phone='+6281'+String(Date.now()).slice(-10);const ids=[];const ticketIds=[];let original;
const form=(key,token)=>{const f=new FormData();for(const[k,v]of Object.entries({name:'Isolated Checkout',phone,email:'',items:JSON.stringify([{classId:original.id,quantity:1}]),idempotencyKey:key,recoveryToken:token,website:''}))f.set(k,v);return f;};
const redirected=error=>error instanceof Error&&error.message.startsWith('REDIRECT:');
try{
  [original]=await sql`SELECT id,sale_enabled FROM ticket_classes WHERE mode='VENUE' AND name='VVIP'`;
  await sql`UPDATE ticket_classes SET sale_enabled=true WHERE id=${original.id}`;
  for(let i=0;i<4;i++){const[id]=await sql`INSERT INTO ticket_inventory(class_id,file_key,file_hash,barcode,status)VALUES(${original.id},${'checkout-test/'+randomUUID()},${randomUUID()},${randomUUID()},'AVAILABLE')RETURNING id`;ticketIds.push(id.id);}
  const key=randomUUID(),token=randomBytes(32).toString('base64url');
  await assert.rejects(reserve(form(key,token)),/SALES_NOT_READY/);
  allow=true;
  const outcomes=await Promise.allSettled([reserve(form(key,token)),reserve(form(key,token))]);
  assert.ok(outcomes.every(row=>row.status==='rejected'&&redirected(row.reason)));
  let rows=await sql`SELECT id FROM orders WHERE buyer_phone=${phone}`;ids.push(...rows.map(row=>row.id));assert.equal(rows.length,1);
  assert.equal((await sql`SELECT count(*)::int AS n FROM ticket_allocations a JOIN order_items i ON i.id=a.item_id WHERE i.order_id=${rows[0].id}`)[0].n,1);
  await assert.rejects(reserve(form(key,randomBytes(32).toString('base64url'))),/REQUEST_CONFLICT/);
  allow=false;await assert.rejects(reserve(form(key,token)),redirected);allow=true;
  for(let i=0;i<2;i++)await assert.rejects(reserve(form(randomUUID(),randomBytes(32).toString('base64url'))),redirected);
  await assert.rejects(reserve(form(randomUUID(),randomBytes(32).toString('base64url'))),/ACTIVE_RESERVATION_LIMIT/);
  const donation=new FormData();for(const[k,v]of Object.entries({name:'Isolated Donation',phone,email:'',amount:'100000',idempotencyKey:randomUUID(),recoveryToken:randomBytes(32).toString('base64url')}))donation.set(k,v);
  donation.set("amount","12345");
  donation.set("tier","Pilar Iman");
  await assert.rejects(submitDonation(donation), /Paket kontribusi/);
  donation.set("tier","persembahan-sukacita");
  for (const invalid of ["0","-2","1.5","1e6","10000001","9007199254740993"]) {
    donation.set("amount",invalid);
    await assert.rejects(submitDonation(donation),/INVALID_AMOUNT/);
  }
  donation.set("amount","12345");
  const donations=await Promise.allSettled([submitDonation(donation),submitDonation(donation)]);
  assert.ok(donations.every(row=>row.status==='rejected'&&redirected(row.reason)));
  assert.equal((await sql`SELECT count(*)::int AS n FROM donations WHERE donor_phone=${phone}`)[0].n,1);
  const [custom]=await sql`SELECT amount,price_mode,contribution_tier,source FROM donations WHERE donor_phone=${phone}`;
  assert.equal(Number(custom.amount),12345);
  assert.equal(custom.contribution_tier,"Persembahan Sukacita");
  assert.equal(custom.price_mode,"CUSTOM_AMOUNT");
  assert.equal(custom.source,"PUBLIC");
  console.log('Checkout gate denied closed sales; duplicate concurrent checkout/donation created one record; valid retry recovered after gate closed; foreign token rejected; fourth active reservation blocked.');
}finally{
  const orders=await sql`SELECT id FROM orders WHERE buyer_phone=${phone}`;const list=orders.map(row=>row.id);
  if(list.length){await sql`DELETE FROM ticket_allocations WHERE item_id IN(SELECT id FROM order_items WHERE order_id=ANY(${list}::uuid[]))`;await sql`DELETE FROM order_items WHERE order_id=ANY(${list}::uuid[])`;await sql`DELETE FROM orders WHERE id=ANY(${list}::uuid[])`;}
  await sql`DELETE FROM donations WHERE donor_phone=${phone}`;
  if(ticketIds.length)await sql`DELETE FROM ticket_inventory WHERE id=ANY(${ticketIds}::uuid[])`;
  if(original)await sql`UPDATE ticket_classes SET sale_enabled=${original.sale_enabled} WHERE id=${original.id}`;
  await sql.end();await db().end();
}
