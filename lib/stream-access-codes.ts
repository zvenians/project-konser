import "server-only";
import { hash } from "bcryptjs";
import type { TransactionSql } from "postgres";
import { normalizeStreamConfig } from "@/lib/streaming";
import { settingValue } from "@/lib/settings";
import {
  encryptStreamAccessCode,
  decryptStreamAccessCode,
  newStreamAccessCode,
} from "@/lib/stream-access-code-crypto";

export function streamCodeSecret() {
  const secret = process.env.STREAM_ACCESS_CODE_SECRET || "";
  if (secret.length < 32)
    throw new Error("Stream access code secret is not configured");
  return secret;
}

export async function issueStreamAccessCode(
  tx: TransactionSql,
  orderId: string,
) {
  const [buyer] =
    await tx`SELECT event_id,digest,is_demo FROM stream_slots WHERE order_id=${orderId}`;
  if (!buyer?.digest) throw new Error("No active viewing rights");
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${"access:" + buyer.event_id + ":" + buyer.digest},0))`;
  const [existing] =
    await tx`SELECT a.* FROM stream_access_codes a JOIN stream_slots b ON b.order_id=a.order_id
    WHERE b.event_id=${buyer.event_id} AND b.digest=${buyer.digest} AND b.is_demo=${buyer.is_demo}
    ORDER BY a.created_at,a.order_id LIMIT 1`;
  if (existing?.order_id === orderId) return;
  const [setting] =
    await tx`SELECT value FROM site_settings WHERE key='stream' FOR SHARE`;
  const end = new Date(
    normalizeStreamConfig(settingValue(setting?.value)).scheduledEnd,
  );
  const code = existing
    ? decryptStreamAccessCode(
        existing.code_encrypted,
        streamCodeSecret(),
        existing.order_id,
      )
    : newStreamAccessCode();
  await tx`INSERT INTO stream_access_codes(order_id,code_hash,code_encrypted,expires_at)
    VALUES (${orderId},${existing?.code_hash ?? (await hash(code, 12))},${encryptStreamAccessCode(code, streamCodeSecret(), orderId)},${end})
    ON CONFLICT(order_id) DO NOTHING`;
}
