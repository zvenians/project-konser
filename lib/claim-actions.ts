"use server";

import { compare, hash } from "bcryptjs";
import { randomInt } from "node:crypto";
import { headers, cookies } from "next/headers";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import {
  claimCookieName,
  newGuestToken,
  normalizePhone,
  tokenDigest,
} from "@/lib/guest";
import { processDeliveryJobs } from "@/lib/delivery-worker";
import { realTransactionsEnabled } from "@/lib/providers";
import { isUatMode, uatRecipientAllowed } from "@/lib/uat-policy";
import { consumeRateLimit } from "@/lib/security-rate-limit";
import { issueStreamAccessCode } from "@/lib/stream-access-codes";

const claimRequest = z.object({
  channel: z.enum(["WHATSAPP", "EMAIL"]),
  scope: z.enum(["TICKET", "LIVESTREAM"]),
  destination: z.string().trim().min(5).max(254),
});
const verifyRequest = claimRequest.extend({
  code: z.string().regex(/^\d{6}$/),
});
type ClaimRequest = z.infer<typeof claimRequest>;

async function consumeClaimLimits(
  action: "request" | "verify",
  destination: string,
  stream = false,
) {
  const ip =
    (await headers())
      .get("x-forwarded-for")
      ?.split(",")[0]
      ?.trim()
      .slice(0, 128) || "unknown";
  const windowSeconds = 900;
  if (
    !(await consumeRateLimit({
      scope: `claim-${action}-global`,
      keys: [],
      limit: 1000,
      windowSeconds,
    }))
  )
    return false;
  if (
    !(await consumeRateLimit({
      scope: `claim-${action}-ip`,
      keys: [ip],
      limit: action === "request" ? 30 : 60,
      windowSeconds,
    }))
  )
    return false;
  return consumeRateLimit({
    scope: `claim-${action}-destination`,
    keys: [destination],
    limit: action === "request" ? 10 : stream ? 100 : 20,
    windowSeconds,
  });
}

function normalizedDestination(values: ClaimRequest) {
  if (values.scope === "LIVESTREAM" && values.channel !== "EMAIL")
    throw new Error(
      "Akses livestream memerlukan email pembelian dan kode akses.",
    );
  return values.channel === "WHATSAPP"
    ? normalizePhone(values.destination)
    : z.email().parse(values.destination).toLowerCase();
}

function dispatchAfterResponse(demo: boolean, jobIds: string[]) {
  if (!demo && jobIds.length && realTransactionsEnabled()) {
    after(async () => {
      try {
        for (const jobId of jobIds.slice(0, 5)) {
          await processDeliveryJobs(1, { jobId });
        }
      } catch {
        console.warn("Claim delivery remains queued");
      }
    });
  }
}

