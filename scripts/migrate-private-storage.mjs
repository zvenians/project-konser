import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFile,writeFile,rename,realpath,stat,readdir} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {parse} from 'csv-parse/sync';
import postgres from 'postgres';

const sha = bytes=>createHash('sha256').update(bytes).digest('hex');
const canonical = value=>JSON.stringify(value,(_key,item)=>item && typeof item==='object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a],[b])=>a.localeCompare(b))) : item);
const fingerprint = value=>sha(canonical(value));
const capacities={VVIP:77,VIP:77,GOLD:177,SILVER:277,REGULER:377};
const approvedManifest='d6f2c9484adba82ba41097052731fff0e6065bd46d359c5fa9866acb9d8c41c7';
const approvedSummary='95c2a5871e40210e02953c0ae4d7cd97e46b3ce8fd8ee867a0cd4e2a801018a5';
async function fileHash(file) {const hash=createHash('sha256');for await(const chunk of createReadStream(file))hash.update(chunk);return hash.digest('hex');}
const known={ticket_inventory:{file_key:'file_hash'},payment_submissions:{receipt_file_key:null},ticket_pdf_revisions:{previous_file_key:'previous_file_hash',replacement_file_key:'replacement_file_hash'}};
const excluded = name=>name.startsWith('private_storage_migration_') || name==='schema_migrations';
const storageRef = value=>typeof value==='string' && /^(?:r2:|https:\/\/[^/]+\.blob\.vercel-storage\.com\/|tickets\/|tickets-revisions\/|payment-proofs\/)/.test(value);
const embeddedRef = value=>typeof value==='string' && /(?:\.blob\.vercel-storage\.com\/|(?:^|[\s"'])r2:|(?:^|[\s"'])tickets(?:-revisions)?\/|(?:^|[\s"'])payment-proofs\/)/.test(value);
function leaves(value,visit) {
  if (typeof value==='string') visit(value);
  else if (Array.isArray(value)) value.forEach(item=>leaves(item,visit));
  else if (value && typeof value==='object') Object.values(value).forEach(item=>leaves(item,visit));
}
function replaceLeaves(value,mapping) {
  if (typeof value==='string') return mapping.get(value) ?? value;
  if (Array.isArray(value)) return value.map(item=>replaceLeaves(item,mapping));
  if (value && typeof value==='object') return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,replaceLeaves(item,mapping)]));
  return value;
}
async function contained(root,file) {
  const resolved=await realpath(file), base=await realpath(root);
  const relative=path.relative(base,resolved);
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative),'Source escapes approved local root');
  return resolved;
}
function verify(bytes,expected,pdf=false) {
  assert.ok(bytes.length>0,'Empty object');
  if(expected.bytes!=null) assert.equal(bytes.length,Number(expected.bytes),'Object size mismatch');
  if(expected.sha256) assert.equal(sha(bytes),expected.sha256,'Object SHA-256 mismatch');
  if(pdf) assert.equal(bytes.subarray(0,5).toString(),'%PDF-','Invalid PDF magic');
  if(expected.mime==='image/png')assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a','Invalid PNG proof');
  if(expected.mime==='image/jpeg')assert.equal(bytes.subarray(0,3).toString('hex'),'ffd8ff','Invalid JPEG proof');
  if(expected.mime==='image/webp')assert.ok(bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP','Invalid WebP proof');
  return {sha256:sha(bytes),bytes:bytes.length};
}

export async function validateLocal(root) {
  root=await realpath(root);
  assert.ok(!root.startsWith(path.resolve(process.cwd())+path.sep),'Private source must stay outside repository');
  const summaryBytes=await readFile(path.join(root,'validation-summary.json'));
  assert.equal(sha(summaryBytes),approvedSummary,'Unapproved validation summary');
  const summary=JSON.parse(summaryBytes);
  for(const key of ['total','passed','barcode_matches','fullpage_matches']) assert.equal(summary[key],985,'Validation summary '+key);
  assert.deepEqual(summary.conflicts,[]);
  const manifestBytes=await readFile(path.join(root,'validation-manifest.csv'));
  assert.equal(sha(manifestBytes),summary.manifest_sha256);
  assert.equal(sha(manifestBytes),approvedManifest,'Unapproved manifest');
  assert.equal(manifestBytes.length,summary.manifest_bytes);
  const entries=parse(manifestBytes,{columns:true,bom:true});
  assert.equal(entries.length,985);
  const hashes=new Map(),barcodes=new Set();
  for(const [category,count] of Object.entries(capacities)) {
    const rows=entries.filter(row=>row.category===category);
    assert.equal(rows.length,count);assert.equal(summary.categories[category].bytes_total,rows.reduce((n,row)=>n+Number(row.bytes),0));
    assert.deepEqual(rows.map(row=>Number(row.serial)).sort((a,b)=>a-b),Array.from({length:count},(_,i)=>i+1));
  }
  for(const row of entries) {
    assert.equal(row.status,'pass');assert.equal(row.barcode,row.expected_barcode);
    assert.ok(!barcodes.has(row.barcode));barcodes.add(row.barcode);
    assert.match(row.sha256,/^[a-f0-9]{64}$/);assert.ok(!hashes.has(row.sha256));
    assert.equal(row.zip_path,`${row.category}/${row.category}-${Number(row.serial)}.pdf`);
    row.path=await contained(root,row.path);
    hashes.set(row.sha256,{path:row.path,...verify(await readFile(row.path),row,true),pdf:true});
    // Explicit existing-source evidence permits historical recovery, never substitutes
    // the new PDF for an old hash. The actual bytes are checked again when needed.
    if(row.existing_source_path && /^[a-f0-9]{64}$/.test(row.existing_source_sha256)) {
      const historicalRoot=path.dirname(root);
      try {
        const historical=await contained(historicalRoot,row.existing_source_path);
        const expected={sha256:row.existing_source_sha256,bytes:Number(row.existing_source_bytes)};
        verify(await readFile(historical),expected,true);
        hashes.set(expected.sha256,{path:historical,...expected,pdf:true});
      } catch(error) {if(error.code!=='ENOENT')throw error;}
    }
  }
  return {root,entries,hashes,manifestSha:sha(manifestBytes),summarySha:sha(summaryBytes)};
}

export async function findHistorical(local,required) {
  const missing=new Set(required.filter(o=>o.sha256&&!local.hashes.has(o.sha256)).map(o=>o.sha256));
  if(!missing.size)return;
  const parent=path.dirname(local.root);
  for(const name of ['tickets-985-web','tickets-985','tickets-985-final','tickets-985-landscape']) {
    const root=path.join(parent,name);
    async function walk(directory) {
      let entries;try {entries=await readdir(directory,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')return;throw error;}
      for(const entry of entries) {
        if(!missing.size)return;
        if(entry.isSymbolicLink())continue;
        const file=path.join(directory,entry.name);
        if(entry.isDirectory())await walk(file);
        else if(entry.isFile()&&/\.pdf$/i.test(entry.name)) {
          const hash=await fileHash(file);if(!missing.has(hash))continue;
          const resolved=await contained(root,file),bytes=await readFile(resolved);
          const verified=verify(bytes,{sha256:hash},true);
          local.hashes.set(hash,{path:resolved,...verified,pdf:true});missing.delete(hash);
        }
      }
    }
    await walk(root);
  }
}

export async function inventory(sql,source) {
  if(source)assert.deepEqual(source.payloadReferences??[],[],'Offline payload refs need live inventory');
  const sourceTables=source?{ticket_inventory:source.tickets,payment_submissions:source.proofs,ticket_pdf_revisions:source.revisions}:null;
  const columns=source?Object.entries(known).flatMap(([table,fields])=>Object.keys(fields).map(column=>({table_name:table,column_name:column,data_type:'text'}))):await sql`SELECT c.table_name,c.column_name,c.data_type FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema=c.table_schema AND t.table_name=c.table_name
    WHERE c.table_schema='public' AND t.table_type='BASE TABLE'
      AND c.data_type IN ('text','character varying','json','jsonb','ARRAY') ORDER BY c.table_name,c.ordinal_position`;
  const primary=source?Object.keys(known).map(table=>({table_name:table,column_name:'id'})):await sql`SELECT tc.table_name,k.column_name FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage k USING(constraint_name,table_schema,table_name)
    WHERE tc.table_schema='public' AND tc.constraint_type='PRIMARY KEY'`;
  const cells=[],blockers=[],observed=[],objects=new Map(),tables=new Set();
  const add=(ref,expected,location)=>{
    const current=objects.get(ref) ?? {ref,locations:[]};
    if(current.sha256 && expected.sha256 && current.sha256!==expected.sha256) blockers.push('Conflicting hashes: '+location);
    if(current.bytes && expected.bytes && current.bytes!==expected.bytes) blockers.push('Conflicting sizes: '+location);
    Object.assign(current,expected);current.locations.push(location);objects.set(ref,current);
  };
  for(const table of [...new Set(columns.map(c=>c.table_name))]) {
    if(excluded(table)) continue;
    tables.add(table);
    const fields=columns.filter(c=>c.table_name===table);
    const pk=primary.filter(p=>p.table_name===table);
    const rows=source?sourceTables[table]:await sql`SELECT * FROM ${sql(table)}`;
    for(const row of rows) for(const field of fields) {
      const column=field.column_name,value=row[column];if(value==null)continue;
      const refs=[];
      leaves(value,item=>{
        if(storageRef(item))refs.push(item);
        else if(embeddedRef(item)) {
          if(table==='audit_logs')observed.push({table,column,count:1,immutable:true});
          else blockers.push('Embedded storage reference needs explicit handling: '+table+'.'+column);
        }
      });
      const durable=Object.hasOwn(known[table]??{},column);
      if(durable && typeof value==='string' && !value.startsWith('demo://') && !refs.includes(value)) refs.push(value);
      if(!refs.length)continue;
      if(table==='audit_logs') {observed.push({table,column,count:refs.length,immutable:true});continue;}
      if(pk.length!==1 || pk[0].column_name!=='id') {blockers.push('Storage-bearing table requires single id PK: '+table);continue;}
      if(field.data_type==='ARRAY') {blockers.push('Storage-bearing SQL array requires explicit handler: '+table+'.'+column);continue;}
      const location=table+'.'+column+':'+row.id;
      const expected={};
      const hashColumn=known[table]?.[column];
      if(hashColumn) {assert.match(row[hashColumn],/^[a-f0-9]{64}$/);expected.sha256=row[hashColumn];expected.pdf=true;}
      if(table==='payment_submissions' && column==='receipt_file_key') {expected.bytes=Number(row.receipt_size);expected.mime=row.receipt_mime;}
      for(const ref of new Set(refs))add(ref,expected,location);
      cells.push({table,rowId:String(row.id),column,type:field.data_type,original:value,refs:[...new Set(refs)]});
    }
  }
  cells.sort((a,b)=>canonical([a.table,a.rowId,a.column]).localeCompare(canonical([b.table,b.rowId,b.column])));
  const objectList=[...objects.values()].map(o=>({...o,locations:o.locations.sort()})).sort((a,b)=>a.ref.localeCompare(b.ref));
  return {cells,blockers,observed,objects:objectList,tables:[...tables].sort(),fingerprint:fingerprint({cells,objects:objectList})};
}

async function localIndex(file,local,objects) {
  const result=new Map();if(!file)return result;
  const index=JSON.parse(await readFile(file,'utf8'));
  for(const object of objects) {
    const item=index[object.ref];if(!item)continue;
    const resolved=await contained(path.dirname(local.root),item.path);
    assert.match(item.sha256??'',/^[a-f0-9]{64}$/);
    assert.ok(Number.isSafeInteger(item.size??item.bytes)&&(item.size??item.bytes)>0);
    const expected={sha256:item.sha256,bytes:item.size??item.bytes,mime:item.mime};
    const bytes=await readFile(resolved);verify(bytes,expected,object.pdf);verify(bytes,object,object.pdf);
    if(object.mime)assert.equal(item.mime,object.mime);
    result.set(object.ref,{path:resolved,...expected});
  }
  return result;
}

// Use the application reader; conditional SDK writes protect resumable keys.
export async function r2Transport(env=process.env,client) {
  const account=env.R2_ACCOUNT_ID,bucket=env.R2_BUCKET_NAME,key=env.R2_ACCESS_KEY_ID,secret=env.R2_SECRET_ACCESS_KEY;
  assert.match(account??'',/^[a-f0-9]{32}$/i);assert.match(bucket??'',/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
  assert.ok(key&&secret,'R2 credentials required');
  const {S3Client,PutObjectCommand,HeadObjectCommand}=await import('@aws-sdk/client-s3');
  const {createPrivateStorage}=await import('../lib/private-storage.ts');
  const sdk=client??new S3Client({endpoint:`https://${account}.r2.cloudflarestorage.com`,region:'auto',forcePathStyle:true,
    credentials:{accessKeyId:key,secretAccessKey:secret},maxAttempts:3,
    requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED'});
  const storage=createPrivateStorage({env,client:sdk});
  return {destination:`${account}/${bucket}`,
    async head(ref) {
      assert.match(ref,/^r2:[A-Za-z0-9][A-Za-z0-9/_.-]*$/);assert.ok(!ref.includes('..')&&!ref.includes('//'));
      try {
        const object=await sdk.send(new HeadObjectCommand({Bucket:bucket,Key:ref.slice(3)}),{abortSignal:AbortSignal.timeout(60_000)});
        assert.ok(Number.isSafeInteger(object.ContentLength)&&object.ContentLength>0,'Invalid R2 HEAD size');
        return {bytes:object.ContentLength,sha256:object.Metadata?.sha256};
      } catch(error) {
        if(error.$metadata?.httpStatusCode===404||error.name==='NotFound'||error.name==='NoSuchKey')return null;
        throw error;
      }
    },
    async get(ref) {
      assert.ok(ref.startsWith('r2:'),'R2 reader cannot fall back to Blob');
      for(let attempt=0;attempt<2;attempt++) {
        try {
          const object=await storage.openPrivateObject(ref);
          return object?Buffer.from(await new Response(object.stream).arrayBuffer()):null;
        } catch(error) {
          if(attempt===1 || !(error?.name==='TimeoutError' || error?.message==='Private storage stream failed'))throw error;
          await new Promise(resolve=>setTimeout(resolve,250));
        }
      }
    },
    async put(ref,bytes,contentType) {
      assert.match(ref,/^r2:[A-Za-z0-9][A-Za-z0-9/_.-]*$/);assert.ok(!ref.includes('..')&&!ref.includes('//'));
      try {await sdk.send(new PutObjectCommand({Bucket:bucket,Key:ref.slice(3),Body:bytes,ContentLength:bytes.length,
        ContentType:contentType||'application/octet-stream',CacheControl:'private, no-store',StorageClass:'STANDARD',IfNoneMatch:'*',Metadata:{sha256:sha(bytes)}}),{abortSignal:AbortSignal.timeout(60_000)});}
      catch(error) {if(error.$metadata?.httpStatusCode!==412)throw Error('Conditional R2 upload failed');}
    }};
}

export function objectVerifier(io,{prefix,records={},checkpointDestination,verifyFull=false,now=()=>Date.now()}) {
  const objects=new Map();
  async function stage(bytes,expected,existingRef) {
    const verified=verify(bytes,expected,expected.pdf);
    const address=`r2:${prefix}/sha256/${verified.sha256}${expected.pdf?'.pdf':''}`;
    const reference=existingRef??address;
    if(objects.has(reference))return objects.get(reference);
    const prior=Object.values(records).find(record=>record&&record.reference===reference&&record.sha256===verified.sha256&&record.bytes===verified.bytes);
    const age=prior?now()-Date.parse(prior.verifiedAt):NaN;
    const reusable=!verifyFull&&checkpointDestination===io.destination&&reference===address
      &&prior&&(!prior.destination||prior.destination===io.destination)&&Number.isFinite(age)&&age>=0&&age<3_600_000;
    const head=await io.head(reference);
    if(head) {
      assert.equal(head.bytes,verified.bytes,'R2 HEAD size drift; refusing verification');
      if(head.sha256!==undefined)assert.equal(head.sha256,verified.sha256,'R2 HEAD SHA metadata drift; refusing verification');
    }
    let record;
    if(head&&reusable) {
      record={reference,...verified,destination:io.destination,verifiedAt:prior.verifiedAt,headVerifiedAt:new Date(now()).toISOString()};
    } else {
      if(!head) {assert.ok(!existingRef,'Required existing R2 object missing');await io.put(reference,bytes,expected.pdf?'application/pdf':expected.mime);}
      const stored=await io.get(reference);
      assert.ok(stored,'Uploaded R2 object missing');verify(stored,verified,expected.pdf);
      record={reference,...verified,destination:io.destination,verifiedAt:new Date(now()).toISOString()};
    }
    objects.set(reference,record);return record;
  }
  return {stage,objects};
}

async function save(file,value) {
  await writeFile(file+'.tmp',JSON.stringify(value,null,2),{mode:0o600});await rename(file+'.tmp',file);
}
async function backupEvidence(env) {
  const backup=env.VERIFIED_BACKUP_FILE,evidence=env.VERIFIED_RESTORE_EVIDENCE_FILE;
  assert.ok(backup&&evidence,'Backup and successful restore evidence files required before every DB write');
  assert.ok((await stat(backup)).size>1000,'Backup too small');
  const backupSha=await fileHash(backup),raw=await readFile(evidence),proof=JSON.parse(raw);
  assert.equal(proof.backup_sha256,backupSha);assert.equal(proof.restore_verified,true);
  assert.ok(proof.restored_at && Number.isFinite(Date.parse(proof.restored_at)) && Date.parse(proof.restored_at)<=Date.now() && proof.database_fingerprint===env.MIGRATION_DATABASE_FINGERPRINT,'Restore evidence target mismatch');
  return {backupSha,evidenceSha:sha(raw)};
}
async function guardDatabase(sql,env) {
  assert.equal(env.REAL_TRANSACTIONS_ENABLED,'false','Close real transactions before DB writes');
  assert.equal(env.PRIVATE_STORAGE_MIGRATION_WRITES,'CONFIRM','Explicit DB-write confirmation required');
  const target=await sql`SELECT current_database() AS database`;
  const url=new URL(env.DATABASE_URL);
  const identity=sha(`${url.hostname}:${url.port||5432}/${target[0].database}`);
  assert.equal(env.MIGRATION_DATABASE_FINGERPRINT,identity,'Database fingerprint mismatch');
  return backupEvidence(env);
}

export async function cutover(sql,plan,objects,mapping,evidence,destination) {
  await sql.begin(async tx=>{
    await tx`SELECT pg_advisory_xact_lock(hashtext('sof-private-storage-migration'))`;
    for(const table of [...new Set(plan.cells.map(cell=>cell.table))].sort())await tx`LOCK TABLE ${tx(table)} IN SHARE ROW EXCLUSIVE MODE`;
    const current=await inventory(tx);assert.equal(current.fingerprint,plan.fingerprint,'Inventory changed; rebuild plan before cutover');assert.deepEqual(current.blockers,[]);
    await tx.unsafe(await readFile(new URL('../db/migrations/032-private-storage-migration.sql',import.meta.url),'utf8'));
    const [existing]=await tx`SELECT * FROM private_storage_migration_batches WHERE id=${plan.batchId}`;
    assert.ok(!existing,'Batch already exists; inspect ledger instead of replaying');
    await tx`INSERT INTO private_storage_migration_batches(id,status,manifest_sha256,summary_sha256,inventory_sha256,backup_sha256,restore_evidence_sha256,r2_destination,object_count)
      VALUES (${plan.batchId},'APPLIED',${plan.manifestSha},${plan.summarySha},${plan.fingerprint},${evidence.backupSha},${evidence.evidenceSha},${destination},${objects.length})`;
    const objectRows=objects.map(o=>({batch_id:plan.batchId,reference:o.reference,sha256:o.sha256,bytes:o.bytes,verified_at:o.verifiedAt}));
    for(let offset=0;offset<objectRows.length;offset+=1000)await tx`INSERT INTO private_storage_migration_objects ${tx(objectRows.slice(offset,offset+1000),'batch_id','reference','sha256','bytes','verified_at')}`;
    const refs=[];
    for(const cell of plan.cells) {
      const replacement=replaceLeaves(cell.original,mapping);
      if(canonical(replacement)===canonical(cell.original))continue;
      refs.push({batch_id:plan.batchId,table_name:cell.table,row_id:cell.rowId,column_name:cell.column,
        original_value:cell.original,replacement_value:replacement,type:cell.type});
    }
    for(let offset=0;offset<refs.length;offset+=1000)await tx`INSERT INTO private_storage_migration_refs(batch_id,table_name,row_id,column_name,original_value,replacement_value)
      SELECT batch_id,table_name,row_id,column_name,original_value,replacement_value FROM jsonb_to_recordset(${tx.json(refs.slice(offset,offset+1000))})
      AS x(batch_id uuid,table_name text,row_id text,column_name text,original_value jsonb,replacement_value jsonb)`;
    await updateGroups(tx,refs,'replacement_value');
    await tx`CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())`;
    await tx`INSERT INTO schema_migrations(name) VALUES ('032-private-storage-migration.sql') ON CONFLICT(name) DO NOTHING`;
  });
}

async function updateGroups(tx,refs,valueField) {
  const groups=new Map();
  for(const ref of refs) {
    const key=ref.table_name+'.'+ref.column_name;
    if(!groups.has(key))groups.set(key,[]);groups.get(key).push(ref);
  }
  for(const group of groups.values()) {
    const {table_name:table,column_name:column}=group[0];
    const [metadata]=await tx`SELECT data_type,udt_name FROM information_schema.columns WHERE table_schema='public' AND table_name=${table} AND column_name=${column}`;
    assert.ok(metadata&&['text','varchar','json','jsonb'].includes(metadata.udt_name),'Unsupported reference column type');
    const rows=group.map(ref=>({id:ref.row_id,value:ref[valueField]}));
    const expression=metadata.udt_name==='jsonb'?tx.unsafe('x.value'):metadata.udt_name==='json'?tx.unsafe('x.value::json'):tx.unsafe("x.value #>> '{}'");
    const changed=await tx`UPDATE ${tx(table)} AS target SET ${tx(column)}=${expression}
      FROM jsonb_to_recordset(${tx.json(rows)}) AS x(id uuid,value jsonb) WHERE target.id=x.id RETURNING target.id`;
    assert.equal(changed.length,rows.length,'Reference row disappeared');
  }
}

async function appliedBatch(sql,plan) {
  if(!sql)return false;
  const [exists]=await sql`SELECT to_regclass('public.private_storage_migration_batches') AS name`;
  if(!exists.name)return false;
  const [batch]=await sql`SELECT * FROM private_storage_migration_batches WHERE id=${plan.batchId}`;
  if(!batch)return false;
  assert.equal(batch.status,'APPLIED','Batch rolled back: archive checkpoint before starting another batch');
  assert.equal(batch.manifest_sha256,plan.manifestSha);
  assert.equal(batch.summary_sha256,plan.summarySha);
  assert.equal(batch.inventory_sha256,plan.fingerprint);
  if(plan.destination)assert.equal(batch.r2_destination,plan.destination);
  return true;
}

export async function rollback(sql,batchId) {
  await sql.begin(async tx=>{
    await tx`SELECT pg_advisory_xact_lock(hashtext('sof-private-storage-migration'))`;
    const [batch]=await tx`SELECT * FROM private_storage_migration_batches WHERE id=${batchId} FOR UPDATE`;
    assert.ok(batch,'Batch not found');if(batch.status==='ROLLED_BACK')return;
    const refs=await tx`SELECT * FROM private_storage_migration_refs WHERE batch_id=${batchId} ORDER BY table_name,row_id,column_name`;
    for(const table of [...new Set(refs.map(r=>r.table_name))].sort())await tx`LOCK TABLE ${tx(table)} IN SHARE ROW EXCLUSIVE MODE`;
    for(const table of [...new Set(refs.map(r=>r.table_name))].sort()) {
      const rows=await tx`SELECT * FROM ${tx(table)} WHERE id IN (SELECT x.id FROM jsonb_to_recordset(${tx.json(refs.filter(r=>r.table_name===table).map(r=>({id:r.row_id})))}) AS x(id uuid))`;
      const byId=new Map(rows.map(row=>[String(row.id),row]));
      for(const ref of refs.filter(r=>r.table_name===table))assert.ok(byId.has(ref.row_id)&&canonical(byId.get(ref.row_id)[ref.column_name])===canonical(ref.replacement_value),'Rollback conflict: entire batch aborted');
    }
    await updateGroups(tx,refs,'original_value');
    await tx`UPDATE private_storage_migration_batches SET status='ROLLED_BACK',rolled_back_at=now() WHERE id=${batchId}`;
  });
}

async function selfTest() {
  const original={files:['tickets/a.pdf',{previous:'tickets-revisions/b.pdf',untouched:'finance'}]};
  const replaced=replaceLeaves(original,new Map([['tickets/a.pdf','r2:test/a'],['tickets-revisions/b.pdf','r2:test/b']]));
  assert.equal(replaced.files[0],'r2:test/a');assert.equal(replaced.files[1].untouched,'finance');
  assert.equal(original.files[0],'tickets/a.pdf');
  assert.throws(()=>verify(Buffer.from('bad'),{sha256:'a'.repeat(64)},true));
  assert.throws(()=>verify(Buffer.from('bad'),{},true));
  assert.equal(fingerprint({b:2,a:1}),fingerprint({a:1,b:2}));
  const source={tickets:[{id:randomUUID(),file_key:'tickets/a.pdf',file_hash:'a'.repeat(64)}],proofs:[],revisions:[],payloadReferences:[]};
  const result=await inventory(null,source);assert.equal(result.cells.length,1);assert.equal(result.objects.length,1);
  await assert.rejects(inventory(null,{...source,payloadReferences:['unhandled']}));
  await assert.rejects(backupEvidence({}));
  const env={STORAGE_PROVIDER:'r2',R2_ACCOUNT_ID:'a'.repeat(32),R2_BUCKET_NAME:'test-private',R2_ACCESS_KEY_ID:'dummy',R2_SECRET_ACCESS_KEY:'dummy'};
  const stored=new Map(),metadata=new Map();let puts=0,gets=0,heads=0;
  const client={async send(command) {
    const {Key,Body,IfNoneMatch}=command.input;
    if(command.constructor.name==='PutObjectCommand') {
      assert.equal(IfNoneMatch,'*');puts++;
      assert.equal(command.input.Metadata.sha256,sha(Body));assert.equal(command.input.StorageClass,'STANDARD');
      if(stored.has(Key))throw {$metadata:{httpStatusCode:412}};
      stored.set(Key,Buffer.from(Body));metadata.set(Key,command.input.Metadata);return {};
    }
    if(command.constructor.name==='HeadObjectCommand') {
      heads++;
      if(!stored.has(Key)){const error=Error('missing');error.name='NotFound';throw error;}
      return {ContentLength:stored.get(Key).length,Metadata:metadata.get(Key)};
    }
    assert.equal(command.constructor.name,'GetObjectCommand');gets++;
    if(!stored.has(Key)){const error=Error('missing');error.name='NoSuchKey';throw error;}
    const data=stored.get(Key);
    return {Body:{transformToWebStream:()=>new Blob([data]).stream()},ContentLength:data.length,ContentType:'application/pdf'};
  }};
  const io=await r2Transport(env,client),pdf=Buffer.from('%PDF-self-test');
  assert.equal(await io.get('r2:test/a.pdf'),null);
  await io.put('r2:test/a.pdf',pdf,'application/pdf');
  await io.put('r2:test/a.pdf',Buffer.from('wrong'),'application/pdf');
  verify(await io.get('r2:test/a.pdf'),{sha256:sha(pdf),bytes:pdf.length},true);
  await assert.rejects(io.get('tickets/a.pdf'));assert.equal(puts,2);assert.equal(gets,2);
  await assert.rejects(io.head('tickets/a.pdf'));assert.equal(await io.head('r2:missing/object'),null);
  const prefix='selftest/resume',expected={sha256:sha(pdf),bytes:pdf.length,pdf:true};
  let clock=Date.now();const now=()=>clock;
  const first=objectVerifier(io,{prefix,now});
  const baseline=gets,initial=await first.stage(pdf,expected);
  assert.equal(gets,baseline+1,'Initial stage performs one full GET');
  const records={source:initial};clock+=1000;
  const resume=options=>objectVerifier(io,{prefix,records,checkpointDestination:io.destination,now,...options});
  const resumed=await resume().stage(pdf,expected);
  assert.equal(gets,baseline+1,'Fresh checkpoint resumes with HEAD only');
  assert.equal(resumed.verifiedAt,initial.verifiedAt);assert.ok(resumed.headVerifiedAt);
  assert.equal(Date.parse(resumed.headVerifiedAt),clock);assert.ok(heads>=3);
  metadata.delete(initial.reference.slice(3));
  assert.equal((await resume().stage(pdf,expected)).verifiedAt,initial.verifiedAt,'Legacy PUT without metadata accepts recent GET evidence');
  assert.equal(gets,baseline+1);
  const objectKey=initial.reference.slice(3);
  metadata.set(objectKey,{sha256:'0'.repeat(64)});
  await assert.rejects(resume().stage(pdf,expected),/metadata drift/);
  assert.equal(gets,baseline+1,'Metadata mismatch fails, never falls back');
  metadata.delete(objectKey);stored.set(objectKey,Buffer.concat([pdf,Buffer.from('x')]));
  await assert.rejects(resume().stage(pdf,expected),/size drift/);
  assert.equal(gets,baseline+1);stored.set(objectKey,pdf);
  await resume({verifyFull:true}).stage(pdf,expected);assert.equal(gets,baseline+2);
  clock+=3_600_000;
  await resume().stage(pdf,expected);assert.equal(gets,baseline+3,'Old GET timestamp expires even after HEADs');
  clock=Date.parse(initial.verifiedAt)-1;
  await resume().stage(pdf,expected);assert.equal(gets,baseline+4,'Future timestamps cannot authorize HEAD-only verification');
  clock=Date.parse(initial.verifiedAt)+2000;
  await resume({records:{}}).stage(pdf,expected);assert.equal(gets,baseline+5);
  await resume({checkpointDestination:'other/bucket'}).stage(pdf,expected);assert.equal(gets,baseline+6);
  await resume({records:{source:{...initial,sha256:'0'.repeat(64)}}}).stage(pdf,expected);assert.equal(gets,baseline+7);
  await resume({records:{source:{...initial,reference:'r2:different/key'}}}).stage(pdf,expected);assert.equal(gets,baseline+8);
  await resume({prefix:'different/prefix'}).stage(pdf,expected,initial.reference);assert.equal(gets,baseline+9,'Existing refs outside exact content-addressed prefix require GET');
  let bodyReads=0,bodyFailures=1;
  const flakyClient={async send() {
    bodyReads++;
    return {Body:{transformToWebStream:()=>bodyFailures-->0
      ?new ReadableStream({start(controller){controller.error(new Error('connection reset'));}})
      :new Blob([pdf]).stream()},ContentLength:pdf.length,ContentType:'application/pdf'};
  }};
  const flaky=await r2Transport(env,flakyClient);
  assert.deepEqual(await flaky.get('r2:test/retry.pdf'),pdf);
  assert.equal(bodyReads,2,'Interrupted body is retried once');
  bodyReads=0;bodyFailures=2;
  await assert.rejects(flaky.get('r2:test/retry.pdf'),/Private storage stream failed/);
  assert.equal(bodyReads,2,'Repeated interruption stops after two reads');
  let deniedReads=0;
  const denied=await r2Transport(env,{async send(){deniedReads++;throw new Error('AccessDenied');}});
  await assert.rejects(denied.get('r2:test/denied.pdf'));
  assert.equal(deniedReads,1,'Authorization failures are never retried by migration');
  console.log('Self-test passed: reference/integrity checks, conditional uploads + SHA metadata, full initial GET, recent HEAD-only resume with/without legacy metadata, unchanged GET timestamp, force-full/stale/missing/mismatched evidence fallback, drift refusal, no legacy reads.');
}

async function selfTestDatabase(env) {
  const url=new URL(env.DATABASE_URL||'postgres://postgres@127.0.0.1:55439/sof_r2_migration_test');
  assert.equal(url.hostname,'127.0.0.1');assert.match(url.pathname,/^\/sof_r2_migration_test(?:_[a-z0-9_]+)?$/,'Self-test requires dedicated new database name');
  const databaseName=url.pathname.slice(1);
  const adminUrl=new URL(url);adminUrl.pathname='/postgres';
  const admin=postgres(adminUrl.href,{max:1,connect_timeout:3});
  try {
    const [exists]=await admin`SELECT 1 AS n FROM pg_database WHERE datname=${databaseName}`;
    if(!exists)await admin.unsafe('CREATE DATABASE "'+databaseName+'"');
  }finally{await admin.end();}
  const sql=postgres(url.href,{max:2,onnotice:()=>{},connect_timeout:3});
  try {
    const [nonempty]=await sql`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'`;
    assert.equal(nonempty.n,0,'Self-test database must be empty; preserve prior run evidence or use a fresh instance');
    await sql.unsafe(`CREATE TABLE ticket_inventory(id uuid PRIMARY KEY,file_key text,file_hash text,barcode text,status text,allocation_id uuid,amount bigint);
      CREATE TABLE payment_submissions(id uuid PRIMARY KEY,receipt_file_key text,receipt_size int,receipt_mime text,status text,amount bigint);
      CREATE TABLE ticket_pdf_revisions(id uuid PRIMARY KEY,previous_file_key text,previous_file_hash text,replacement_file_key text,replacement_file_hash text);
      CREATE TABLE delivery_jobs(id uuid PRIMARY KEY,payload jsonb,status text);
      CREATE TABLE audit_logs(id uuid PRIMARY KEY,details jsonb);`);
    const tickets=Array.from({length:985},(_,i)=>({id:randomUUID(),file_key:`tickets/${i}.pdf`,file_hash:sha('new-'+i),barcode:'QR-'+i,status:i%2?'SOLD':'AVAILABLE',allocation_id:randomUUID(),amount:500000}));
    await sql`INSERT INTO ticket_inventory ${sql(tickets)}`;
    const revisions=tickets.map((t,i)=>({id:randomUUID(),previous_file_key:`tickets/old-${i}.pdf`,previous_file_hash:sha('old-'+i),replacement_file_key:t.file_key,replacement_file_hash:t.file_hash}));
    await sql`INSERT INTO ticket_pdf_revisions ${sql(revisions)}`;
    const proofId=randomUUID();
    await sql`INSERT INTO payment_submissions VALUES (${proofId},'payment-proofs/one.png',8,'image/png','VERIFIED',500000)`;
    await sql`INSERT INTO delivery_jobs VALUES (${randomUUID()},${sql.json({nested:{pdf:tickets[0].file_key},attempt:3})},'SENT')`;
    await sql`INSERT INTO audit_logs VALUES (${randomUUID()},${sql.json({original:tickets[0].file_key})})`;
    const before=await inventory(sql),batchId=randomUUID();
    assert.equal(before.objects.length,1971);assert.equal(before.cells.length,2957);assert.deepEqual(before.blockers,[]);
    const immutable=await sql`SELECT id,barcode,status,allocation_id,amount FROM ticket_inventory ORDER BY id`;
    const proofBefore=await sql`SELECT status,amount FROM payment_submissions`;
    const auditBefore=await sql`SELECT * FROM audit_logs`;
    const plan={...before,batchId,manifestSha:approvedManifest,summarySha:approvedSummary};
    const mapping=new Map(before.objects.map(o=>[o.ref,`r2:selftest/${o.sha256||sha(o.ref)}`]));
    const objects=before.objects.map(o=>({reference:mapping.get(o.ref),sha256:o.sha256||sha(o.ref),bytes:o.bytes||100,verifiedAt:new Date().toISOString()}));
    const schema=await readFile(new URL('../db/migrations/032-private-storage-migration.sql',import.meta.url),'utf8');
    await sql.unsafe(schema);await sql.unsafe(schema);
    // A stale inventory must roll back everything, including the new ledger row.
    const stale={...plan,fingerprint:'invalid'};
    await assert.rejects(cutover(sql,stale,objects,mapping,{backupSha:'b'.repeat(64),evidenceSha:'e'.repeat(64)},'test/bucket'));
    assert.equal((await sql`SELECT count(*)::int AS n FROM private_storage_migration_batches`)[0].n,0);
    await cutover(sql,plan,objects,mapping,{backupSha:'b'.repeat(64),evidenceSha:'e'.repeat(64)},'test/bucket');
    assert.equal(await appliedBatch(sql,plan),true,'Apply/dry-run replay recognizes ledger before changed fingerprint');
    assert.equal(await appliedBatch(sql,plan),true);
    assert.notEqual((await inventory(sql)).fingerprint,before.fingerprint);
    assert.deepEqual(await sql`SELECT id,barcode,status,allocation_id,amount FROM ticket_inventory ORDER BY id`,immutable);
    assert.deepEqual(await sql`SELECT status,amount FROM payment_submissions`,proofBefore);
    assert.deepEqual(await sql`SELECT * FROM audit_logs`,auditBefore);
    assert.equal((await sql`SELECT payload FROM delivery_jobs`)[0].payload.nested.pdf,mapping.get(tickets[0].file_key));
    // One conflicting cell prevents the entire rollback; no partial restoration.
    await sql`UPDATE payment_submissions SET receipt_file_key='r2:subsequent/changed' WHERE id=${proofId}`;
    await assert.rejects(rollback(sql,batchId),/Rollback conflict/);
    assert.equal((await sql`SELECT status FROM private_storage_migration_batches`)[0].status,'APPLIED');
    assert.equal((await sql`SELECT count(*)::int AS n FROM ticket_inventory WHERE file_key LIKE 'r2:%'`)[0].n,985);
    await sql`UPDATE payment_submissions SET receipt_file_key=${mapping.get('payment-proofs/one.png')} WHERE id=${proofId}`;
    await rollback(sql,batchId);await rollback(sql,batchId);
    assert.equal((await inventory(sql)).fingerprint,before.fingerprint);
    assert.equal((await sql`SELECT count(*)::int AS n FROM private_storage_migration_objects`)[0].n,1971,'Objects retained after rollback');
    assert.equal((await sql`SELECT count(*)::int AS n FROM private_storage_migration_refs`)[0].n,2957,'Original refs retained');
    console.log('DB self-test passed: 985 tickets + 985 revisions + proof + nested payload, 1971 objects; schema rerun, stale-plan atomic abort, apply replay, invariant preservation, whole-batch rollback conflict/restore/replay, retained ledger. Database retained for inspection.');
  } finally {await sql.end();}
}

export async function main(args=process.argv.slice(2),env=process.env) {
  if(args.includes('--help')) {console.log('Default: dry-run. --upload stages/verifies objects; --apply verifies then atomically changes refs; --verify-full forces full GETs instead of recent checkpoint + HEAD; --rollback UUID restores whole ledger batch; --local-only validates 985 local PDFs. See docs/r2-migration.md.');return;}
  if(args.includes('--self-test'))return selfTest();
  if(args.includes('--self-test-db'))return selfTestDatabase(env);
  const option=name=>args.includes(name)?args[args.indexOf(name)+1]:undefined;
  const inventoryFile=option('--inventory-file')||env.PRIVATE_STORAGE_INVENTORY_FILE;
  const source=inventoryFile?JSON.parse(await readFile(inventoryFile,'utf8')):null;
  let local;
  if(!args.includes('--rollback'))local=await validateLocal(env.PRIVATE_TICKET_VALIDATION||'C:/Users/ACCOUNTING/.codex/private/symphonyoffaith/tickets-2026-12-08');
  if(args.includes('--local-only')) {console.log('Validated 985 PDFs, summary/manifest and available historical local source hashes.');return;}
  if(args.includes('--apply')||args.includes('--rollback'))assert.ok(env.DATABASE_URL,'Live database required for apply/rollback');
  assert.ok(source||env.DATABASE_URL,'Supply --inventory-file for offline inventory');
  const url=env.DATABASE_URL?new URL(env.DATABASE_URL):null;
  const sql=url?postgres(url.href,{max:2,prepare:false,connect_timeout:15,ssl:['localhost','127.0.0.1'].includes(url.hostname)?false:'require'}):null;
  try {
    const rollbackIndex=args.indexOf('--rollback');
    if(rollbackIndex>=0) {const evidence=await guardDatabase(sql,env);assert.ok(evidence);await rollback(sql,args[rollbackIndex+1]);console.log('Whole batch rollback complete; all objects retained.');return;}
    const current=source&&!args.includes('--apply')?await inventory(null,source):await sql.begin('isolation level repeatable read read only',tx=>inventory(tx));
    const fingerprintTarget=sql?sha(`${url.hostname}:${url.port||5432}/${(await sql`SELECT current_database() AS name`)[0].name}`):null;
    const journal=path.join(local.root,'r2-migration-checkpoint.json');
    let plan;
    try {plan=JSON.parse(await readFile(journal,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
    const prefix=env.R2_MIGRATION_PREFIX||'private-migration/2026-12-08';
    assert.match(prefix,/^[A-Za-z0-9][A-Za-z0-9/_-]*$/);assert.ok(!prefix.endsWith('/')&&!prefix.includes('//')&&!prefix.includes('..'));
    if(plan) {
      if(plan.databaseFingerprint&&fingerprintTarget)assert.equal(plan.databaseFingerprint,fingerprintTarget);
      assert.equal(plan.manifestSha,local.manifestSha);assert.equal(plan.summarySha,local.summarySha);assert.equal(plan.prefix,prefix);
      if(await appliedBatch(sql,plan)) {console.log('Batch already applied; ledger retained. '+plan.batchId);return;}
      if(!plan.databaseFingerprint)plan.databaseFingerprint=fingerprintTarget;
      assert.equal(plan.fingerprint,current.fingerprint,'Database refs changed; archive checkpoint and rebuild dry-run');
    } else plan={batchId:randomUUID(),...current,manifestSha:local.manifestSha,summarySha:local.summarySha,databaseFingerprint:fingerprintTarget,prefix,verified:{}};
    const rows=source&&!args.includes('--apply')?source.tickets:await sql`SELECT t.barcode,t.file_hash,c.name FROM ticket_inventory t JOIN ticket_classes c ON c.id=t.class_id WHERE t.is_demo=false AND c.mode='VENUE'`;
    assert.equal(rows.length,985);
    for(const entry of local.entries)assert.ok(rows.some(row=>row.barcode===entry.barcode&&row.file_hash===entry.sha256&&row.name===entry.category),'Production source does not match validated replacement PDF');
    const overrides=await localIndex(option('--local-index')||env.PRIVATE_STORAGE_LOCAL_MANIFESTJSON||env.PRIVATE_STORAGE_LOCAL_MANIFEST,local,plan.objects);
    await findHistorical(local,plan.objects.filter(o=>!overrides.has(o.ref)));
    const unresolved=plan.objects.filter(object=>!object.ref.startsWith('r2:')&&!local.hashes.has(object.sha256)&&!overrides.has(object.ref));
    const report={batchId:plan.batchId,databaseFingerprint:fingerprintTarget,localPDFs:985,referenceCells:plan.cells.length,requiredObjects:plan.objects.length,requiredMissingLocal:unresolved.map(o=>({ref:o.ref,locations:o.locations})),blockers:plan.blockers,immutableAuditReferences:plan.observed};
    await save(path.join(local.root,'r2-migration-inventory.json'),report);
    assert.deepEqual(plan.blockers,[],'Unhandled storage references block migration; inspect private inventory report');
    if(!args.includes('--upload')&&!args.includes('--apply')) {console.log(JSON.stringify({batchId:plan.batchId,databaseFingerprint:fingerprintTarget,localPDFs:985,referenceCells:plan.cells.length,requiredObjects:plan.objects.length,requiredMissingLocal:unresolved.length,dryRun:true}));return;}
    const evidence=args.includes('--apply')?await guardDatabase(sql,env):null;
    if(args.includes('--apply')&&unresolved.length&&env.ALLOW_REQUIRED_BLOB_READS!=='true')throw Error('Required objects missing locally; no DB writes. Stage PDFs with --upload while awaiting proof.');
    const io=await r2Transport(env);if(plan.destination)assert.equal(plan.destination,io.destination);
    const checkpointDestination=plan.destination;plan.destination=io.destination;
    await save(journal,plan);
    const {objects,stage}=objectVerifier(io,{prefix,records:plan.verified,checkpointDestination,verifyFull:args.includes('--verify-full')});
    const mapping=new Map();
    const missing=[];
    const concurrency=Number(env.PRIVATE_STORAGE_MIGRATION_CONCURRENCY||10);
    assert.ok(Number.isInteger(concurrency)&&concurrency>=1&&concurrency<=32,'Concurrency must be 1..32');
    async function batched(items,run) {
      for(let offset=0;offset<items.length;offset+=concurrency) {
        // Wait for every operation to settle before one deterministic checkpoint write.
        const results=await Promise.allSettled(items.slice(offset,offset+concurrency).map(run));
        for(let i=0;i<results.length;i++)if(results[i].status==='fulfilled'&&results[i].value) {
          const [id,record]=results[i].value;plan.verified[id]=record;
        }
        await save(journal,plan);
        if(offset%256<concurrency||offset+concurrency>=items.length)console.log(`R2 verified batch: ${Math.min(offset+concurrency,items.length)}/${items.length}`);
        const failed=results.find(r=>r.status==='rejected');if(failed)throw failed.reason;
      }
    }
    // All 985 validated replacement PDFs are staged, even without a current ref.
    await batched(local.entries,async entry=>{
      const object=await stage(await readFile(entry.path),{sha256:entry.sha256,bytes:Number(entry.bytes),pdf:true});
      return [entry.sha256,object];
    });
    await batched(plan.objects,async object=>{
      let bytes;
      if(overrides.has(object.ref))bytes=await readFile(overrides.get(object.ref).path);
      else if(local.hashes.has(object.sha256))bytes=await readFile(local.hashes.get(object.sha256).path);
      else if(object.ref.startsWith('r2:')) {bytes=await io.get(object.ref);assert.ok(bytes,'Required existing R2 object missing');}
      else {
        if(env.ALLOW_REQUIRED_BLOB_READS!=='true') {missing.push({ref:object.ref,locations:object.locations,reason:'Required local source unavailable; Blob reads disabled'});return null;}
        assert.equal(env.ALLOW_REQUIRED_BLOB_READS,'true');
        assert.ok(storageRef(object.ref),'Unrecognized Blob source; explicit handler required');
        const {get}=await import('@vercel/blob');
        let blob;
        try {blob=await get(object.ref,{access:'private'});}catch {missing.push({ref:object.ref,locations:object.locations,reason:'Required Blob GET denied or failed; no automatic retry'});return null;}
        if(!blob?.stream) {missing.push({ref:object.ref,locations:object.locations,reason:'Required Blob source missing'});return null;}
        bytes=Buffer.from(await new Response(blob.stream).arrayBuffer());
        if(object.bytes!=null)assert.equal(bytes.length,object.bytes);
      }
      const indexed=overrides.get(object.ref);
      const expected={...object,...(indexed?{sha256:indexed.sha256,bytes:indexed.bytes,mime:indexed.mime}:{} )};
      const staged=await stage(bytes,expected,object.ref.startsWith('r2:')?object.ref:null);
      mapping.set(object.ref,staged.reference);return [object.ref,staged];
    });
    if(missing.length) {
      await save(path.join(local.root,'r2-migration-missing.json'),{batchId:plan.batchId,verifiedObjects:objects.size,missing:missing.sort((a,b)=>a.ref.localeCompare(b.ref))});
      throw Error(`Verified ${objects.size} available objects (full GET or recent GET plus fresh HEAD); ${missing.length} required objects missing. Database unchanged; full cutover blocked. Supply --local-index and resume.`);
    }
    assert.equal(mapping.size,plan.objects.length,'Not all required objects verified');
    if(args.includes('--apply')) {await cutover(sql,plan,[...objects.values()],mapping,evidence,io.destination);console.log('Atomic cutover complete. Batch '+plan.batchId);}
    else console.log('All local and required objects verified (full GET or recent GET plus fresh HEAD); database unchanged. Batch '+plan.batchId);
  } finally {if(sql)await sql.end();}
}

if(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url)main().catch(error=>{
  // Provider/database diagnostics can contain credentials or signed URLs.
  console.error('Private storage migration stopped: '+(error instanceof assert.AssertionError?error.message.split('\n')[0]:error.message?.replace(/https?:\/\/\S+/g,'[redacted URL]')));process.exitCode=1;
});
