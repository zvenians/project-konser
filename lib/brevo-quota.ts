import "server-only";
import type { TransactionSql } from "postgres";
import { db } from "@/lib/db";

export const BREVO_DAILY_LIMIT = 300;
export const BREVO_OTP_RESERVE = 30;

export async function brevoSendQuota() {
  const [row] = await db()<[{ used: number }]>`
    SELECT count(*)::integer AS used FROM brevo_send_attempts
    WHERE started_at > now() - interval '24 hours'`;
  return row.used;
}

export async function reserveBrevoAttempt(tx: TransactionSql, dispatchKey: string, isOtp: boolean) {
  await tx`SELECT pg_advisory_xact_lock(hashtext('sof-brevo-send-quota'))`;
  const limit = BREVO_DAILY_LIMIT - (isOtp ? 0 : BREVO_OTP_RESERVE);
  const [quota] = await tx<[{ retry_at: Date | null }]>`
    SELECT max(started_at) + interval '24 hours' AS retry_at FROM (
      SELECT started_at FROM brevo_send_attempts
      WHERE started_at > statement_timestamp() - interval '24 hours'
      ORDER BY started_at DESC OFFSET ${limit - 1} LIMIT 1
    ) active`;
  if (quota.retry_at) return quota.retry_at;
  await tx`DELETE FROM brevo_send_attempts WHERE started_at <= statement_timestamp() - interval '48 hours'`;
  await tx`INSERT INTO brevo_send_attempts(dispatch_key) VALUES (${dispatchKey})`;
  return null;
}
