import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { setDefaultResultOrder } from "node:dns";
import { lookup } from "node:dns/promises";
import postgres from "postgres";
import { hash, compare } from "bcryptjs";
import { PDFDocument, StandardFonts, rgb, degrees } from "pdf-lib";
import QRCode from "qrcode";
import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import {schedule} from "../lib/schedule.ts";
import { venueClasses } from "../lib/event.ts";
import { isUatMode } from "../lib/uat-policy.ts";

const privateRoot = "C:/Users/ACCOUNTING/.codex/private/symphonyoffaith";
setDefaultResultOrder("ipv4first");
const configPath = path.join(privateRoot, "uat.env");
const assetsPath = path.join(privateRoot, "uat-pdfs");
const manifestPath = path.join(privateRoot, "uat-stock-manifest.json");
const accountsPath = path.join(privateRoot, "uat-accounts.json");
const database = "sof_uat_dec9";
const uploadConcurrency = 16;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function connectNeon(url) {
  const target = new URL(url);
  const addresses = await lookup(target.hostname, { all: true, family: 4 });
  for (const { address } of addresses) {
    const sql = postgres(url, { host: address, ssl: { servername: target.hostname, rejectUnauthorized: true },
      max: 1, prepare: false, onnotice: () => {}, connect_timeout: 5 });
    try {
      const [connected] = await sql`SELECT current_database() AS name`;
      if (connected.name !== target.pathname.slice(1)) throw new Error("UAT_CONNECTED_DATABASE_REFUSED");
      return { sql, address, hostname: target.hostname };
    } catch { await sql.end(); }
  }
  throw new Error("UAT_NEON_IPV4_CONNECTION_FAILED");
}

export function assertUatEnvironment(env) {
  if (!isUatMode(env) || env.REAL_TRANSACTIONS_ENABLED !== "false" || env.R2_TEST_ENDPOINT !== undefined ||
      !/^[a-f0-9]{32}$/i.test(env.R2_ACCOUNT_ID ?? "") || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY) {
    throw new Error("UAT_TARGET_REFUSED");
  }
  const url = new URL(env.DATABASE_URL);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname.endsWith(".neon.tech")) {
    throw new Error("UAT_NEON_TARGET_REQUIRED");
  }
}

