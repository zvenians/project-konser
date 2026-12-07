import "server-only";
import { get } from "@vercel/blob";
import { db } from "@/lib/db";
import { createTicketDownloadToken } from "@/lib/download-tokens";
import { createDonationReceiptToken, renderDonationReceipt, type DonationReceipt } from "@/lib/donation-receipts";
import { productionProviders, ProviderSendError, realTransactionsEnabled } from "@/lib/providers";
import { demoModeEnabled } from "@/lib/demo-config";
import type { TransactionSql } from "postgres";
import { reserveBrevoAttempt } from "@/lib/brevo-quota";

type DeliveryScope = { orderId?: string; donationId?: string; jobId?: string };
type DeliveryJob = {
  id: string;
  order_id: string | null;
  donation_id: string | null;
  channel: "WHATSAPP" | "EMAIL";
  kind: string;
  recipient: string;
  payload: {code?: string; expiresAt?: string};
  dispatch_key: string;
  attempt_lease: string;
  created_at: Date;
};
type Attachment = { name: string; content: string };
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!));

export function emailLayout(subject: string, body: string) {
  return `<!doctype html><html lang="id"><body style="margin:0;background:#f5f5dc;color:#121212;font-family:Arial,sans-serif">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:24px 12px">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#fff;border:1px solid #dedaca">
    <tr><td style="padding:18px 24px;background:#8b0000;color:#fff;font-weight:bold;font-size:16px">Symphony of Faith</td></tr>
    <tr><td style="padding:24px;line-height:1.6;font-size:16px"><h1 style="margin:0 0 16px;font-size:22px;line-height:1.3">${escapeHtml(subject)}</h1>${body}</td></tr>
    <tr><td style="padding:14px 24px;border-top:1px solid #dedaca;color:#555;font-size:13px">Pesan transaksi dari panitia Symphony of Faith.</td></tr>
    </table></td></tr></table></body></html>`;
}

export async function enqueueDonationDelivery(tx: TransactionSql, donationId: string) {
  await tx`INSERT INTO delivery_jobs(donation_id,channel,kind,recipient,status)
    SELECT d.id, channel.name,'DONATION_FULFILLMENT',channel.address,CASE WHEN d.is_demo THEN 'SIMULATED' ELSE 'PENDING' END
    FROM donations d CROSS JOIN LATERAL (VALUES ('WHATSAPP',d.donor_phone),('EMAIL',d.donor_email)) channel(name,address)
    WHERE d.id=${donationId} AND d.status='VERIFIED' AND nullif(trim(channel.address),'') IS NOT NULL
    ON CONFLICT (donation_id,channel,kind,recipient) DO NOTHING`;
}

