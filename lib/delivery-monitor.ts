import "server-only";
import { db } from "@/lib/db";
export async function recordCronRun(
  job: "expire" | "delivery",
  result: { status: number; durationMs: number; disabled: boolean },
) {
  await db()`INSERT INTO recovery_health(job,status,duration_ms,disabled)
 VALUES(${job},${result.status},${result.durationMs},${result.disabled})
 ON CONFLICT(job) DO UPDATE SET status=excluded.status,duration_ms=excluded.duration_ms,disabled=excluded.disabled,ran_at=clock_timestamp()`;
}
