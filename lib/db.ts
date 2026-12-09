import postgres from "postgres";
import { resolveDatabaseUrl } from "@/lib/database-target";
import { databasePoolOptions } from "@/lib/database-policy";
import { registerDatabaseLifecycle } from "@/lib/database-lifecycle";

const pool = globalThis as typeof globalThis & {
  streamDatabasePool?: { url: string; connection: ReturnType<typeof postgres> };
};

export function db() {
  const url = resolveDatabaseUrl(process.env);
  if (pool.streamDatabasePool && pool.streamDatabasePool.url !== url)
    throw new Error("Database target berubah selama proses berjalan");
  if (!pool.streamDatabasePool) {
    const options = databasePoolOptions(url, process.env);
    pool.streamDatabasePool = {
      url,
      connection: postgres(url, options),
    };
    registerDatabaseLifecycle(url, options.idle_timeout);
  }
  return pool.streamDatabasePool.connection;
}
