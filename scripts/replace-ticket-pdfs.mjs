import assert from 'node:assert/strict';
import {readFile,realpath} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {parse} from 'csv-parse/sync';
import postgres from 'postgres';
import {createPrivateStorage} from '../lib/private-storage.ts';
import {sha,atomicCheckpoint,checkpointLock,reconcileReplacement,settleBatch,replacementBackup} from './ticket-pdf-replacement-helpers.mjs';

const capacity={VVIP:77,VIP:77,GOLD:177,SILVER:277,REGULER:377};
export async function loadValidation(directory) {
  assert.ok(directory,'PRIVATE_TICKET_VALIDATION required');
  const root=await realpath(directory),relative=path.relative(path.resolve(process.cwd()),root);
  assert.ok(relative.startsWith('..')||path.isAbsolute(relative),'Keep private validation outside Git');
  const summaryRaw=await readFile(path.join(root,'validation-summary.json'));
  assert.equal(sha(summaryRaw),'95c2a5871e40210e02953c0ae4d7cd97e46b3ce8fd8ee867a0cd4e2a801018a5','Approved official summary required');
  const summary=JSON.parse(summaryRaw);
  for(const key of ['total','passed','barcode_matches','fullpage_matches'])assert.equal(summary[key],985);
  assert.deepEqual(summary.conflicts,[]);
  const raw=await readFile(path.join(root,'validation-manifest.csv'));
  assert.equal(sha(raw),summary.manifest_sha256);assert.equal(raw.length,summary.manifest_bytes);
  return {root,summary,entries:parse(raw,{columns:true,bom:true}),manifestHash:sha(raw),summaryHash:sha(summaryRaw)};
}
export async function validateReplacementRows(validation,rows) {
  const {entries,root}=validation;assert.equal(entries.length,985);assert.equal(rows.length,985);
  const byBarcode=new Map(rows.map(row=>[row.barcode,row]));assert.equal(byBarcode.size,985);
  const seen=new Set(),hashes=new Set();
  for(const [category,count] of Object.entries(capacity)) {
    const selected=entries.filter(row=>row.category===category);assert.equal(selected.length,count);
    assert.deepEqual(selected.map(row=>Number(row.serial)).sort((a,b)=>a-b),Array.from({length:count},(_,i)=>i+1));
  }
  for(const row of entries) {
    assert.equal(row.status,'pass');assert.equal(row.barcode,row.expected_barcode);
    assert.ok(!seen.has(row.barcode));seen.add(row.barcode);
    assert.match(row.sha256,/^[a-f0-9]{64}$/);assert.ok(!hashes.has(row.sha256));hashes.add(row.sha256);
    assert.equal(row.zip_path,`${row.category}/${row.category}-${Number(row.serial)}.pdf`);
    const current=byBarcode.get(row.barcode);assert.ok(current,'Original QR absent from source inventory');
    assert.equal(current.name,row.category);assert.equal(Number(current.capacity),capacity[row.category]);
    assert.ok([row.existing_manifest_sha256,row.sha256].includes(current.file_hash),'Source hash changed; reconcile first');
    const file=await realpath(row.path),relative=path.relative(root,file);
    assert.ok(relative&&!relative.startsWith('..')&&!path.isAbsolute(relative),'PDF path escapes private root');
    const bytes=await readFile(file);assert.equal(bytes.length,Number(row.bytes));assert.equal(sha(bytes),row.sha256);assert.equal(bytes.subarray(0,5).toString(),'%PDF-');
  }
  return byBarcode;
}
const snapshot=rows=>rows.map(row=>({id:row.id,class_id:row.class_id,file_key:row.file_key,file_hash:row.file_hash,
  original_name:row.original_name,barcode:row.barcode,name:row.name,capacity:Number(row.capacity)}));

