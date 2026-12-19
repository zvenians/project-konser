import fs from "node:fs/promises";
import path from "node:path";
import postgres from "postgres";

const target=process.env.DB_TARGET ?? "development";
const url=target === "demo" ? (process.env.DEMO_DATABASE_URL || process.env.DEMO_DATABASE_DATABASE_URL) : process.env.DATABASE_URL;
if (!url) throw new Error(target === "demo" ? "DEMO_DATABASE_URL diperlukan" : "DATABASE_URL diperlukan");
if (target === "production" && process.env.CONFIRM_PRODUCTION_MIGRATION !== "APPLY")
  throw new Error("Set CONFIRM_PRODUCTION_MIGRATION=APPLY setelah backup diverifikasi");
const sql=postgres(url,{max:1});
try {
  await sql`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
  const directory=path.join(process.cwd(),"db","migrations");
  const files = (await fs.readdir(directory)).filter(name => name.endsWith(".sql")).sort();
  const versions = files.map(name => /^\d+(?=-)/.exec(name)?.[0]);
  if (versions.includes(undefined) || new Set(versions).size !== files.length)
    throw new Error("Nomor file migrasi harus unik.");
  for (const name of files) {
    const applied = await sql.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('sof-schema-migrations'))`;
      const [done] = await tx`SELECT 1 FROM schema_migrations WHERE name=${name}`;
      if (done) return false;
      // Historical files wrap their SQL in BEGIN/COMMIT. Use the runner's
      // transaction so schema changes and the ledger always commit together.
      const body = (await fs.readFile(path.join(directory, name), "utf8")).trim()
        .replace(/^BEGIN;\s*/i, "").replace(/\s*COMMIT;$/i, "");
      if (name === "052-reschedule.sql") {
        const event = process.env.SOF_EVENT_ID;
        if (!event && (target === "production" || !["localhost","127.0.0.1","[::1]"].includes(new URL(url).hostname)))
          throw Error("Konfirmasi SOF_EVENT_ID setelah memeriksa jadwal.");
        if (event) await tx`SELECT set_config('sof.event_id',${event},true)`;
      }
      await tx.unsafe(body);
      await tx`INSERT INTO schema_migrations(name) VALUES (${name})`;
      return true;
    });
    if (applied) console.log(`Applied ${name}`);
  }
} finally { await sql.end(); }
