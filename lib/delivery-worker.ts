import "server-only";
import { eventOrganizer } from "@/lib/event-content";
import { openPrivateObject } from "@/lib/private-storage";
import { db } from "@/lib/db";
import { createTicketDownloadToken } from "@/lib/download-tokens";
import {
  createDonationReceiptToken,
  renderDonationReceipt,
  type DonationReceipt,
} from "@/lib/donation-receipts";
import {
  productionProviders,
  ProviderSendError,
  realTransactionsEnabled,
} from "@/lib/providers";
import type { TransactionSql } from "postgres";
import { reserveBrevoAttempt } from "@/lib/brevo-quota";
import { replayDeliveryEvents } from "@/lib/delivery-events";
import {
  issueStreamAccessCode,
  streamCodeSecret,
} from "@/lib/stream-access-codes";
import { decryptStreamAccessCode } from "@/lib/stream-access-code-crypto";

type DeliveryScope = { orderId?: string; donationId?: string; jobId?: string };
type DeliveryJob = {
  id: string;
  order_id: string | null;
  donation_id: string | null;
  channel: "WHATSAPP" | "EMAIL";
  kind: string;
  priority: number;
  recipient: string;
  payload: {
    topic?: string;
    hours?: number;
    code?: string;
    expiresAt?: string;
  };
  dispatch_key: string;
  attempt_lease: string;
  created_at: Date;
};
type Attachment = { name: string; content: string };
const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ]!,
  );

export function emailLayout(subject: string, body: string, locale = "id") {
  return `<!doctype html><html lang="${locale === "en" ? "en" : "id"}"><body style="margin:0;background:#f5f5dc;color:#121212;font-family:Arial,sans-serif">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:24px 12px">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#fff;border:1px solid #dedaca">
    <tr><td style="padding:18px 24px;background:#8b0000;color:#fff;font-weight:bold;font-size:16px">Symphony of Faith</td></tr>
    <tr><td style="padding:24px;line-height:1.6;font-size:16px"><h1 style="margin:0 0 16px;font-size:22px;line-height:1.3">${escapeHtml(subject)}</h1>${body}</td></tr>
    <tr><td style="padding:14px 24px;border-top:1px solid #dedaca;color:#555;font-size:13px">${locale === "en" ? "Transactional email from" : "Pesan transaksi"} Symphony of Faith · ${escapeHtml(eventOrganizer)}.</td></tr>
    </table></td></tr></table></body></html>`;
}

export async function enqueueDonationDelivery(
  tx: TransactionSql,
  donationId: string,
) {
  await tx`INSERT INTO delivery_jobs(donation_id,channel,kind,recipient,status)
    SELECT d.id, channel.name,'DONATION_FULFILLMENT',channel.address,CASE WHEN d.is_demo THEN 'SIMULATED' ELSE 'PENDING' END
    FROM donations d CROSS JOIN LATERAL (VALUES ('WHATSAPP',d.donor_phone),('EMAIL',d.donor_email)) channel(name,address)
    WHERE d.id=${donationId} AND d.status='VERIFIED' AND d.excluded_at IS NULL AND (channel.name='EMAIL' OR d.source='PUBLIC') AND nullif(trim(channel.address),'') IS NOT NULL
    ON CONFLICT (donation_id,channel,kind,recipient) DO NOTHING`;
}