export async function publishReplacements(sql,{plan,validation,rows,actorId,evidence}) {
  return sql.begin(async tx=>{
    await tx`SELECT pg_advisory_xact_lock(hashtext('sof-ticket-pdf-replacement'))`;
    const [actor]=await tx`SELECT id FROM users WHERE id=${actorId} AND role='ADMIN' AND is_demo=false FOR SHARE`;
    assert.ok(actor,'Administrator authorization changed');
    const classes=await tx`SELECT id,sale_enabled FROM ticket_classes WHERE mode='VENUE' ORDER BY id FOR SHARE`;
    assert.ok(classes.every(row=>row.sale_enabled===false),'Venue sales reopened; refusing replacement');
    const locked=await tx`SELECT t.id,t.class_id,t.file_key,t.file_hash,t.original_name,t.barcode,c.name,c.capacity
      FROM ticket_inventory t JOIN ticket_classes c ON c.id=t.class_id WHERE t.is_demo=false AND c.mode='VENUE' ORDER BY t.id FOR UPDATE OF t`;
    assert.deepEqual(snapshot(locked),snapshot(rows),'Source inventory changed during uploads; rerun dry-run');
    const byBarcode=new Map(locked.map(row=>[row.barcode,row])),changes=[];
    for(const row of validation.entries) {
      const current=byBarcode.get(row.barcode),file=plan.files[row.zip_path];
      assert.ok(file?.key.startsWith('r2:')&&file.hash===row.sha256&&file.bytes===Number(row.bytes)&&file.verifiedAt,'Missing verified replacement');
      if(current.file_hash===row.sha256) {assert.equal(file.key,current.file_key);continue;}
      assert.equal(current.file_hash,row.existing_manifest_sha256);
      changes.push({batch_id:plan.batchId,ticket_id:current.id,previous_file_key:current.file_key,previous_file_hash:current.file_hash,
        previous_name:current.original_name,replacement_file_key:file.key,replacement_file_hash:file.hash,replacement_name:path.basename(row.path),actor_id:actor.id});
    }
    if(!changes.length)return 0;
    // A conflicting revision is a hard stop; never update pointers without its ledger.
    await tx`INSERT INTO ticket_pdf_revisions ${tx(changes,'batch_id','ticket_id','previous_file_key','previous_file_hash','previous_name','replacement_file_key','replacement_file_hash','replacement_name','actor_id')}`;
    const updated=await tx`UPDATE ticket_inventory t SET file_key=x.replacement_file_key,file_hash=x.replacement_file_hash,original_name=x.replacement_name
      FROM jsonb_to_recordset(${tx.json(changes)}) AS x(ticket_id uuid,replacement_file_key text,replacement_file_hash text,replacement_name text)
      WHERE t.id=x.ticket_id RETURNING t.id`;
    assert.equal(updated.length,changes.length);
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${actor.id},'REPLACE_TICKET_PDFS',${plan.batchId},
      ${tx.json({archiveSha256:plan.archiveHash,manifestSha256:plan.manifestHash,count:changes.length,originalFilesRetained:true,...evidence})})`;
    return changes.length;
  });
}

export async function runReplacement({env=process.env,args=process.argv.slice(2),sql,storage,validation,log=console.log}={}) {
  validation??=await loadValidation(env.PRIVATE_TICKET_VALIDATION);
  const {root,entries,summary}=validation,apply=args.includes('--apply');
  const database=new URL(env.DATABASE_URL),ownSql=!sql;
  sql??=postgres(database.href,{max:2,prepare:false,connect_timeout:20,ssl:['localhost','127.0.0.1'].includes(database.hostname)?false:'require'});
  let release;
  try {
    const rows=await sql`SELECT t.id,t.class_id,t.file_key,t.file_hash,t.original_name,t.barcode,t.status,c.name,c.capacity
      FROM ticket_inventory t JOIN ticket_classes c ON c.id=t.class_id WHERE t.is_demo=false AND c.mode='VENUE' ORDER BY t.id`;
    const byBarcode=await validateReplacementRows(validation,rows);
    const [target]=await sql`SELECT current_database() AS name`;
    const databaseFingerprint=sha(`${database.hostname}:${database.port||5432}/${target.name}`);
    log('Validated 985 official PDF/QR/category identities. Database fingerprint: '+databaseFingerprint);
    if(!apply) {log('Dry run: no remote storage access, checkpoint writes or database updates.');return {dryRun:true,databaseFingerprint};}
    assert.equal(env.STORAGE_PROVIDER,'r2');assert.equal(env.CONFIRM_TICKET_PDF_REPLACEMENT,'VALIDATED_985');assert.equal(env.REAL_TRANSACTIONS_ENABLED,'false');
    const evidence=await replacementBackup(env,databaseFingerprint);
    assert.match(env.R2_ACCOUNT_ID??'',/^[a-f0-9]{32}$/i);assert.match(env.R2_BUCKET_NAME??'',/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
    const destination=env.R2_ACCOUNT_ID.toLowerCase()+'/'+env.R2_BUCKET_NAME;
    const [actor]=await sql`SELECT id FROM users WHERE email=${env.TICKET_REPLACEMENT_ADMIN_EMAIL} AND role='ADMIN' AND is_demo=false`;
    assert.ok(actor,'Existing Administrator required');
    const [sales]=await sql`SELECT count(*)::int AS n FROM ticket_classes WHERE mode='VENUE' AND sale_enabled=true`;
    assert.equal(sales.n,0,'Close venue sales before replacement');
    const concurrency=Number(env.TICKET_UPLOAD_CONCURRENCY||4);assert.ok(Number.isInteger(concurrency)&&concurrency>=1&&concurrency<=12);
    const checkpoint=path.join(root,'r2-pdf-replacement-checkpoint.json');release=await checkpointLock(checkpoint);
    let plan;
    try {plan=JSON.parse(await readFile(checkpoint,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;plan={batchId:randomUUID(),archiveHash:summary.archive_sha256,files:{}};}
    assert.match(plan.batchId,/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i);
    assert.equal(plan.archiveHash,summary.archive_sha256);assert.ok(plan.files&&typeof plan.files==='object'&&!Array.isArray(plan.files));
    for(const [key,value] of Object.entries({databaseFingerprint,destination,manifestHash:validation.manifestHash,summaryHash:validation.summaryHash})) {
      if(plan[key]!=null)assert.equal(plan[key],value,'Checkpoint '+key+' changed');else plan[key]=value;
    }
    if(plan.sources)for(const current of rows) {
      const old=plan.sources.find(row=>row.id===current.id);assert.ok(old,'Checkpoint source identity missing');
      const row=entries.find(row=>row.barcode===current.barcode),completed=plan.files[row.zip_path];
      const matches=JSON.stringify(old)===JSON.stringify(snapshot([current])[0]);
      const applied=completed&&current.file_key===completed.key&&current.file_hash===row.sha256
        &&current.class_id===old.class_id&&current.barcode===old.barcode&&current.name===old.name&&Number(current.capacity)===old.capacity;
      assert.ok(matches||applied,'Source no longer matches checkpoint');
    }
    else plan.sources=snapshot(rows);
    await atomicCheckpoint(checkpoint,plan);
    storage??=createPrivateStorage({env});
    for(let offset=0;offset<entries.length;offset+=concurrency) {
      await settleBatch(entries.slice(offset,offset+concurrency),async row=>{
        const bytes=await readFile(row.path);assert.equal(bytes.length,Number(row.bytes));assert.equal(sha(bytes),row.sha256);
        return reconcileReplacement({storage,row,current:byBarcode.get(row.barcode),plan,bytes});
      },plan,checkpoint);
      if(offset%100<concurrency||offset+concurrency>=985)log('R2 PDF GET-verified: '+Math.min(offset+concurrency,985)+'/985');
    }
    const changed=await publishReplacements(sql,{plan,validation,rows,actorId:actor.id,evidence});
    log(`Reconciled 985 PDFs; changed ${changed} pointers atomically. Originals retained. Batch ${plan.batchId}`);
    return {changed,batchId:plan.batchId};
  } finally {if(release)await release();if(ownSql)await sql.end();}
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url)runReplacement().catch(()=>{
  // Raw database/provider errors may contain private URLs or credentials.
  console.error('PDF replacement stopped. No unverified pointers committed; inspect private checkpoint and source/backup guards.');process.exitCode=1;
});