export async function requestClaim(form: FormData) {
  const values = claimRequest.parse(Object.fromEntries(form));
  const destination = normalizedDestination(values);
  if (isUatMode() && !uatRecipientAllowed(values.channel, destination))
    throw new Error("UAT_CONTACT_NOT_ALLOWED");
  const destinationHash = tokenDigest(destination);
  const demo = demoModeEnabled();
  const path = values.scope === "LIVESTREAM" ? "/livestream" : "/claim-ticket";
  const needsOtp =
    values.scope === "LIVESTREAM" || values.channel === "WHATSAPP";
  const nextPage = needsOtp
    ? `${path}?otp=1&channel=${values.channel}&scope=${values.scope}`
    : `${path}?sent=1`;
  if (!(await consumeClaimLimits("request", destination))) redirect(nextPage);

  const jobs = await db().begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${destinationHash}))`;
    if (!needsOtp) {
      const orders =
        await tx`SELECT id FROM orders o WHERE lower(o.buyer_email)=${destination}
        AND o.status='CONFIRMED' AND o.is_demo=${demo} AND EXISTS (
          SELECT 1 FROM order_items i JOIN ticket_classes c ON c.id=i.class_id
          WHERE i.order_id=o.id AND (c.pdf_class_id IS NOT NULL OR c.mode='LIVESTREAM'))
        ORDER BY o.id`;
      const ids: string[] = [];
      for (const order of orders) {
        const [job] =
          await tx`INSERT INTO delivery_jobs(order_id,channel,kind,recipient,status)
          VALUES (${order.id},'EMAIL','TICKET_RESEND',${destination},${demo ? "SIMULATED" : "PENDING"})
          ON CONFLICT(order_id,channel,kind,recipient) DO UPDATE SET
            status=excluded.status,attempts=0,last_error=NULL,next_attempt_at=now(),updated_at=now(),
            dispatch_key=gen_random_uuid(),attempt_lease=NULL,submission_started_at=NULL,provider_name=NULL,provider_reference=NULL
          WHERE delivery_jobs.status NOT IN ('PENDING','PROCESSING','UNKNOWN')
            AND delivery_jobs.updated_at <= now()-interval '1 minute'
          RETURNING id`;
        if (job) ids.push(job.id);
      }
      return ids;
    }

    const [order] =
      await tx`SELECT o.id FROM orders o WHERE o.status='CONFIRMED' AND o.is_demo=${demo}
      AND ((${values.channel}='WHATSAPP' AND o.buyer_phone=${destination})
        OR (${values.channel}='EMAIL' AND lower(o.buyer_email)=${destination}))
      AND EXISTS (
        SELECT 1 FROM order_items i JOIN ticket_classes c ON c.id=i.class_id WHERE i.order_id=o.id
          AND ((${values.scope}='TICKET' AND NOT i.email_only AND EXISTS(SELECT 1 FROM ticket_allocations a WHERE a.item_id=i.id))
            OR (${values.scope}='LIVESTREAM' AND c.mode='LIVESTREAM' AND EXISTS (
              SELECT 1 FROM stream_entitlements e WHERE e.order_id=o.id AND e.event_id=c.event_id
                AND e.active=true AND e.revoked_at IS NULL))))
      ORDER BY o.created_at DESC,o.id DESC LIMIT 1`;
    if (!order) return [];
    if (values.scope === "LIVESTREAM") {
      await issueStreamAccessCode(tx, order.id);
      const [job] =
        await tx`INSERT INTO delivery_jobs(order_id,channel,kind,recipient)
        VALUES (${order.id},'EMAIL','STREAM_ACCESS_RESEND',${destination})
        ON CONFLICT(order_id,channel,kind,recipient) DO UPDATE SET
          status='PENDING',attempts=0,last_error=NULL,next_attempt_at=now(),updated_at=now(),
          dispatch_key=gen_random_uuid(),attempt_lease=NULL,submission_started_at=NULL,provider_name=NULL,provider_reference=NULL
        WHERE delivery_jobs.status NOT IN ('PENDING','PROCESSING','UNKNOWN')
          AND delivery_jobs.updated_at<=now()-interval '1 minute'
        RETURNING id`;
      return job ? [job.id] : [];
    }
    const kind = `${values.scope}_OTP`;
    const existing =
      await tx`SELECT d.status FROM delivery_jobs d JOIN orders o ON o.id=d.order_id
      WHERE d.kind=${kind} AND d.recipient=${destination} AND d.channel=${values.channel}
        AND o.is_demo=${demo} AND d.status IN ('PENDING','PROCESSING')
      FOR UPDATE OF d`;
    if (existing.some((job) => job.status === "PROCESSING")) return [];

    const [recent] =
      await tx`SELECT created_at FROM claim_otps WHERE destination_hash=${destinationHash}
      AND channel=${values.channel} AND scope=${values.scope} ORDER BY created_at DESC LIMIT 1`;
    if (recent && Date.now() - new Date(recent.created_at).getTime() < 60_000)
      return [];
    await tx`UPDATE claim_otps SET used_at=now() WHERE destination_hash=${destinationHash}
      AND channel=${values.channel} AND scope=${values.scope} AND used_at IS NULL`;
    const code = String(randomInt(100000, 1000000));
    const codeHash = await hash(code, 12);
    const [otp] =
      await tx`INSERT INTO claim_otps(destination_hash,channel,scope,code_hash,expires_at)
      VALUES (${destinationHash},${values.channel},${values.scope},${codeHash},now()+interval '5 minutes')
      RETURNING expires_at`;
    await tx`UPDATE delivery_jobs d SET status='FAILED',attempts=5,payload='{}'::jsonb,last_error='OTP superseded',updated_at=now()
      FROM orders o WHERE o.id=d.order_id AND o.is_demo=${demo} AND d.order_id<>${order.id}
        AND d.kind=${kind} AND d.recipient=${destination} AND d.channel=${values.channel} AND d.status='PENDING'`;
    const [job] =
      await tx`INSERT INTO delivery_jobs(order_id,channel,kind,recipient,status,payload)
      VALUES (${order.id},${values.channel},${kind},${destination},${demo ? "SIMULATED" : "PENDING"},
        ${tx.json({ code, expiresInMinutes: 5, expiresAt: new Date(otp.expires_at).toISOString() })})
      ON CONFLICT(order_id,channel,kind,recipient) DO UPDATE SET
        status=excluded.status,payload=excluded.payload,attempts=0,last_error=NULL,next_attempt_at=now(),updated_at=now(),
        dispatch_key=gen_random_uuid(),attempt_lease=NULL,submission_started_at=NULL,provider_name=NULL,provider_reference=NULL
      RETURNING id`;
    return job ? [job.id] : [];
  });
  dispatchAfterResponse(demo, jobs);
  redirect(nextPage);
}

export async function verifyClaim(form: FormData) {
  const parsed = verifyRequest.safeParse(Object.fromEntries(form));
  if (!parsed.success) {
    const path =
      form.get("scope") === "LIVESTREAM" ? "/livestream" : "/claim-ticket";
    redirect(`${path}?otp=1&invalid=1`);
  }
  const values = parsed.data;
  const destination = normalizedDestination(values);
  const destinationHash = tokenDigest(destination);
  if (
    !(await consumeClaimLimits(
      "verify",
      destination,
      values.scope === "LIVESTREAM",
    ))
  ) {
    const path =
      values.scope === "LIVESTREAM" ? "/livestream" : "/claim-ticket";
    redirect(
      `${path}?otp=1&channel=${values.channel}&scope=${values.scope}&invalid=1`,
    );
  }
  const token = newGuestToken();
  const maxAge = values.scope === "LIVESTREAM" ? 6 * 60 * 60 : 30 * 60;
  const verified = await db().begin(async (tx) => {
    if (values.scope === "LIVESTREAM") {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${"stream-code:" + destinationHash}))`;
      const bucket = tokenDigest("stream-failed:" + destinationHash);
      const [locked] =
        await tx`SELECT 1 FROM security_rate_limits WHERE key_hash=${bucket} AND attempts>=10 AND expires_at>now()`;
      if (locked) return false;
      const [entry] =
        await tx`SELECT a.code_hash,a.expires_at FROM stream_access_codes a JOIN stream_slots b ON b.order_id=a.order_id
        WHERE b.digest=${destinationHash} AND b.is_demo=${demoModeEnabled()} AND a.expires_at>now()
        ORDER BY a.created_at,a.order_id LIMIT 1`;
      if (entry && (await compare(values.code, entry.code_hash))) {
        const expiresAt = new Date(
          Math.min(
            Date.now() + maxAge * 1000,
            new Date(entry.expires_at).getTime(),
          ),
        );
        await tx`INSERT INTO claim_sessions(token_hash,destination_hash,scope,expires_at)
          VALUES (${tokenDigest(token)},${destinationHash},'LIVESTREAM',${expiresAt})`;
        return true;
      }
      await tx`INSERT INTO security_rate_limits(key_hash,attempts,expires_at) VALUES(${bucket},1,now()+interval '15 minutes')
        ON CONFLICT(key_hash) DO UPDATE SET attempts=CASE WHEN security_rate_limits.expires_at<=now() THEN 1 ELSE security_rate_limits.attempts+1 END,
        expires_at=CASE WHEN security_rate_limits.expires_at<=now() THEN excluded.expires_at ELSE security_rate_limits.expires_at END`;
      return false;
    }
    const [otp] =
      await tx`SELECT id,code_hash,attempts FROM claim_otps WHERE destination_hash=${destinationHash}
      AND channel=${values.channel} AND scope=${values.scope} AND used_at IS NULL AND expires_at>now()
      ORDER BY created_at DESC LIMIT 1 FOR UPDATE`;
    if (!otp || otp.attempts >= 5) return false;
    if (!(await compare(values.code, otp.code_hash))) {
      await tx`UPDATE claim_otps SET attempts=attempts+1 WHERE id=${otp.id}`;
      return false;
    }
    await tx`UPDATE claim_otps SET used_at=now() WHERE id=${otp.id}`;
    await tx`INSERT INTO claim_sessions(token_hash,destination_hash,scope,expires_at)
      VALUES (${tokenDigest(token)},${destinationHash},${values.scope},now()+${maxAge}::int*interval '1 second')`;
    return true;
  });
  if (!verified) {
    const path =
      values.scope === "LIVESTREAM" ? "/livestream" : "/claim-ticket";
    redirect(
      `${path}?otp=1&channel=${values.channel}&scope=${values.scope}&invalid=1`,
    );
  }
  (await cookies()).set(claimCookieName(values.scope), token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge,
  });
  redirect(
    values.scope === "LIVESTREAM" ? "/livestream" : "/claim-ticket?verified=1",
  );
}
