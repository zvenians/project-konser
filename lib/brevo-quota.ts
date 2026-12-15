import "server-only";
import type { TransactionSql } from "postgres";
import { db } from "@/lib/db";
import { brevoQuotaConfiguration } from "./brevo-quota-policy.ts";

export const { dailyLimit: BREVO_DAILY_LIMIT, otpReserve: BREVO_OTP_RESERVE } = brevoQuotaConfiguration();

export async function brevoSendQuota() {
  const [row] = await db()<[{ used: number }]>`
    SELECT count(*)::integer AS used FROM brevo_send_attempts
    WHERE started_at > now() - interval '24 hours'`;
  return row.used;
}

export async function brevoQuotaSummary() {
  const [row] = await db()<[{ used: number; regular_retry_at: Date | null; otp_retry_at: Date | null }]>`
    WITH active AS (
      SELECT started_at,row_number() OVER (ORDER BY started_at DESC) AS position
      FROM brevo_send_attempts WHERE started_at>now()-interval '24 hours'
    ) SELECT count(*)::integer AS used,
      max(started_at+interval '24 hours') FILTER (WHERE position=${BREVO_DAILY_LIMIT-BREVO_OTP_RESERVE}) AS regular_retry_at,
      max(started_at+interval '24 hours') FILTER (WHERE position=${BREVO_DAILY_LIMIT}) AS otp_retry_at FROM active`;
  return row;
}

export async function reserveBrevoAttempt(tx: TransactionSql, dispatchKey: string, isOtp: boolean,stream=false) {
  await tx`SELECT pg_advisory_xact_lock(hashtext('sof-brevo-send-quota'))`;
  const limit = BREVO_DAILY_LIMIT - (isOtp ? 0 : stream ? Math.ceil(BREVO_OTP_RESERVE/2) : BREVO_OTP_RESERVE);
  const [quota] = await tx<[{ retry_at: Date | null }]>`
    SELECT max(started_at) + interval '24 hours' AS retry_at FROM (
      SELECT started_at FROM brevo_send_attempts
      WHERE started_at > statement_timestamp() - interval '24 hours'
      ORDER BY started_at DESC OFFSET ${limit - 1} LIMIT 1
    ) active`;
  if (quota.retry_at) return quota.retry_at;
  await tx`DELETE FROM brevo_send_attempts WHERE dispatch_key IN (
    SELECT dispatch_key FROM brevo_send_attempts WHERE started_at<=statement_timestamp()-interval '48 hours' LIMIT 500)`;
  await tx`INSERT INTO brevo_send_attempts(dispatch_key) VALUES (${dispatchKey})`;
  return null;
}