export async function retryDeliveryJob(
  id: string,
  actorId: string,
  reason = "",
  dispatchKey = "",
) {
  if (
    !realTransactionsEnabled() ||
    reason.trim().length < 10 ||
    reason.length > 500 ||
    !dispatchKey
  )
    return false;
  return db().begin(async (tx) => {
    const [actor] =
      await tx`SELECT id FROM users WHERE id=${actorId} AND role IN ('ADMIN','FINANCE') AND is_demo=false FOR SHARE`;
    if (!actor) return false;
    const [previous] =
      await tx`SELECT * FROM delivery_jobs WHERE id=${id} AND dispatch_key=${dispatchKey}::uuid FOR UPDATE`;
    if (!previous) return false;
    const [job] =
      await tx`UPDATE delivery_jobs j SET status='PENDING',attempts=0,last_error=NULL,
      failure_class=NULL,manual_retry_count=manual_retry_count+1,last_manual_retry_at=now(),
      next_attempt_at=greatest(next_attempt_at,now()+interval '5 minutes'),updated_at=now(),dispatch_key=gen_random_uuid(),
      attempt_lease=NULL,submission_started_at=NULL,provider_reference=NULL,provider_name=NULL
      WHERE j.id=${id} AND j.status='FAILED' AND j.failure_class IN ('TEMPORARY','PERMANENT')
      AND j.manual_retry_count<3 AND right(j.kind,4)<>'_OTP'
      AND (j.last_manual_retry_at IS NULL OR j.last_manual_retry_at<now()-interval '5 minutes')
      AND CASE WHEN j.kind LIKE 'MAIL:%' THEN payment_mail_eligible(j) AND ${process.env.UAT_MODE !== "true"}
        AND (j.payload->>'topic'<>'REMINDER' OR ${reminderSchedulerEnabled()})
        ELSE (EXISTS (SELECT 1 FROM orders o WHERE o.id=j.order_id AND o.status='CONFIRMED' AND o.is_demo=false)
        OR EXISTS (SELECT 1 FROM donations d WHERE d.id=j.donation_id AND d.status='VERIFIED' AND d.is_demo=false AND d.excluded_at IS NULL
         AND (j.channel='EMAIL' OR d.source='PUBLIC'))) END
      RETURNING j.id,j.channel,j.dispatch_key,j.manual_retry_count`;
    if (!job) return false;
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details)
      VALUES (${actorId},'RETRY_DELIVERY',${id},${tx.json({
        channel: job.channel,
        reason: reason.trim(),
        previousStatus: previous.status,
        failureClass: previous.failure_class,
        attempts: previous.attempts,
        dispatchKey: previous.dispatch_key,
        nextDispatchKey: job.dispatch_key,
        manualRetryCount: job.manual_retry_count,
        provider: previous.provider_name,
        providerReference: previous.provider_reference,
      })})`;
    return true;
  });
}

export function reminderSchedulerEnabled() {
  return (
    process.env.PAYMENT_REMINDER_SCHEDULER_ENABLED === "true" &&
    process.env.UAT_MODE !== "true"
  );
}

export async function schedulePaymentMail() {
  if (!realTransactionsEnabled() || process.env.UAT_MODE === "true") return 0;
  const [row] =
    await db()`SELECT schedule_payment_mail(${reminderSchedulerEnabled()}) AS queued`;
  return row.queued;
}

export async function processDeliveryJobs(
  limit = 40,
  scope: DeliveryScope = {},
  providers = productionProviders,
) {
  if (!realTransactionsEnabled()) return { processed: 0, disabled: true };
  const boundedLimit = Number.isFinite(limit)
    ? Math.max(1, Math.min(Math.floor(limit), 100))
    : 40;
  const deadline = Date.now() + 45_000;
  let claimed = 0;
  let processed = 0;
  const { orderId = null, donationId = null, jobId = null } = scope;
  await db().begin(async (tx) => {
    await tx`WITH expired AS (
      SELECT j.id FROM delivery_jobs j WHERE j.status='PROCESSING' AND j.updated_at<now()-interval '5 minutes'
      AND (${orderId}::uuid IS NULL OR j.order_id=${orderId}) AND (${donationId}::uuid IS NULL OR j.donation_id=${donationId})
      AND (${jobId}::uuid IS NULL OR j.id=${jobId})
      AND (EXISTS (SELECT 1 FROM orders o WHERE o.id=j.order_id AND o.is_demo=false)
        OR EXISTS (SELECT 1 FROM donations d WHERE d.id=j.donation_id AND d.is_demo=false))
      ORDER BY j.updated_at,j.id LIMIT ${boundedLimit} FOR UPDATE OF j SKIP LOCKED
    ) UPDATE delivery_jobs j SET status=CASE WHEN submission_started_at IS NULL AND attempts<5 THEN 'PENDING'
        WHEN submission_started_at IS NULL THEN 'FAILED' ELSE 'UNKNOWN' END,
      payload=CASE WHEN submission_started_at IS NOT NULL AND right(j.kind,4)='_OTP' THEN '{}'::jsonb ELSE payload END,
      failure_class=CASE WHEN submission_started_at IS NOT NULL THEN 'UNKNOWN'
        WHEN attempts>=5 THEN 'PERMANENT' ELSE NULL END,
      next_attempt_at=now(),last_error=CASE WHEN submission_started_at IS NULL THEN 'Job expired before sending'
        ELSE 'Provider acceptance unknown; reconcile before resending' END,attempt_lease=NULL,updated_at=now()
      FROM expired WHERE j.id=expired.id`;
  });
  while (
    claimed < boundedLimit &&
    Date.now() < deadline &&
    realTransactionsEnabled()
  ) {
    const jobs = await db().begin(async (tx) => {
      return tx<DeliveryJob[]>`WITH picked AS (
      SELECT j.id FROM delivery_jobs j
      WHERE (j.status='PENDING' OR (j.status='FAILED' AND j.failure_class='TEMPORARY'))
      AND j.next_attempt_at<=now() AND j.attempts<5
      AND (${orderId}::uuid IS NULL OR j.order_id=${orderId}) AND (${donationId}::uuid IS NULL OR j.donation_id=${donationId})
      AND (${jobId}::uuid IS NULL OR j.id=${jobId})
      AND CASE WHEN j.kind LIKE 'MAIL:%' THEN payment_mail_eligible(j) AND ${process.env.UAT_MODE !== "true"}
        AND (j.payload->>'topic'<>'REMINDER' OR ${reminderSchedulerEnabled()})
        ELSE (EXISTS (SELECT 1 FROM orders o WHERE o.id=j.order_id AND o.status='CONFIRMED' AND o.is_demo=false)
        OR EXISTS (SELECT 1 FROM donations d WHERE d.id=j.donation_id AND d.status='VERIFIED' AND d.is_demo=false AND d.excluded_at IS NULL
         AND (j.channel='EMAIL' OR d.source='PUBLIC'))) END
      ORDER BY payment_mail_priority(j.kind), CASE WHEN j.kind LIKE 'MAIL:REMINDER:%' THEN (j.payload->>'hours')::int END,j.next_attempt_at,j.created_at,j.id LIMIT ${Math.min(4, boundedLimit - claimed)} FOR UPDATE OF j SKIP LOCKED
    ) UPDATE delivery_jobs j SET status='PROCESSING',attempts=j.attempts+1,attempt_lease=gen_random_uuid(),
        dispatch_key=CASE WHEN j.status='FAILED' THEN gen_random_uuid() ELSE j.dispatch_key END,
        failure_class=NULL,submission_started_at=NULL,provider_name=NULL,provider_reference=NULL,updated_at=now()
      FROM picked WHERE j.id=picked.id RETURNING j.*,payment_mail_priority(j.kind) AS priority`;
    });
    if (!jobs.length) break;
    claimed += jobs.length;
    for (const priority of [...new Set(jobs.map((job) => job.priority))].sort(
      (a, b) => a - b,
    )) {
      const results = await Promise.all(
        jobs
          .filter((job) => job.priority === priority)
          .map((job) => processJob(job, providers, deadline)),
      );
      processed += results.filter(Boolean).length;
    }
  }
  return { processed, claimed, disabled: false };
}

export function classifyDeliveryFailure(
  error: unknown,
  submissionStarted: boolean,
  accepted = false,
) {
  if (accepted || (error instanceof ProviderSendError && error.uncertain))
    return "UNKNOWN";
  if (error instanceof ProviderSendError)
    return /HTTP 429\b/.test(error.message) ? "TEMPORARY" : "PERMANENT";
  if (
    error instanceof Error &&
    /belum dikonfigurasi|belum diaktifkan|tidak dikenal|harus endpoint resmi/.test(
      error.message,
    )
  )
    return "PERMANENT";
  return submissionStarted ? "UNKNOWN" : "TEMPORARY";
}

async function processJob(
  job: DeliveryJob,
  providers: typeof productionProviders,
  deadline: number,
) {
  const isOtp = job.kind.endsWith("_OTP");
  let accepted = false;
  let acceptedReference: string | null = null;
  let submissionStarted = false;
  try {
    const expiresAt =
      Date.parse(job.payload.expiresAt || "") ||
      job.created_at.getTime() + 300_000;
    if (
      isOtp &&
      (!job.payload.code ||
        !/^\d{6}$/.test(job.payload.code) ||
        expiresAt <= Date.now())
    ) {
      await db()`UPDATE delivery_jobs SET status='FAILED',failure_class='PERMANENT',attempts=5,payload='{}',last_error='Kode OTP kedaluwarsa.',
        attempt_lease=NULL,updated_at=now() WHERE id=${job.id} AND attempt_lease=${job.attempt_lease}`;
      return false;
    }
    const whatsapp = job.channel === "WHATSAPP";
    const message = await prepareMessage(job, isOtp);
    const provider = whatsapp
      ? process.env.NOTIFICATION_PROVIDER?.trim().toLowerCase() || "disabled"
      : process.env.EMAIL_PROVIDER?.trim().toLowerCase() || "brevo";
    const started = await db().begin(async (tx) => {
      if (job.kind.startsWith("MAIL:") || job.donation_id) {
        if (job.order_id)
          await tx`SELECT id FROM orders WHERE id=${job.order_id} FOR SHARE`;
        else
          await tx`SELECT id FROM donations WHERE id=${job.donation_id} FOR SHARE`;
      }
      const [leased] = await tx`SELECT id FROM delivery_jobs WHERE id=${job.id}
        AND status='PROCESSING' AND attempt_lease=${job.attempt_lease} FOR UPDATE`;
      if (!leased) return false;
      if (Date.now() >= deadline || !realTransactionsEnabled()) {
        await tx`UPDATE delivery_jobs SET status='PENDING',attempts=greatest(attempts-1,0),attempt_lease=NULL,updated_at=now()
          WHERE id=${job.id}`;
        return false;
      }
      if (
        !whatsapp &&
        provider === "brevo" &&
        process.env.BREVO_API_KEY?.trim() &&
        process.env.BREVO_SENDER_EMAIL?.trim()
      ) {
        const retryAt = await reserveBrevoAttempt(
          tx,
          job.dispatch_key,
          isOtp,
          job.kind === "STREAM_ACCESS_RESEND" || job.kind === "STREAM_ACCESS",
          job.payload.topic === "REMINDER"
            ? message.lastReminder
              ? "final"
              : "early"
            : job.donation_id
              ? "donation"
              : undefined,
        );
        if (retryAt) {
          const expiresWhileWaiting = isOtp && expiresAt <= retryAt.getTime();
          await tx`UPDATE delivery_jobs SET status=${expiresWhileWaiting ? "FAILED" : "PENDING"},
            failure_class=${expiresWhileWaiting ? "PERMANENT" : null},
            attempts=CASE WHEN ${expiresWhileWaiting} THEN 5 ELSE greatest(attempts-1,0) END,
            payload=CASE WHEN ${expiresWhileWaiting} THEN '{}'::jsonb ELSE payload END,
            last_error=${expiresWhileWaiting ? "Kuota Brevo habis sebelum kode OTP dapat dikirim." : "Menunggu kuota Brevo."},
            next_attempt_at=${retryAt},attempt_lease=NULL,updated_at=now() WHERE id=${job.id}`;
          return false;
        }
      }
      // A lease/quota lock can outlive the code checked before preparation.
      if (isOtp && expiresAt <= Date.now()) {
        await tx`UPDATE delivery_jobs SET status='FAILED',failure_class='PERMANENT',attempts=5,payload='{}',
          last_error='Kode OTP kedaluwarsa.',attempt_lease=NULL,updated_at=now() WHERE id=${job.id}`;
        return false;
      }
      if (job.kind.startsWith("MAIL:") || job.donation_id) {
        const [valid] =
          await tx`SELECT j.id FROM delivery_jobs j WHERE j.id=${job.id} AND j.recipient=${job.recipient}
          AND CASE WHEN j.kind LIKE 'MAIL:%' THEN payment_mail_eligible(j) AND ${process.env.UAT_MODE !== "true"}
           AND (j.payload->>'topic'<>'REMINDER' OR ${reminderSchedulerEnabled()})
          ELSE EXISTS(SELECT FROM donations d WHERE d.id=j.donation_id AND d.status='VERIFIED'
           AND NOT d.is_demo AND d.excluded_at IS NULL AND d.verified_at IS NOT NULL AND
           ((j.channel='EMAIL' AND j.recipient=d.donor_email AND payment_email_valid(j.recipient))
            OR (d.source='PUBLIC' AND j.channel='WHATSAPP' AND d.donor_phone=j.recipient))) END`;
        if (!valid) {
          await tx`DELETE FROM brevo_send_attempts WHERE dispatch_key=${job.dispatch_key}`;
          await tx`UPDATE delivery_jobs SET status='CANCELLED',attempt_lease=NULL,updated_at=now(),last_error=NULL WHERE id=${job.id}`;
          return false;
        }
      }
      await tx`UPDATE delivery_jobs SET submission_started_at=now(),provider_name=${provider},updated_at=now()
        WHERE id=${job.id}`;
      return true;
    });
    if (!started) return false;
    submissionStarted = true;
    const result = whatsapp
      ? await providers.notification.sendTemplate({
          recipient: job.recipient,
          reference: job.dispatch_key,
          template: message.template,
          variables: message.variables,
        })
      : await providers.email.send({
          recipient: job.recipient,
          reference: job.dispatch_key,
          subject: message.subject,
          html: emailLayout(message.subject, message.html, message.locale),
          ...(message.text && process.env.UAT_MODE !== "true"
            ? { text: message.text }
            : {}),
          attachments: message.attachments,
        });
    accepted = true;
    acceptedReference = result.reference;
    const [acknowledged] =
      await db()`UPDATE delivery_jobs SET status=CASE WHEN status='PROCESSING' THEN 'SENT' ELSE status END,
      provider_reference=coalesce(provider_reference,${result.reference}),
      failure_class=CASE WHEN status='PROCESSING' THEN NULL ELSE failure_class END,
      last_error=CASE WHEN status='PROCESSING' THEN NULL ELSE last_error END,
      payload=CASE WHEN ${isOtp} THEN '{}'::jsonb ELSE payload END,attempt_lease=NULL,updated_at=now()
      WHERE id=${job.id} AND dispatch_key=${job.dispatch_key}::uuid
      AND (status IN ('SENT','DELIVERED','READ','UNKNOWN','FAILED') OR (status='PROCESSING' AND attempt_lease=${job.attempt_lease}))
      RETURNING provider_reference`;
    if (
      acknowledged &&
      (provider === "dikontak" || provider === "brevo" || provider === "meta")
    ) {
      await replayDeliveryEvents(
        provider,
        job.channel,
        acknowledged.provider_reference,
      );
    }
    return true;
  } catch (error) {
    const failureClass = classifyDeliveryFailure(
      error,
      submissionStarted,
      accepted,
    );
    const uncertain = failureClass === "UNKNOWN";
    const message =
      error instanceof Error
        ? error.message.slice(0, 250)
        : "Pengiriman gagal.";
    // Don't persist SQL/blob diagnostics: they may include private storage URLs.
    const safeError =
      error instanceof ProviderSendError ||
      /^([A-Z_]+ belum dikonfigurasi\.|.* belum diaktifkan oleh penyelenggara\.)$/.test(
        message,
      )
        ? message
        : uncertain
          ? "Provider acceptance unknown; reconcile before resending"
          : "Persiapan pengiriman gagal.";
    await db()`UPDATE delivery_jobs SET status=${uncertain ? "UNKNOWN" : "FAILED"},failure_class=${failureClass},last_error=${safeError},
      provider_reference=coalesce(provider_reference,${acceptedReference}),
      payload=CASE WHEN ${uncertain && isOtp} THEN '{}'::jsonb ELSE payload END,
      next_attempt_at=now()+(least(attempts,5)*interval '5 minutes'),attempt_lease=NULL,updated_at=now()
      WHERE id=${job.id} AND status='PROCESSING' AND attempt_lease=${job.attempt_lease}`;
    return false;
  }
}

function appOrigin() {
  const url = new URL(
    process.env.NEXT_PUBLIC_APP_URL || "https://symphonyoffaith.online",
  );
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("Invalid delivery origin");
  return url.origin;
}

async function prepareMessage(
  job: DeliveryJob,
  isOtp: boolean,
): Promise<{
  template: string;
  variables: string[];
  subject: string;
  html: string;
  text?: string;
  locale?: string;
  lastReminder?: boolean;
  attachments?: Attachment[];
}> {
  if (isOtp)
    return {
      template: "symphony_otp",
      variables: [job.payload.code!, "5"],
      subject: "Kode verifikasi sekali pakai · Symphony of Faith",
      html: `<p>Kode verifikasi Anda: <strong>${escapeHtml(job.payload.code!)}</strong>. Berlaku 5 menit sejak diminta.</p>`,
    };
  const origin = appOrigin();
  if (job.kind.startsWith("MAIL:")) {
    const { preparePaymentMail } = await import("@/lib/payment-mail-data");
    return preparePaymentMail(job.id, origin);
  }
  if (job.donation_id) {
    const [donation] = await db()<
      (DonationReceipt & {
        name: string;
        locale: string;
        source: string;
        anonymous: boolean;
        publish: boolean;
        moderated: boolean;
      })[]
    >`SELECT id,amount,verified_at,contribution_tier,locale,source,donor_name AS name,anonymous,publish,moderated FROM donations WHERE id=${job.donation_id}
      AND is_demo=false AND status='VERIFIED' AND verified_at IS NOT NULL AND excluded_at IS NULL
      AND ((${job.channel}='EMAIL' AND donor_email=${job.recipient} AND payment_email_valid(donor_email))
        OR (${job.channel}='WHATSAPP' AND source='PUBLIC' AND donor_phone=${job.recipient}))`;
    if (!donation) throw new Error("Donation no longer verified");
    const token = await createDonationReceiptToken(donation.id);
    const url = `${origin}/api/donations/${donation.id}/receipt?token=${encodeURIComponent(token)}`;
    const amount = `Rp${Number(donation.amount).toLocaleString("id-ID")}`;
    return {
      template: "symphony_donation",
      variables: [amount, url],
      subject: "Bukti donasi Symphony of Faith",
      html: `<p>Terima kasih. Panitia telah memverifikasi donasi Anda sebesar ${amount}.</p><p><a href="${escapeHtml(url)}">Unduh bukti donasi</a> (berlaku 7 hari).</p>`,
      ...(job.channel === "EMAIL"
        ? (await import("@/lib/payment-mail")).paymentMail(
            "DONATION_FULFILLMENT",
            donation,
            origin,
            url,
          )
        : {}),
      attachments:
        job.channel === "EMAIL"
          ? [
              {
                name: "Bukti-donasi-Symphony-of-Faith.pdf",
                content: (await renderDonationReceipt(donation)).toString(
                  "base64",
                ),
              },
            ]
          : undefined,
    };
  }
  const [order] =
    await db()`SELECT id,buyer_name FROM orders WHERE id=${job.order_id} AND status='CONFIRMED' AND is_demo=false`;
  if (!order) throw new Error("Order no longer confirmed");
  const [tickets, stream] = await Promise.all([
    db()`SELECT t.id,t.file_key,coalesce(t.original_name,c.name || '-' || t.id || '.pdf') AS name FROM ticket_inventory t
      JOIN ticket_allocations a ON a.ticket_id=t.id JOIN order_items i ON i.id=a.item_id JOIN ticket_classes c ON c.id=i.class_id
      WHERE i.order_id=${order.id} AND t.status='SOLD' AND t.is_demo=false ORDER BY t.id`,
    db()`SELECT 1 FROM stream_entitlements WHERE order_id=${order.id} AND active=true AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM stream_slots WHERE order_id=${order.id} AND NOT is_demo) LIMIT 1`,
  ]);
  const accessJob =
    job.kind === "STREAM_ACCESS_RESEND" || job.kind === "STREAM_ACCESS";
  if (accessJob && (!stream.length || job.channel !== "EMAIL"))
    throw new Error("Stream entitlement unavailable");
  if (job.kind === "TICKET_RESEND" && !tickets.length)
    throw new Error("No allocated PDF");
  const streamUrl =
    stream.length && job.kind !== "TICKET_RESEND" ? `${origin}/livestream` : "";
  const reference = String(order.id).slice(0, 8).toUpperCase();
  let streamCode = "";
  if (streamUrl && job.channel === "EMAIL" && (accessJob || !tickets.length)) {
    const row = await db().begin(async (tx) => {
      await tx`SELECT id FROM orders WHERE id=${order.id} FOR UPDATE`;
      await issueStreamAccessCode(tx, order.id);
      const [access] =
        await tx`SELECT code_encrypted FROM stream_access_codes WHERE order_id=${order.id} AND expires_at>now()`;
      return access;
    });
    if (!row && (!tickets.length || accessJob))
      throw new Error("Stream access code has expired");
    if (row)
      streamCode = decryptStreamAccessCode(
        row.code_encrypted,
        streamCodeSecret(),
        order.id,
      );
  }
  const { schedule } = await import("@/lib/schedule");
  const concertDate = `<p>${schedule.date.id}, ${schedule.time}</p>`;
  const streamInstructions = streamCode
    ? `<p><a href="${escapeHtml(streamUrl)}">Buka livestream</a>. Masukkan email pembelian dan kode akses <strong>${streamCode}</strong>. Gunakan kode yang sama sampai siaran selesai. Satu tiket berlaku untuk satu perangkat pada saat yang sama.</p>`
    : "";
  if (streamUrl && (!tickets.length || accessJob))
    return {
      template: "symphony_livestream",
      variables: [reference, streamUrl],
      subject: "Akses livestream Symphony of Faith",
      html: `<p>Halo ${escapeHtml(order.buyer_name || "")}, akses livestream Anda telah aktif.</p>${concertDate}${streamInstructions}`,
    };
  if (!tickets.length)
    throw new Error("Order has no active entitlement or tickets");
  const token = await createTicketDownloadToken(order.id, undefined, 1440);
  const ticketUrl = `${origin}/tickets/delivery/${order.id}?token=${encodeURIComponent(token)}`;
  const attachments: Attachment[] = [];
  if (job.channel === "EMAIL") {
    let totalBytes = 0;
    for (const ticket of tickets) {
      try {
        const blob = await openPrivateObject(ticket.file_key);
        if (!blob?.stream) break;
        if (totalBytes + blob.size > 7_000_000) {
          await blob.stream.cancel();
          break;
        }
        const bytes = Buffer.from(
          await new Response(blob.stream).arrayBuffer(),
        );
        totalBytes += bytes.length;
        if (totalBytes > 7_000_000) break;
        attachments.push({
          name: ticket.name,
          content: bytes.toString("base64"),
        });
      } catch {
        break;
      } // Every PDF remains available through the private link.
    }
  }
  const resend = job.kind === "TICKET_RESEND";
  return {
    template: resend ? "symphony_ticket_resend" : "symphony_order_delivery",
    variables: resend
      ? [reference, ticketUrl]
      : [reference, ticketUrl, streamUrl || "-"],
    subject: resend
      ? "Klaim tiket Symphony of Faith"
      : "Pembayaran terverifikasi · Symphony of Faith",
    html: `<p>Halo ${escapeHtml(order.buyer_name || "")}, ${resend ? "tiket Anda siap diunduh kembali." : "pembayaran Anda telah terverifikasi."} Nomor pesanan: <strong>${reference}</strong>.</p>${concertDate}<p><a href="${escapeHtml(ticketUrl)}">Unduh tiket PDF</a> (berlaku 24 jam).</p>${streamInstructions}`,
    attachments,
  };
}