export async function retryDeliveryJob(id: string, actorId: string) {
  if (demoModeEnabled()) return false;
  return db().begin(async tx => {
    const [job] = await tx`UPDATE delivery_jobs j SET status='PENDING',attempts=0,last_error=NULL,
      next_attempt_at=now(),updated_at=now(),dispatch_key=gen_random_uuid(),
      attempt_lease=NULL,submission_started_at=NULL,provider_reference=NULL,provider_name=NULL
      WHERE j.id=${id} AND j.status IN ('FAILED','SENT','DELIVERED') AND right(j.kind,4)<>'_OTP'
      AND (EXISTS (SELECT 1 FROM orders o WHERE o.id=j.order_id AND o.status='CONFIRMED' AND o.is_demo=false)
        OR EXISTS (SELECT 1 FROM donations d WHERE d.id=j.donation_id AND d.status='VERIFIED' AND d.is_demo=false))
      RETURNING j.id,j.channel`;
    if (!job) return false;
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details)
      VALUES (${actorId},'RETRY_DELIVERY',${id},jsonb_build_object('channel',${job.channel}::text))`;
    return true;
  });
}

export async function processDeliveryJobs(limit = 10, scope: DeliveryScope = {}, providers = productionProviders) {
  if (!realTransactionsEnabled()) return { processed: 0, disabled: true };
  const { orderId = null, donationId = null, jobId = null } = scope;
  const jobs = await db().begin(async tx => {
    await tx`UPDATE delivery_jobs j SET status=CASE WHEN submission_started_at IS NULL AND attempts<5 THEN 'PENDING'
        WHEN submission_started_at IS NULL THEN 'FAILED' ELSE 'UNKNOWN' END,
      next_attempt_at=now(),last_error=CASE WHEN submission_started_at IS NULL THEN 'Job expired before sending'
        ELSE 'Provider acceptance unknown; reconcile before resending' END,attempt_lease=NULL,updated_at=now()
      WHERE j.status='PROCESSING' AND j.updated_at<now()-interval '5 minutes'
      AND (EXISTS (SELECT 1 FROM orders o WHERE o.id=j.order_id AND o.is_demo=false)
        OR EXISTS (SELECT 1 FROM donations d WHERE d.id=j.donation_id AND d.is_demo=false))`;
    return tx<DeliveryJob[]>`WITH picked AS (
      SELECT j.id FROM delivery_jobs j
      WHERE j.status IN ('PENDING','FAILED') AND j.next_attempt_at<=now() AND j.attempts<5
      AND (${orderId}::uuid IS NULL OR j.order_id=${orderId}) AND (${donationId}::uuid IS NULL OR j.donation_id=${donationId})
      AND (${jobId}::uuid IS NULL OR j.id=${jobId})
      AND (EXISTS (SELECT 1 FROM orders o WHERE o.id=j.order_id AND o.status='CONFIRMED' AND o.is_demo=false)
        OR EXISTS (SELECT 1 FROM donations d WHERE d.id=j.donation_id AND d.status='VERIFIED' AND d.is_demo=false))
      ORDER BY (right(j.kind,4)='_OTP') DESC,j.created_at,j.id LIMIT ${Math.max(1,Math.min(limit,20))} FOR UPDATE OF j SKIP LOCKED
    ) UPDATE delivery_jobs j SET status='PROCESSING',attempts=j.attempts+1,attempt_lease=gen_random_uuid(),
        dispatch_key=CASE WHEN j.status='FAILED' THEN gen_random_uuid() ELSE j.dispatch_key END,
        submission_started_at=NULL,provider_name=NULL,provider_reference=NULL,updated_at=now()
      FROM picked WHERE j.id=picked.id RETURNING j.*`;
  });
  const results = await Promise.all(jobs.map(job => processJob(job, providers)));
  return { processed: results.filter(Boolean).length, disabled: false };
}

async function processJob(job: DeliveryJob, providers: typeof productionProviders) {
  const isOtp = job.kind.endsWith("_OTP");
  let accepted = false;
  try {
    const expiresAt = Date.parse(job.payload.expiresAt || "") || job.created_at.getTime() + 300_000;
    if (isOtp && (!job.payload.code || !/^\d{6}$/.test(job.payload.code) || expiresAt<=Date.now())) {
      await db()`UPDATE delivery_jobs SET status='FAILED',attempts=5,payload='{}',last_error='Kode OTP kedaluwarsa.',
        attempt_lease=NULL,updated_at=now() WHERE id=${job.id} AND attempt_lease=${job.attempt_lease}`;
      return false;
    }
    const whatsapp = job.channel === "WHATSAPP";
    const message = await prepareMessage(job, isOtp);
    const provider = whatsapp ? process.env.NOTIFICATION_PROVIDER?.trim().toLowerCase() || "disabled" : process.env.EMAIL_PROVIDER?.trim().toLowerCase() || "brevo";
    const started = await db().begin(async tx => {
      const [leased] = await tx`SELECT id FROM delivery_jobs WHERE id=${job.id}
        AND status='PROCESSING' AND attempt_lease=${job.attempt_lease} FOR UPDATE`;
      if (!leased) return false;
      if (!whatsapp && provider === "brevo" && process.env.BREVO_API_KEY?.trim() && process.env.BREVO_SENDER_EMAIL?.trim()) {
        const retryAt = await reserveBrevoAttempt(tx, job.dispatch_key, isOtp);
        if (retryAt) {
          const expiresWhileWaiting = isOtp && expiresAt <= retryAt.getTime();
          await tx`UPDATE delivery_jobs SET status=${expiresWhileWaiting ? "FAILED" : "PENDING"},
            attempts=CASE WHEN ${expiresWhileWaiting} THEN 5 ELSE greatest(attempts-1,0) END,
            payload=CASE WHEN ${expiresWhileWaiting} THEN '{}'::jsonb ELSE payload END,
            last_error=${expiresWhileWaiting ? "Kuota Brevo habis sebelum kode OTP dapat dikirim." : "Menunggu kuota Brevo."},
            next_attempt_at=${retryAt},attempt_lease=NULL,updated_at=now() WHERE id=${job.id}`;
          return false;
        }
      }
      await tx`UPDATE delivery_jobs SET submission_started_at=now(),provider_name=${provider},updated_at=now()
        WHERE id=${job.id}`;
      return true;
    });
    if (!started) return false;
    const result = whatsapp
      ? await providers.notification.sendTemplate({ recipient: job.recipient, reference: job.dispatch_key, template: message.template, variables: message.variables })
      : await providers.email.send({ recipient: job.recipient, reference: job.dispatch_key, subject: message.subject, html: emailLayout(message.subject, message.html), attachments: message.attachments });
    accepted = true;
    await db()`UPDATE delivery_jobs SET status='SENT',provider_reference=${result.reference},last_error=NULL,
      payload=CASE WHEN ${isOtp} THEN '{}'::jsonb ELSE payload END,attempt_lease=NULL,updated_at=now()
      WHERE id=${job.id} AND status='PROCESSING' AND attempt_lease=${job.attempt_lease}`;
    return true;
  } catch (error) {
    const uncertain = accepted || (error instanceof ProviderSendError && error.uncertain);
    const message = error instanceof Error ? error.message.slice(0,250) : "Pengiriman gagal.";
    // Don't persist SQL/blob diagnostics: they may include private storage URLs.
    const safeError = error instanceof ProviderSendError || /^([A-Z_]+ belum dikonfigurasi\.|.* belum diaktifkan oleh penyelenggara\.)$/.test(message)
      ? message : uncertain ? "Provider acceptance unknown; reconcile before resending" : "Persiapan pengiriman gagal.";
    await db()`UPDATE delivery_jobs SET status=${uncertain ? "UNKNOWN" : "FAILED"},last_error=${safeError},
      next_attempt_at=now()+(least(attempts,5)*interval '5 minutes'),attempt_lease=NULL,updated_at=now()
      WHERE id=${job.id} AND status='PROCESSING' AND attempt_lease=${job.attempt_lease}`;
    return false;
  }
}

function appOrigin() {
  const url = new URL(process.env.NEXT_PUBLIC_APP_URL || "https://symphonyoffaith.vercel.app");
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid delivery origin");
  return url.origin;
}

async function prepareMessage(job: DeliveryJob, isOtp: boolean): Promise<{
  template: string; variables: string[]; subject: string; html: string; attachments?: Attachment[];
}> {
  if (isOtp) return {
    template: "symphony_otp", variables: [job.payload.code!, "5"], subject: "Kode akses Symphony of Faith",
    html: `<p>Kode verifikasi Anda: <strong>${escapeHtml(job.payload.code!)}</strong>. Berlaku 5 menit sejak diminta.</p>`,
  };
  const origin = appOrigin();
  if (job.donation_id) {
    const [donation] = await db()<DonationReceipt[]>`SELECT id,amount,verified_at FROM donations WHERE id=${job.donation_id}
      AND is_demo=false AND status='VERIFIED' AND verified_at IS NOT NULL`;
    if (!donation) throw new Error("Donation no longer verified");
    const token = await createDonationReceiptToken(donation.id);
    const url = `${origin}/api/donations/${donation.id}/receipt?token=${encodeURIComponent(token)}`;
    const amount = `Rp${Number(donation.amount).toLocaleString("id-ID")}`;
    return {
      template: "symphony_donation", variables: [amount, url], subject: "Bukti donasi Symphony of Faith",
      html: `<p>Terima kasih. Panitia telah memverifikasi donasi Anda sebesar ${amount}.</p><p><a href="${escapeHtml(url)}">Unduh bukti donasi</a> (berlaku 7 hari).</p>`,
      attachments: job.channel === "EMAIL" ? [{ name: "Bukti-donasi-Symphony-of-Faith.pdf", content: (await renderDonationReceipt(donation)).toString("base64") }] : undefined,
    };
  }
  const [order] = await db()`SELECT id,buyer_name FROM orders WHERE id=${job.order_id} AND status='CONFIRMED' AND is_demo=false`;
  if (!order) throw new Error("Order no longer confirmed");
  const [tickets, stream] = await Promise.all([
    db()`SELECT t.id,t.file_key,coalesce(t.original_name,c.name || '-' || t.id || '.pdf') AS name FROM ticket_inventory t
      JOIN ticket_allocations a ON a.ticket_id=t.id JOIN order_items i ON i.id=a.item_id JOIN ticket_classes c ON c.id=i.class_id
      WHERE i.order_id=${order.id} AND t.status='SOLD' AND t.is_demo=false ORDER BY t.id`,
    db()`SELECT 1 FROM stream_entitlements WHERE order_id=${order.id} AND active=true LIMIT 1`,
  ]);
  const streamUrl = stream.length ? `${origin}/livestream` : "";
  const reference = String(order.id).slice(0,8).toUpperCase();
  if (!tickets.length && streamUrl) return {
    template: "symphony_livestream", variables: [reference, streamUrl], subject: "Akses livestream Symphony of Faith",
    html: `<p>Halo ${escapeHtml(order.buyer_name || "")}, tiket livestream Anda telah aktif.</p><p><a href="${escapeHtml(streamUrl)}">Buka livestream</a> dan masuk dengan email pembelian.</p>`,
  };
  if (!tickets.length) throw new Error("Order has no active entitlement or tickets");
  const token = await createTicketDownloadToken(order.id, undefined, 1440);
  const ticketUrl = `${origin}/tickets/delivery/${order.id}?token=${encodeURIComponent(token)}`;
  const attachments: Attachment[] = [];
  if (job.channel === "EMAIL") {
    let totalBytes = 0;
    for (const ticket of tickets) {
      try {
        const blob = await get(ticket.file_key, {access:"private"});
        if (!blob?.stream || totalBytes + blob.blob.size > 7_000_000) break;
        const bytes = Buffer.from(await new Response(blob.stream).arrayBuffer());
        totalBytes += bytes.length;
        if (totalBytes > 7_000_000) break;
        attachments.push({ name: ticket.name, content: bytes.toString("base64") });
      } catch { break; } // Every PDF remains available through the private link.
    }
  }
  const resend = job.kind === "TICKET_RESEND";
  return {
    template: resend ? "symphony_ticket_resend" : "symphony_order_delivery", variables: resend ? [reference, ticketUrl] : [reference, ticketUrl, streamUrl || "-"],
    subject: resend ? "Klaim tiket Symphony of Faith" : "Pembayaran terverifikasi · Symphony of Faith",
    html: `<p>Halo ${escapeHtml(order.buyer_name || "")}, ${resend ? "tiket Anda siap diunduh kembali." : "pembayaran Anda telah terverifikasi."} Nomor pesanan: <strong>${reference}</strong>.</p><p><a href="${escapeHtml(ticketUrl)}">Unduh tiket PDF</a> (berlaku 24 jam).</p>${streamUrl ? `<p><a href="${escapeHtml(streamUrl)}">Buka livestream</a> dan masuk dengan email pembelian.</p>` : ""}`,
    attachments,
  };
}
