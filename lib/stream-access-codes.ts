import "server-only";
import { hash } from "bcryptjs";
import type { TransactionSql } from "postgres";
import { event } from "@/lib/event";
import {
  encryptStreamAccessCode,
  newStreamAccessCode,
} from "@/lib/stream-access-code-crypto";

export function streamCodeSecret() {
  const secret =
    process.env.STREAM_ACCESS_CODE_SECRET || process.env.CRON_SECRET || "";
  if (secret.length < 32)
    throw new Error("Stream access code secret is not configured");
  return secret;
}

export async function issueStreamAccessCode(
  tx: TransactionSql,
  orderId: string,
) {
  const [existing] =
    await tx`SELECT order_id FROM stream_access_codes WHERE order_id=${orderId}`;
  if (existing) return;
  const code = newStreamAccessCode();
  await tx`INSERT INTO stream_access_codes(order_id,code_hash,code_encrypted,expires_at)
    VALUES (${orderId},${await hash(code, 12)},${encryptStreamAccessCode(code, streamCodeSecret(), orderId)},${new Date(event.endsAt)})
    ON CONFLICT(order_id) DO NOTHING`;
}