export async function createUatPdf({ id, barcode, name, price }) {
  const tier = venueClasses.find((item) => item.name === name && item.price === price);
  if (!uuid.test(id) || barcode !== `SOF-UAT:${id}` || !tier) throw new Error("UAT_PDF_IDENTITY_REFUSED");
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Symphony of Faith ${name} UAT - NOT VALID FOR ENTRY`);
  pdf.setSubject("Synthetic acceptance-test ticket. No admission value.");
  pdf.setCreator("Symphony of Faith private UAT seed");
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const page = pdf.addPage([720, 360]);
  page.drawRectangle({ x: 0, y: 0, width: 720, height: 360, color: rgb(0.04, 0.13, 0.11) });
  const text = (value, x, y, size, weight = font) => page.drawText(value, { x, y, size, font: weight, color: rgb(1, 1, 1) });
  text("SYMPHONY OF FAITH", 32, 310, 24, bold);
  text(name, 32, 259, 30, bold);
  text(`Rp ${price.toLocaleString("id-ID")}`, 32, 228, 18);
  text(schedule.date.en+" | "+schedule.time.replace("–","-"), 32, 194, 12);
  text("Tiara Convention Hall, Medan", 32, 173, 12);
  text(`Synthetic UAT ID: ${id}`, 32, 121, 10);
  const qr = await pdf.embedPng(await QRCode.toBuffer(barcode, { type: "png", width: 360, margin: 2, errorCorrectionLevel: "M" }));
  page.drawImage(qr, { x: 520, y: 126, width: 160, height: 160 });
  page.drawText("UAT - NOT VALID FOR ENTRY", { x: 65, y: 38, size: 31, font: bold,
    color: rgb(1, 0.34, 0.25), rotate: degrees(8), opacity: 0.95 });
  text("TEST ONLY / BUKAN TIKET MASUK", 32, 18, 11, bold);
  return Buffer.from(await pdf.save());
}

async function readJson(filename, fallback) {
  try { return JSON.parse(await fs.readFile(filename, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return fallback; throw error; }
}

async function writePrivateJson(filename, value) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  await fs.rename(temporary, filename);
}

async function loadConfig() {
  const env = parseEnv(await fs.readFile(configPath, "utf8"));
  assertUatEnvironment(env);
  return env;
}

async function prepareDatabase() {
  try {
    await fs.access(configPath);
    await loadConfig();
    console.log("Private UAT configuration already prepared.");
    return;
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const source = parseEnv(await fs.readFile(path.join(privateRoot, "r2-preview-database.env"), "utf8"));
  const storage = parseEnv(await fs.readFile(path.join(privateRoot, "r2-preview-storage.env"), "utf8"));
  const sourceUrl = new URL(source.DATABASE_URL);
  if (sourceUrl.pathname !== "/sof_r2_preview_dec8" || !sourceUrl.hostname.endsWith(".neon.tech")) throw new Error("UAT_SOURCE_REFUSED");
  sourceUrl.searchParams.set("sslmode", "verify-full");
  const target = new URL(sourceUrl); target.pathname = `/${database}`;
  const env = { DATABASE_URL: target.toString(), DB_TARGET: "preview", VERCEL_ENV: "preview", UAT_MODE: "true",
    DEMO_MODE: "false", REAL_TRANSACTIONS_ENABLED: "false", STORAGE_PROVIDER: "r2",
    ...Object.fromEntries(["R2_ACCOUNT_ID", "R2_BUCKET_NAME", "R2_PREVIEW_BUCKET_NAME", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"].map((key) => [key, storage[key]])) };
  assertUatEnvironment(env);
  const { sql: root } = await connectNeon(sourceUrl.toString());
  try {
    const found = await root`SELECT 1 FROM pg_database WHERE datname=${database}`;
    if (!found.length) await root.unsafe('CREATE DATABASE "sof_uat_dec9"');
  } finally { await root.end(); }
  const { sql } = await connectNeon(env.DATABASE_URL);
  try {
    const [state] = await sql`SELECT current_database() AS name,
      (SELECT count(*) FROM information_schema.tables WHERE table_schema='public')::int AS tables`;
    if (state.name !== database || state.tables !== 0) throw new Error("UAT_EXISTING_UNOWNED_DATABASE_REFUSED");
  } finally { await sql.end(); }
  await fs.writeFile(configPath, Object.entries(env).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join("\n") + "\n", { mode: 0o600, flag: "wx" });
  console.log("Created isolated sof_uat_dec9; configuration saved privately.");
}

async function migrate(env) {
  const files = await fs.readdir("db/migrations");
  if (!files.some((f) => f.startsWith("036-")) || !files.includes("037-uat-stock-reserve.sql")) throw new Error("UAT_WAIT_FOR_MIGRATION_036");
  const { sql, address, hostname } = await connectNeon(env.DATABASE_URL);
  await sql.end();
  const preload = path.join(privateRoot, "uat-neon-ipv4.mjs");
  await fs.writeFile(preload, `import dns from 'node:dns';\nconst original=dns.lookup;\ndns.lookup=function(host,options,callback){if(host!==${JSON.stringify(hostname)})return original.apply(this,arguments);if(typeof options==='function'){callback=options;options={};}queueMicrotask(()=>options?.all?callback(null,[{address:${JSON.stringify(address)},family:4}]):callback(null,${JSON.stringify(address)},4));};\n`, { mode: 0o600 });
  const child = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, "scripts/migrate.mjs"], {
    env: { ...process.env, ...env }, encoding: "utf8", timeout: 180_000,
  });
  await fs.writeFile(path.join(privateRoot, "uat-migration.log"), `${child.stdout ?? ""}\n${child.stderr ?? ""}`, { mode: 0o600 });
  if (child.status !== 0) throw new Error("UAT_MIGRATION_FAILED_SEE_PRIVATE_LOG");
  console.log("UAT migrations applied using scripts/migrate.mjs.");
}

async function assertDatabase(sql, allowInitialize = false) {
  const [actual] = await sql`SELECT current_database() AS name`;
  if (actual.name !== database) throw new Error("UAT_CONNECTED_DATABASE_REFUSED");
  const [ready] = await sql`SELECT count(*)::int AS n FROM schema_migrations WHERE name='037-uat-stock-reserve.sql'`;
  if (ready.n !== 1) throw new Error("UAT_MIGRATION_037_REQUIRED");
  const [marker] = await sql`SELECT value FROM site_settings WHERE key='uat_environment'`;
  if (!marker && allowInitialize) {
    const [existing] = await sql`SELECT (SELECT count(*) FROM ticket_inventory)+(SELECT count(*) FROM orders)+(SELECT count(*) FROM users) AS n`;
    if (Number(existing.n) !== 0) throw new Error("UAT_UNOWNED_DATA_REFUSED");
    await sql`INSERT INTO site_settings(key,value) VALUES ('uat_environment',
      '{"database":"sof_uat_dec9","bucket":"symphony-of-faith-preview","prefix":"uat/"}'::jsonb)`;
  } else if (marker?.value.database !== database || marker?.value.bucket !== "symphony-of-faith-preview" || marker?.value.prefix !== "uat/") {
    throw new Error("UAT_DATABASE_MARKER_REQUIRED");
  }
  const classes = await sql`SELECT id,name,price,capacity FROM ticket_classes WHERE mode='VENUE' ORDER BY name`;
  if (classes.length !== venueClasses.length || classes.some((row) => !venueClasses.some((tier) => tier.name === row.name && tier.capacity === row.capacity && tier.price === Number(row.price)))) {
    throw new Error("UAT_CATALOG_REFUSED");
  }
  const [foreign] = await sql`SELECT count(*)::int AS n FROM ticket_inventory t LEFT JOIN uat_stock_reserve r ON r.id=t.id
    WHERE r.id IS NULL OR t.is_demo OR r.activated_at IS NULL OR t.class_id<>r.class_id OR t.file_key<>r.file_key OR t.file_hash<>r.file_hash OR t.barcode IS DISTINCT FROM r.barcode`;
  if (foreign.n !== 0) throw new Error("UAT_FOREIGN_TICKET_REFUSED");
  return classes;
}

async function ensureAccounts(sql) {
  let accounts = await readJson(accountsPath, null);
  if (!accounts) {
    accounts = ["ADMIN", "FINANCE", "CHECK_IN", "STREAM_OPERATOR"].map((role) => ({
      role, email: `${role.toLowerCase().replaceAll("_", "-")}@uat.symphonyoffaith.local`,
      name: `UAT ${role.replaceAll("_", " ")}`, password: randomBytes(32).toString("base64url"),
    }));
    await writePrivateJson(accountsPath, accounts);
  }
  if (accounts.length !== 4 || new Set(accounts.map((a) => a.password)).size !== 4 ||
      new Set(accounts.map((a) => a.role)).size !== 4 || accounts.some((a) => a.password.length < 40 ||
        !["ADMIN", "FINANCE", "CHECK_IN", "STREAM_OPERATOR"].includes(a.role) || !a.email.endsWith("@uat.symphonyoffaith.local"))) {
    throw new Error("UAT_ACCOUNT_FILE_REFUSED");
  }
  for (const account of accounts) {
    const [existing] = await sql`SELECT id,password_hash,role,is_demo FROM users WHERE email=${account.email}`;
    if (existing) {
      if (existing.role !== account.role || existing.is_demo || !await compare(account.password, existing.password_hash)) throw new Error("UAT_EXISTING_ACCOUNT_MISMATCH");
    } else {
      const passwordHash = await hash(account.password, 12);
      await sql`INSERT INTO users(email,name,password_hash,role,is_demo) VALUES (${account.email},${account.name},${passwordHash},${account.role},false)`;
    }
  }
}

function r2Client(env) {
  return new S3Client({ region: "auto", endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY }, maxAttempts: 3 });
}

async function downloadObject(client, env, key) {
  if (!/^uat\/[0-9a-f-]{36}\.pdf$/.test(key)) throw new Error("UAT_OBJECT_PREFIX_REFUSED");
  try {
    const object = await client.send(new GetObjectCommand({ Bucket: env.R2_PREVIEW_BUCKET_NAME, Key: key }), { abortSignal: AbortSignal.timeout(30_000) });
    if (Number(object.ContentLength) > 1024 * 1024 || !object.Body) throw new Error("UAT_OBJECT_SIZE_REFUSED");
    return Buffer.from(await object.Body.transformToByteArray());
  } catch (error) {
    if (error.$metadata?.httpStatusCode === 404 || error.name === "NoSuchKey") return null;
    throw error;
  }
}

async function ensureUploaded(client, env, row, localBytes, allowUpload = true) {
  const key = row.file_key.slice(3);
  let remote = await downloadObject(client, env, key);
  let uploaded = false;
  if (!remote) {
    if (!allowUpload) throw new Error("UAT_ACTIVATED_PDF_MISSING_NO_REWRITE");
    try {
      await client.send(new PutObjectCommand({ Bucket: env.R2_PREVIEW_BUCKET_NAME, Key: key, Body: localBytes,
        ContentType: "application/pdf", CacheControl: "private, no-store", IfNoneMatch: "*",
        Metadata: { sha256: row.file_hash, purpose: "synthetic-uat" } }), { abortSignal: AbortSignal.timeout(30_000) });
      uploaded = true;
    } catch (error) { if (error.$metadata?.httpStatusCode !== 412) throw error; }
    remote = await downloadObject(client, env, key);
  }
  if (!remote || sha256(remote) !== row.file_hash) throw new Error("UAT_REMOTE_HASH_MISMATCH_NO_OVERWRITE");
  return uploaded;
}

async function seed(sql, env, client) {
  const classes = await assertDatabase(sql, true);
  await ensureAccounts(sql);
  await fs.mkdir(assetsPath, { recursive: true, mode: 0o700 });
  const manifest = await readJson(manifestPath, { database, tickets: [] });
  if (manifest.database !== database || !Array.isArray(manifest.tickets)) throw new Error("UAT_MANIFEST_REFUSED");
  const [live] = await sql`SELECT count(*)::int AS n FROM ticket_inventory`;
  const initial = live.n === 0;
  const ledger = new Map((await sql`SELECT id,file_key,file_hash,barcode,activated_at FROM uat_stock_reserve`).map((row) => [row.id, row]));
  for (const tier of classes) {
    const [staged] = await sql`SELECT count(*)::int AS n FROM uat_stock_reserve WHERE class_id=${tier.id} AND activated_at IS NULL`;
    const registered = new Set((await sql`SELECT id FROM uat_stock_reserve WHERE class_id=${tier.id}`).map((r) => r.id));
    const planned = manifest.tickets.filter((r) => r.class_id === tier.id && !registered.has(r.id));
    const needed = tier.capacity * (initial ? 2 : 1) - staged.n - planned.length;
    for (let i = 0; i < needed; i++) {
      const id = randomUUID();
      manifest.tickets.push({ id, class_id: tier.id, name: tier.name, price: Number(tier.price),
        barcode: `SOF-UAT:${id}`, file_key: `r2:uat/${id}.pdf`, original_name: `Symphony-of-Faith-${tier.name}-UAT-${id}.pdf` });
    }
  }
  await writePrivateJson(manifestPath, manifest);
  const prepared = [];
  // Record identity before rendering, then hash before uploading: interruption can always resume.
  for (let index = 0; index < manifest.tickets.length; index++) {
    const row = manifest.tickets[index];
    if (!uuid.test(row.id) || row.file_key !== `r2:uat/${row.id}.pdf` || row.barcode !== `SOF-UAT:${row.id}` ||
        !classes.some((c) => c.id === row.class_id && c.name === row.name && Number(c.price) === row.price)) throw new Error("UAT_MANIFEST_TICKET_REFUSED");
    const filename = path.join(assetsPath, `${row.id}.pdf`);
    let bytes;
    try { bytes = await fs.readFile(filename); }
    catch (error) {
      if (error.code !== "ENOENT" || row.file_hash) throw error;
      bytes = await createUatPdf(row);
      const temporary = `${filename}.${randomUUID()}.tmp`;
      await fs.writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
      await fs.rename(temporary, filename);
    }
    if (row.file_hash && row.file_hash !== sha256(bytes)) throw new Error("UAT_LOCAL_HASH_MISMATCH");
    if (!row.file_hash) {
      const pdf = await PDFDocument.load(bytes);
      if (pdf.getPageCount() !== 1 || !pdf.getTitle()?.includes("UAT - NOT VALID FOR ENTRY")) throw new Error("UAT_LOCAL_PDF_INVALID");
      row.file_hash = sha256(bytes);
    }
    prepared.push({ row, bytes });
    if ((index + 1) % 100 === 0) console.log(`Prepared private UAT PDFs: ${index + 1}/${manifest.tickets.length}`);
  }
  await writePrivateJson(manifestPath, manifest);
  let uploaded = 0;
  for (let index = 0; index < prepared.length; index += uploadConcurrency) {
    const newlyVerified = [];
    const results = await Promise.allSettled(prepared.slice(index, index + uploadConcurrency).map(async ({ row, bytes }) => {
    const existing = ledger.get(row.id);
    if (existing && (existing.file_key !== row.file_key || existing.file_hash !== row.file_hash || existing.barcode !== row.barcode)) throw new Error("UAT_LEDGER_HASH_MISMATCH");
    if (await ensureUploaded(client, env, row, bytes, !existing?.activated_at)) uploaded++;
    if (!existing) newlyVerified.push({ id: row.id, class_id: row.class_id, file_key: row.file_key,
      file_hash: row.file_hash, barcode: row.barcode, original_name: row.original_name, verified_at: new Date() });
    }));
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
    if (newlyVerified.length) await sql`INSERT INTO uat_stock_reserve ${sql(newlyVerified,
      "id", "class_id", "file_key", "file_hash", "barcode", "original_name", "verified_at")}`;
    if (index % (uploadConcurrency * 7) === 0 || index + uploadConcurrency >= prepared.length) console.log(`Verified synthetic UAT PDFs: ${Math.min(index + uploadConcurrency, prepared.length)}/${prepared.length}`);
  }
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('sof-uat-stock'))`;
    await assertDatabase(tx);
    const [current] = await tx`SELECT count(*)::int AS n FROM ticket_inventory`;
    if (current.n === 0) {
      for (const tier of classes) {
        await tx`WITH selected AS (
          SELECT id FROM uat_stock_reserve WHERE class_id=${tier.id} AND activated_at IS NULL ORDER BY id LIMIT ${tier.capacity} FOR UPDATE
        ), activated AS (
          UPDATE uat_stock_reserve r SET activated_at=now() FROM selected s WHERE r.id=s.id RETURNING r.*
        ), inserted AS (
          INSERT INTO ticket_inventory(id,class_id,file_key,file_hash,barcode,status,verified_at,original_name,is_demo)
          SELECT id,class_id,file_key,file_hash,barcode,'AVAILABLE',verified_at,original_name,false FROM activated RETURNING id
        ) INSERT INTO ticket_status_history(ticket_id,from_status,to_status) SELECT id,NULL,'AVAILABLE' FROM inserted`;
      }
      await tx`UPDATE ticket_classes SET sale_enabled=(mode='VENUE')`;
      await tx`INSERT INTO audit_logs(action,resource_id,details) VALUES ('UAT_SEED','sof_uat_dec9','{"available":985}'::jsonb)`;
    }
    const [active] = await tx`SELECT count(*)::int AS n FROM ticket_inventory WHERE status<>'VOIDED'`;
    if (active.n !== 985) throw new Error("UAT_ACTIVE_STOCK_CHECK_FAILED");
  });
  return uploaded;
}

