import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {sha,atomicCheckpoint,checkpointLock,reconcileReplacement,settleBatch,replacementBackup,verifyRemote} from '../scripts/ticket-pdf-replacement-helpers.mjs';

function fixture() {
  const bytes=Buffer.from('%PDF-replacement-fixture'),row={zip_path:'VIP/VIP-1.pdf',sha256:sha(bytes),bytes:bytes.length};
  const plan={batchId:randomUUID(),files:{}},current={file_hash:sha('old'),file_key:'r2:original.pdf'};
  const key=`r2:tickets-revisions/${plan.batchId}/${row.zip_path}`,objects=new Map(),calls={get:0,put:0};
  const storage={async openPrivateObject(ref) {
    calls.get++;const value=objects.get(ref);return value?{size:value.length,stream:new Blob([value]).stream()}:null;
  },async putPrivateObject(ref,value) {
    const key=ref.startsWith('r2:')?ref:'r2:'+ref;
    calls.put++;assert.ok(!objects.has(key));objects.set(key,Buffer.from(value));return {key};
  }};
  return {bytes,row,plan,current,key,objects,calls,storage,sleep:async()=>{}};
}

test('storage fixture accepts r2 paths without doubling the scheme',async()=>{
  for(const ref of ['tickets/one.pdf','r2:tickets/one.pdf']) {
    const f=fixture(),result=await f.storage.putPrivateObject(ref,f.bytes);
    assert.equal(result.key,'r2:tickets/one.pdf');
    const opened=await f.storage.openPrivateObject(result.key);
    assert.deepEqual(Buffer.from(await new Response(opened.stream).arrayBuffer()),f.bytes);
  }
});

