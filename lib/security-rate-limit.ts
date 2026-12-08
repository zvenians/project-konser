import "server-only";
import { createHash } from "node:crypto";
import { db } from "@/lib/db";

/** Keys identify one bucket; call separately for IP, destination and global limits. */
export async function consumeRateLimit({
  scope,
  keys,
  limit,
  windowSeconds,
}: {
  scope: string;
  keys: string[];
  limit: number;
  windowSeconds: number;
}): Promise<boolean> {
  if (!scope || scope.length > 100 || keys.length > 16 ||
      keys.some((key) => typeof key !== "string" || key.length > 1024) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 1_000_000 ||
      !Number.isSafeInteger(windowSeconds) || windowSeconds < 1 || windowSeconds > 86400) {
    throw new Error("Invalid rate limit configuration");
  }
  const keyHash = createHash("sha256")
    .update(JSON.stringify([scope, keys, windowSeconds]))
    .digest("hex");
  // The conditional upsert locks one shared bucket and never extends its window.
  const [bucket] = await db()`WITH expired AS (
    DELETE FROM security_rate_limits WHERE key_hash IN (
      SELECT key_hash FROM security_rate_limits
      WHERE expires_at<now()-interval '1 day' AND key_hash<>${keyHash}
      ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
    )
  ) INSERT INTO security_rate_limits(key_hash,attempts,expires_at)
    VALUES (${keyHash},1,now()+${windowSeconds}::int*interval '1 second')
    ON CONFLICT(key_hash) DO UPDATE SET
      attempts=CASE WHEN security_rate_limits.expires_at<=now() THEN 1 ELSE security_rate_limits.attempts+1 END,
      expires_at=CASE WHEN security_rate_limits.expires_at<=now() THEN excluded.expires_at ELSE security_rate_limits.expires_at END
    WHERE security_rate_limits.expires_at<=now() OR security_rate_limits.attempts<${limit}
    RETURNING attempts`;
  return Boolean(bucket);
}