async function verify(sql, env, client, alreadyVerified = false, uploaded = 0) {
  await assertDatabase(sql);
  const rows = await sql`SELECT file_key,file_hash FROM uat_stock_reserve ORDER BY id`;
  if (!alreadyVerified) for (let index = 0; index < rows.length; index += uploadConcurrency) {
    await Promise.all(rows.slice(index, index + uploadConcurrency).map(async (row) => {
      const bytes = await downloadObject(client, env, row.file_key.slice(3));
      if (!bytes || sha256(bytes) !== row.file_hash) throw new Error("UAT_VERIFY_HASH_FAILED");
    }));
  }
  const [summary] = await sql`SELECT
    (SELECT count(*)::int FROM ticket_inventory WHERE status<>'VOIDED') AS active,
    (SELECT count(*)::int FROM ticket_inventory WHERE status='AVAILABLE') AS available,
    (SELECT count(*)::int FROM ticket_inventory WHERE status='VOIDED') AS voided,
    (SELECT count(*)::int FROM uat_stock_reserve WHERE activated_at IS NULL) AS reserve,
    (SELECT count(*)::int FROM users WHERE role<>'CUSTOMER' AND NOT is_demo) AS staff`;
  if (summary.active !== 985 || summary.staff !== 4) throw new Error("UAT_VERIFY_COUNTS_FAILED");
  console.log(JSON.stringify({ database, ...summary, verifiedPrivatePdfs: rows.length, uploaded }));
  await writePrivateJson(path.join(privateRoot, "uat-seed-verification.json"), {
    database, ...summary, verifiedPrivatePdfs: rows.length, uploaded, checkedAt: new Date().toISOString(),
  });
}