test('current pointers and checkpoints always receive full remote verification',async()=>{
  const f=fixture();f.current={file_key:f.key,file_hash:f.row.sha256};f.objects.set(f.key,f.bytes);
  const record=await reconcileReplacement(f);assert.equal(record.hash,f.row.sha256);assert.equal(f.calls.get,1);assert.equal(f.calls.put,0);
  f.objects.set(f.key,Buffer.from('%PDF-replacement-wrong!!'));
  await assert.rejects(reconcileReplacement(f),/mismatch/);assert.equal(f.calls.put,0);
  f.objects.delete(f.key);await assert.rejects(reconcileReplacement(f),/Current replacement PDF missing/);assert.equal(f.calls.put,0);
  const cached=fixture();cached.plan.files[cached.row.zip_path]={key:cached.key,hash:cached.row.sha256};cached.objects.set(cached.key,Buffer.alloc(cached.bytes.length));
  await assert.rejects(reconcileReplacement(cached),/magic mismatch/);assert.equal(cached.calls.put,0);
});
test('missing checkpoint object is repaired at its deterministic key and GET verified',async()=>{
  const f=fixture();f.plan.files[f.row.zip_path]={key:f.key,hash:f.row.sha256};
  assert.equal((await reconcileReplacement(f)).key,f.key);assert.equal(f.calls.put,1);assert.equal(f.calls.get,2);
  const before=f.calls.put;await reconcileReplacement(f);assert.equal(f.calls.put,before);assert.equal(f.calls.get,3);
});
test('conditional PUT collision or lost response reconciles bytes without overwriting',async()=>{
  const f=fixture();f.storage.putPrivateObject=async()=>{f.calls.put++;f.objects.set(f.key,f.bytes);throw Error('conditional collision / lost reply');};
  assert.equal((await reconcileReplacement(f)).hash,f.row.sha256);assert.equal(f.calls.put,1);
  const bad=fixture();bad.storage.putPrivateObject=async()=>{bad.calls.put++;bad.objects.set(bad.key,Buffer.alloc(bad.bytes.length));throw Error('412');};
  await assert.rejects(reconcileReplacement(bad),/magic mismatch/);assert.equal(bad.calls.put,1);
});
test('retries are bounded and malformed checkpoint keys cannot redirect uploads',async()=>{
  const f=fixture();let reads=0;
  f.storage.openPrivateObject=async()=>{reads++;throw Error('transient');};
  await assert.rejects(reconcileReplacement(f),/transient/);assert.equal(reads,3);assert.equal(f.calls.put,0);
  const bad=fixture();bad.plan.files[bad.row.zip_path]={key:'r2:unexpected/key',hash:bad.row.sha256};
  await assert.rejects(reconcileReplacement(bad),/deterministic/);assert.equal(bad.calls.get,0);
});
test('GET deadline bounds stalled metadata or stream readers without writing originals',async()=>{
  const f=fixture();let signal;
  f.storage.openPrivateObject=async(_key,input)=>{signal=input;return new Promise(()=>{});};
  await assert.rejects(verifyRemote(f.storage,f.key,f.row,{timeoutMs:15}),/timed out/);assert.equal(signal.aborted,true);
  f.storage.openPrivateObject=async()=>({size:f.bytes.length,stream:new ReadableStream({pull(){return new Promise(()=>{});}})});
  await assert.rejects(verifyRemote(f.storage,f.key,f.row,{timeoutMs:15}),/timed out/);assert.equal(f.calls.put,0);
});
test('all settled successes persist atomically even when a peer fails first',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'replacement-checkpoint-test-'));
  try {
    const checkpoint=path.join(root,'checkpoint.json'),plan={files:{bad:{obsolete:true}}};
    let slowFinished=false;
    await assert.rejects(settleBatch([{zip_path:'bad'},{zip_path:'good'}],async row=>{
      if(row.zip_path==='bad')throw Error('failed first');
      await new Promise(resolve=>setTimeout(resolve,10));slowFinished=true;return {key:'r2:good',hash:'verified'};
    },plan,checkpoint),/failed first/);
    assert.equal(slowFinished,true);const persisted=JSON.parse(await readFile(checkpoint));
    assert.equal(persisted.files.good.hash,'verified');assert.equal(persisted.files.bad,undefined);
    const circular={};circular.self=circular;
    await assert.rejects(atomicCheckpoint(checkpoint,circular));
    assert.deepEqual(JSON.parse(await readFile(checkpoint)),persisted);assert.deepEqual(await readdir(root),['checkpoint.json']);
    const release=await checkpointLock(checkpoint);await assert.rejects(checkpointLock(checkpoint),{code:'EEXIST'});await release();
    assert.deepEqual(await readdir(root),['checkpoint.json']);
  } finally {await rm(root,{recursive:true,force:true});}
});
test('permanent storage denials stop replacement without repeated provider calls',async()=>{
  let calls=0;
  const storage={openPrivateObject:async()=>{calls++;throw Object.assign(new Error('denied'),{retryable:false});}};
  const row={zip_path:'GOLD/001.pdf',sha256:sha(Buffer.from('%PDF-test')),bytes:9};
  await assert.rejects(reconcileReplacement({storage,row,current:{file_hash:'old'},plan:{batchId:'fixture',files:{}},bytes:Buffer.from('%PDF-test'),sleep:async()=>{throw Error('Unexpected retry');}}),/denied/);
  assert.equal(calls,1);
});

test('backup evidence binds exact backup bytes to the intended database and completed restore',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'replacement-backup-test-'));
  try {
    const backup=path.join(root,'backup.dump'),evidence=path.join(root,'restore.json'),bytes=Buffer.alloc(2048,42),identity=sha('isolated-database');
    await writeFile(backup,bytes);
    const env={VERIFIED_BACKUP_FILE:backup,VERIFIED_RESTORE_EVIDENCE_FILE:evidence,REPLACEMENT_DATABASE_FINGERPRINT:identity};
    const proof={backup_sha256:sha(bytes),database_fingerprint:identity,restore_verified:true,restored_at:new Date().toISOString()};
    await writeFile(evidence,JSON.stringify(proof));assert.equal((await replacementBackup(env,identity)).backupSha256,sha(bytes));
    await assert.rejects(replacementBackup(env,sha('wrong database')),/FINGERPRINT/);
    await writeFile(evidence,JSON.stringify({...proof,restore_verified:false}));await assert.rejects(replacementBackup(env,identity));
    await writeFile(evidence,JSON.stringify(proof));await writeFile(backup,Buffer.alloc(2048,43));await assert.rejects(replacementBackup(env,identity));
  } finally {await rm(root,{recursive:true,force:true});}
});
