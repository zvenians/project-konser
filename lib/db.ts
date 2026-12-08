import postgres from "postgres";
import { resolveDatabaseUrl } from "@/lib/database-target";

const pool = globalThis as typeof globalThis & {
  streamDatabasePool?: { url: string; connection: ReturnType<typeof postgres> };
};

export function db() {
  const url = resolveDatabaseUrl(process.env);
  if (pool.streamDatabasePool && pool.streamDatabasePool.url !== url)
    throw new Error("Database target berubah selama proses berjalan");
  if (!pool.streamDatabasePool) {
    const max = Number(
      process.env.DB_POOL_MAX ?? (process.env.VERCEL ? 2 : 10),
    );
    if (!Number.isInteger(max) || max < 1 || max > 10)
      throw new Error("DB_POOL_MAX must be an integer from 1 to 10");
    pool.streamDatabasePool = {
      url,
      connection: postgres(url, {
        max,
        prepare: false,
        idle_timeout: 20,
        connect_timeout: 10,
        max_lifetime: 300,
      }),
    };
  }
  return pool.streamDatabasePool.connection;
}