async function main() {
  const command = process.argv[2] ?? "--seed";
  if (!["--prepare-db", "--migrate", "--seed", "--verify"].includes(command)) throw new Error("UAT_UNSUPPORTED_COMMAND");
  if (command === "--prepare-db") return prepareDatabase();
  const env = await loadConfig();
  if (command === "--migrate") return migrate(env);
  const { sql } = await connectNeon(env.DATABASE_URL);
  const client = r2Client(env);
  const lock = path.join(privateRoot, "uat-seed.lock");
  let handle;
  let uploaded = 0;
  try {
    if (command === "--seed") {
      try { handle = await fs.open(lock, "wx", 0o600); }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        const previous = await readJson(lock, null);
        if (previous?.database !== database || !Number.isSafeInteger(previous.pid) || previous.pid < 1) throw new Error("UAT_LOCK_REQUIRES_PRIVATE_REVIEW");
        try { process.kill(previous.pid, 0); throw new Error("UAT_SEED_ALREADY_RUNNING"); }
        catch (probe) { if (probe.code !== "ESRCH") throw probe; }
        await fs.unlink(lock);
        handle = await fs.open(lock, "wx", 0o600);
      }
      await handle.writeFile(JSON.stringify({ database, pid: process.pid, startedAt: new Date().toISOString() }));
      uploaded = await seed(sql, env, client);
    }
    await verify(sql, env, client, command === "--seed", uploaded);
  } finally {
    await sql.end(); client.destroy();
    if (handle) { await handle.close(); await fs.unlink(lock); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(async (error) => {
    // The private log retains diagnostics; stdout/stderr never receive DB URLs, QR values or credentials.
    await fs.writeFile(path.join(privateRoot, "uat-seed-error.log"), String(error.stack ?? error), { mode: 0o600 });
    console.error("UAT operation stopped; inspect the private uat-seed-error.log."); process.exitCode = 1;
  });
}
