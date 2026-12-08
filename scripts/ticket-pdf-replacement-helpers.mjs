import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {open,rename,rm,readFile,stat} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';

export const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
export async function hashFile(file) {const hash=createHash('sha256');for await(const part of createReadStream(file))hash.update(part);return hash.digest('hex');}
export async function atomicCheckpoint(file,plan) {
  const temporary=file+'.'+randomUUID()+'.tmp';let handle;
  try {
    handle=await open(temporary,'wx',0o600);
    await handle.writeFile(JSON.stringify(plan,null,2));await handle.sync();await handle.close();handle=null;
    await rename(temporary,file);
  } finally {if(handle)await handle.close();await rm(temporary,{force:true});}
}
export async function checkpointLock(file) {
  // A crash leaves a visible lock for operator inspection, never automatic stealing.
  const lock=await open(file+'.lock','wx',0o600);
  try {await lock.writeFile(JSON.stringify({pid:process.pid,startedAt:new Date().toISOString()}));await lock.sync();}
  catch(error){await lock.close();await rm(file+'.lock',{force:true});throw error;}
  return async()=>{await lock.close();await rm(file+'.lock');};
}
export async function verifyRemote(storage,key,row,{timeoutMs=60_000}={}) {
  assert.ok(key.startsWith('r2:'),'Replacement verification permits only R2');
  const controller=new AbortController();let rejectAbort,reader;
  const aborted=new Promise((_,reject)=>{rejectAbort=reject;});
  const timer=setTimeout(()=>{const error=new Error('Replacement verification timed out');controller.abort(error);rejectAbort(error);},timeoutMs);
  try {
    const object=await Promise.race([storage.openPrivateObject(key,controller.signal),aborted]);
    if(!object)return null;
    assert.equal(object.size,Number(row.bytes),'Remote PDF size mismatch');
    reader=object.stream.getReader();const hash=createHash('sha256');let size=0,magic=Buffer.alloc(0);
    while(true) {
      const part=await Promise.race([reader.read(),aborted]);if(part.done)break;
      const bytes=Buffer.from(part.value);size+=bytes.length;assert.ok(size<=Number(row.bytes),'Remote PDF exceeds expected size');
      if(magic.length<5)magic=Buffer.concat([magic,bytes.subarray(0,5-magic.length)]);hash.update(bytes);
    }
    assert.equal(size,Number(row.bytes),'Remote PDF truncated');assert.equal(magic.toString(),'%PDF-','Remote PDF magic mismatch');
    assert.equal(hash.digest('hex'),row.sha256,'Remote PDF hash mismatch');
    return {key,hash:row.sha256,bytes:size,verifiedAt:new Date().toISOString()};
  } finally {clearTimeout(timer);if(reader)void reader.cancel().catch(()=>{});}
}
export async function reconcileReplacement({storage,row,current,plan,bytes,attempts=3,timeoutMs=60_000,sleep=delay}) {
  assert.ok(Number.isInteger(attempts)&&attempts>=1&&attempts<=3);
  assert.ok(Number.isFinite(timeoutMs)&&timeoutMs>0&&timeoutMs<=60_000);
  const alreadyCurrent=current.file_hash===row.sha256;
  const key=alreadyCurrent?current.file_key:`r2:tickets-revisions/${plan.batchId}/${row.zip_path}`;
  const cached=plan.files[row.zip_path];
  if(!alreadyCurrent&&cached) {assert.equal(cached.key,key,'Checkpoint key differs from deterministic replacement key');assert.equal(cached.hash,row.sha256,'Checkpoint hash differs from validated PDF');}
  for(let attempt=0;attempt<attempts;attempt++) {
    try {
      const existing=await verifyRemote(storage,key,row,{timeoutMs});if(existing)return existing;
      assert.ok(!alreadyCurrent,'Current replacement PDF missing from R2; refusing pointer changes');
      let uploadError;
      try {
        const result=await storage.putPrivateObject(key.slice(3),bytes,{contentType:'application/pdf'});
        assert.equal(result.key,key,'Provider returned an unexpected replacement key');
      } catch(error) {if(error instanceof assert.AssertionError)throw error;uploadError=error;}
      // A 412 or lost PUT response may mean the exact bytes already exist.
      const confirmed=await verifyRemote(storage,key,row,{timeoutMs});if(confirmed)return confirmed;
      throw uploadError??new Error('Replacement upload not visible in R2');
    } catch(error) {if(error instanceof assert.AssertionError||error?.retryable===false||attempt===attempts-1)throw error;await sleep(200*2**attempt);}
  }
}
export async function settleBatch(items,run,plan,checkpoint,{save=atomicCheckpoint}={}) {
  const results=await Promise.allSettled(items.map(run));
  for(let i=0;i<results.length;i++) {
    const id=items[i].zip_path;
    if(results[i].status==='fulfilled')plan.files[id]=results[i].value;else delete plan.files[id];
  }
  await save(checkpoint,plan);
  const failed=results.find(result=>result.status==='rejected');if(failed)throw failed.reason;
}
export async function replacementBackup(env,databaseFingerprint) {
  assert.equal(env.REPLACEMENT_DATABASE_FINGERPRINT,databaseFingerprint,'Set REPLACEMENT_DATABASE_FINGERPRINT from this database dry-run');
  assert.ok(env.VERIFIED_BACKUP_FILE&&env.VERIFIED_RESTORE_EVIDENCE_FILE,'Verified backup and restore evidence required');
  assert.ok((await stat(env.VERIFIED_BACKUP_FILE)).size>1000,'Backup too small');
  const backupSha=await hashFile(env.VERIFIED_BACKUP_FILE);
  const raw=await readFile(env.VERIFIED_RESTORE_EVIDENCE_FILE),evidence=JSON.parse(raw);
  assert.equal(evidence.backup_sha256,backupSha);assert.equal(evidence.restore_verified,true);
  assert.equal(evidence.database_fingerprint,databaseFingerprint,'Backup restore evidence belongs to another database');
  const restored=Date.parse(evidence.restored_at);assert.ok(Number.isFinite(restored)&&restored<=Date.now(),'Valid completed restore timestamp required');
  return {backupSha256:backupSha,restoreEvidenceSha256:sha(raw)};
}
