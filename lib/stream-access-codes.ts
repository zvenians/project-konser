import "server-only";
import { compare, hash } from "bcryptjs";
import type { TransactionSql } from "postgres";
import { normalizeStreamConfig } from "@/lib/streaming";
import { settingValue } from "@/lib/settings";
import {
  encryptStreamAccessCode,
  decryptStreamAccessCode,
  newStreamAccessCode,
  matchesStreamCipher,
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
  const [existing] = await tx`SELECT a.* FROM stream_access_codes a
    JOIN stream_identities x ON x.code_order=a.order_id
    WHERE x.event_id=${buyer.event_id} AND x.digest=${buyer.digest} AND x.is_demo=${buyer.is_demo}
    FOR UPDATE OF a`;
  const [setting] =
    await tx`SELECT value FROM site_settings WHERE key='stream' FOR SHARE`;
  const end = new Date(
    normalizeStreamConfig(settingValue(setting?.value)).scheduledEnd,
  );
  const secret = streamCodeSecret();
  let code = "",
    current = false;
  if (existing) {
    for (const key of [
      secret,
      process.env.STREAM_ACCESS_CODE_PREVIOUS_SECRET,
      process.env.CRON_SECRET,
    ]) {
      if (!key || key.length < 32) continue;
      try {
        const value = decryptStreamAccessCode(
          existing.code_encrypted,
          key,
          existing.order_id,
        );
        if (
          /^\d{6}$/.test(value) &&
          (await compare(value, existing.code_hash))
        ) {
          code = value;
          current = key === secret;
          break;
        }
      } catch {
        /* Legacy ciphertext is bound to its source order. */
      }
    }
  }
  // Preserve valid legacy hashes for login, even if the old key was lost.
  const codeHash = code
    ? existing!.code_hash
    : await hash((code = newStreamAccessCode()), 12);
  const source = existing?.order_id ?? orderId;
  for (const id of new Set([source, orderId])) {
    if (id === source && current && +new Date(existing!.expires_at) === +end)
      continue;
    await tx`INSERT INTO stream_code_aliases(order_id,code_hash,expires_at)
      SELECT order_id,code_hash,expires_at FROM stream_access_codes WHERE order_id=${id} AND code_hash<>${codeHash} AND expires_at>now() ON CONFLICT DO NOTHING`;
    await tx`INSERT INTO stream_access_codes(order_id,code_hash,code_encrypted,expires_at)
      VALUES (${id},${codeHash},${encryptStreamAccessCode(code, secret, id)},${end})
      ON CONFLICT(order_id) DO UPDATE SET code_hash=excluded.code_hash,code_encrypted=excluded.code_encrypted,expires_at=excluded.expires_at`;
  }
  if (!existing)
    await tx`INSERT INTO stream_identities(event_id,is_demo,digest,code_order)
    VALUES(${buyer.event_id},${buyer.is_demo},${buyer.digest},${source})`;
}

export async function verifyStreamEntry(
  code: string,
  entry: { order_id: string; code_encrypted: string | null; code_hash: string },
) {
  return (
    matchesStreamCipher(
      code,
      entry.code_encrypted,
      entry.order_id,
      process.env.STREAM_ACCESS_CODE_SECRET,
    ) ?? compare(code, entry.code_hash)
  );
}
