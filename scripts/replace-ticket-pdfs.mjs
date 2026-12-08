import assert from "node:assert/strict";
import {readFile,writeFile,stat} from "node:fs/promises";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {parse} from "csv-parse/sync";
import postgres from "postgres";
import {putPrivateObject,openPrivateObject} from "../lib/private-storage.ts";

const root=path.resolve(process.env.PRIVATE_TICKET_VALIDATION||"");
assert.ok(!root.startsWith(path.resolve(process.cwd())+path.sep),"Keep ticket validation outside Git");
const summary=JSON.parse(await readFile(path.join(root,"validation-summary.json"),"utf8"));
assert.equal(summary.total,985);assert.equal(summary.passed,985);assert.equal(summary.barcode_matches,985);assert.equal(summary.fullpage_matches,985);
assert.deepEqual(summary.conflicts,[]);
const raw=await readFile(summary.manifest_path);
const sha=value=>createHash("sha256").update(value).digest("hex");
assert.equal(sha(raw),summary.manifest_sha256);
const entries=parse(raw,{columns:true,bom:true});
const capacity={VVIP:77,VIP:77,GOLD:177,SILVER:277,REGULER:377};
const database=new URL(process.env.DATABASE_URL);
const sql=postgres(database.href,{max:2,prepare:false,connect_timeout:20,ssl:["localhost","127.0.0.1"].includes(database.hostname)?false:"require"});
const apply=process.argv.includes("--apply");
const checkpoint=path.join(root,"r2-pdf-replacement-checkpoint.json");
const concurrency=Number(process.env.TICKET_UPLOAD_CONCURRENCY||4);
assert.ok(Number.isInteger(concurrency)&&concurrency>=1&&concurrency<=12);
let plan;
try{plan=JSON.parse(await readFile(checkpoint,"utf8"));}catch(error){if(error.code!=="ENOENT")throw error;plan={batchId:randomUUID(),archiveHash:summary.archive_sha256,files:{}};}
assert.equal(plan.archiveHash,summary.archive_sha256);
try{
  const rows=await sql`SELECT t.id,t.file_key,t.file_hash,t.original_name,t.barcode,t.status,c.name,c.capacity FROM ticket_inventory t JOIN ticket_classes c ON c.id=t.class_id WHERE t.is_demo=false AND c.mode='VENUE' ORDER BY t.id`;
  assert.equal(rows.length,985);
  for(const [category,count]of Object.entries(capacity))assert.equal(entries.filter(row=>row.category===category).length,count);
  for(const row of entries){
    assert.equal(row.status,"pass");assert.equal(row.barcode,row.expected_barcode);
    const current=rows.find(item=>item.barcode===row.barcode);assert.ok(current,"Original QR missing from production inventory");
    assert.equal(current.name,row.category);assert.equal(Number(current.capacity),capacity[row.category]);
    assert.ok([row.existing_manifest_sha256,row.sha256].includes(current.file_hash),"Production source hash changed; reconcile first");
    const file=path.resolve(row.path);assert.ok(file.startsWith(root+path.sep));
    const bytes=await readFile(file);assert.equal(sha(bytes),row.sha256);assert.equal(bytes.subarray(0,5).toString(),"%PDF-");
  }
  console.log('Validated all 985 replacement identities, original QR mappings, source hashes and capacity.');
  if(!apply){console.log('Dry run only; no uploads or inventory updates.');process.exitCode=0;}
  else{
    assert.equal(process.env.STORAGE_PROVIDER,"r2","PDF replacements require private R2 storage");
    assert.equal(process.env.CONFIRM_TICKET_PDF_REPLACEMENT,"VALIDATED_985");
    assert.equal(process.env.REAL_TRANSACTIONS_ENABLED,"false");
    const backup=process.env.VERIFIED_BACKUP_FILE;assert.ok(backup);assert.ok((await stat(backup)).size>1000);
    const [actor]=await sql`SELECT id FROM users WHERE email=${process.env.TICKET_REPLACEMENT_ADMIN_EMAIL} AND role='ADMIN' AND is_demo=false`;
    assert.ok(actor,"Existing production Administrator required");
    const [sales]=await sql`SELECT count(*)::int AS n FROM ticket_classes WHERE mode='VENUE' AND sale_enabled=true`;
    assert.equal(sales.n,0,"Venue sales must remain closed during replacement");
    let completed=0;
    for(let offset=0;offset<entries.length;offset+=concurrency){
      const updates=await Promise.all(entries.slice(offset,offset+concurrency).map(async row=>{
        const current=rows.find(item=>item.barcode===row.barcode);
        if(current.file_hash===row.sha256){assert.ok(current.file_key.startsWith("r2:"),"Run the storage migration before replacing existing Blob PDFs");return[row.zip_path,{key:current.file_key,hash:row.sha256}];}
        if(plan.files[row.zip_path]?.hash===row.sha256 && plan.files[row.zip_path].key.startsWith("r2:"))return[row.zip_path,plan.files[row.zip_path]];
        const uploaded=await putPrivateObject(`tickets-revisions/${plan.batchId}/${row.zip_path}`,await readFile(row.path),{contentType:"application/pdf"});
        const verified=await openPrivateObject(uploaded.key);assert.ok(verified?.stream);
        assert.equal(sha(Buffer.from(await new Response(verified.stream).arrayBuffer())),row.sha256);
        return[row.zip_path,{key:uploaded.key,hash:row.sha256}];
      }));
      for(const[key,value]of updates)plan.files[key]=value;
      await writeFile(checkpoint,JSON.stringify(plan,null,2));completed+=updates.length;
      if(completed%100<concurrency||completed===985)console.log('Private replacement PDFs verified: '+completed+'/985');
    }
    await sql.begin(async tx=>{
      await tx`SELECT pg_advisory_xact_lock(hashtext('sof-ticket-pdf-replacement'))`;
      const locked=await tx`SELECT t.id,t.class_id,t.file_key,t.file_hash,t.original_name,t.barcode,c.name FROM ticket_inventory t JOIN ticket_classes c ON c.id=t.class_id WHERE t.is_demo=false AND c.mode='VENUE' ORDER BY t.id FOR UPDATE OF t`;
      assert.equal(locked.length,985);
      const changes=[];
      for(const row of entries){
        const current=locked.find(item=>item.barcode===row.barcode);assert.ok(current);assert.equal(current.name,row.category);
        if(current.file_hash===row.sha256)continue;
        assert.equal(current.file_hash,row.existing_manifest_sha256);
        const file=plan.files[row.zip_path];assert.equal(file.hash,row.sha256);
        const name=path.basename(row.path);
        changes.push({batch_id:plan.batchId,ticket_id:current.id,previous_file_key:current.file_key,previous_file_hash:current.file_hash,previous_name:current.original_name,replacement_file_key:file.key,replacement_file_hash:file.hash,replacement_name:name,actor_id:actor.id});
      }
      if(changes.length){
        await tx`INSERT INTO ticket_pdf_revisions ${tx(changes,'batch_id','ticket_id','previous_file_key','previous_file_hash','previous_name','replacement_file_key','replacement_file_hash','replacement_name','actor_id')} ON CONFLICT(batch_id,ticket_id) DO NOTHING`;
        await tx`UPDATE ticket_inventory t SET file_key=x.replacement_file_key,file_hash=x.replacement_file_hash,original_name=x.replacement_name
          FROM jsonb_to_recordset(${tx.json(changes)}) AS x(ticket_id uuid,replacement_file_key text,replacement_file_hash text,replacement_name text)
          WHERE t.id=x.ticket_id`;
      }
      await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${actor.id},'REPLACE_TICKET_PDFS',${plan.batchId},${tx.json({archiveSha256:plan.archiveHash,count:985,originalFilesRetained:true})})`;
    });
    console.log('Replaced 985 PDF pointers atomically; ticket IDs, QR, stock, allocations and original files preserved. Batch '+plan.batchId);
  }
}finally{await sql.end();}
