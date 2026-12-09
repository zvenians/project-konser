import "server-only";
import { randomInt } from "node:crypto";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { z } from "zod";
import { db } from "@/lib/db";
import { reserveBrevoAttempt } from "@/lib/brevo-quota";
import { createProviderRegistry, ProviderSendError } from "@/lib/providers";
import { emailLayout } from "@/lib/delivery-worker";
import { diagnosticInput, diagnosticMessage, type DiagnosticInput } from "@/lib/diagnostic-policy";
import { readDeliveryEvents, recordDeliveryEvent } from "@/lib/delivery-events";

export function deliveryDiagnosticsEnabled(channel: "EMAIL" | "WHATSAPP" = "EMAIL") {
  return process.env.VERCEL_ENV === "production" && process.env.DEMO_MODE !== "true"
    && process.env.DELIVERY_TEST_ENABLED === "true" && (channel === "EMAIL"
      ? z.email().safeParse(process.env.DELIVERY_TEST_EMAIL).success
      : /^628\d{7,12}$/.test(process.env.DELIVERY_TEST_WHATSAPP || ""));
}

export async function runEmailDiagnostic(input: Omit<DiagnosticInput, "diagnostic"> & { diagnostic?: DiagnosticInput["diagnostic"] }) {
  const channel = input.diagnostic || "EMAIL";
  if (!deliveryDiagnosticsEnabled(channel)) return Response.json({ error: "disabled" }, { status: 403 });
  const checked = diagnosticInput.safeParse({ ...input, diagnostic: channel });
  if (!checked.success) return Response.json({ error: "unsupported test" }, { status: 400 });
  const claimed = await db().begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('sof-delivery-diagnostics'))`;
    const [existing] = await tx`SELECT id,kind,channel,status,provider_reference,last_error FROM delivery_diagnostics WHERE id=${input.id}`;
    if (existing) return { send: false, row: existing.kind === input.kind && existing.channel === channel ? existing : null };
    const extended = !["OTP", "PDF"].includes(input.kind);
    const [usage] = await tx`SELECT count(*)::integer AS total FROM delivery_diagnostics WHERE channel=${channel}
      AND (CASE WHEN ${extended} THEN kind=${input.kind} ELSE kind IN ('OTP','PDF') END) AND created_at>now()-interval '24 hours'`;
    if (usage.total >= (extended ? 1 : 4)) return { send: false, row: null };
    const retryAt = channel === "EMAIL" ? await reserveBrevoAttempt(tx, input.id, input.kind === "OTP") : null;
    if (retryAt) return { send: false, row: null };
    const [row] = await tx`INSERT INTO delivery_diagnostics(id,kind,channel,status) VALUES (${input.id},${input.kind},${channel},'PROCESSING')
      RETURNING id,kind,status,provider_reference,last_error`;
    await tx`INSERT INTO audit_logs(action,resource_id,details)
      VALUES ('DELIVERY_DIAGNOSTIC_STARTED',${input.id},jsonb_build_object('kind',${input.kind}::text,'channel',${channel}::text))`;
    return { send: true, row };
  });
  if (!claimed.row) return Response.json({ error: "diagnostic quota reached" }, { status: 429 });
  if (!claimed.send) return Response.json(claimed.row);

  try {
    const otp = input.kind === "OTP" || input.kind === "CLAIM_OTP";
    const subject = otp ? "Uji pengiriman kode · Symphony of Faith" : "Uji pengiriman PDF · Symphony of Faith";
    const code = String(randomInt(100000,1000000));
    const origin = new URL(process.env.NEXT_PUBLIC_APP_URL || "https://symphonyoffaith.online").origin;
    if (!origin.startsWith("https://")) throw new Error("Invalid origin");
    const content = otp
      ? `<p>Uji koneksi email panitia Symphony of Faith.</p><p>Kode uji <strong>${code}</strong>.</p><p>Kode ini hanya untuk memeriksa pengiriman email. Kode ini tidak memberikan akses ke pesanan atau livestream.</p>`
      : `<p>Uji koneksi email panitia Symphony of Faith. Terlampir PDF uji pengiriman.</p><p><a href="${origin}/claim-ticket">Halaman klaim tiket</a> · <a href="${origin}/livestream">Halaman livestream</a></p><p>Pesan ini tidak menerbitkan tiket atau mengaktifkan akses.</p>`;
    const attachments = [];
    if (!otp) {
      const pdf = await PDFDocument.create();
      const font = await pdf.embedFont(StandardFonts.HelveticaBold);
      const page = pdf.addPage([595,420]);
      page.drawText("SYMPHONY OF FAITH", { x: 40,y: 345,size: 22,font,color: rgb(0.545,0,0) });
      page.drawText("EMAIL DELIVERY TEST", { x: 40,y: 270,size: 20,font });
      page.drawText("NOT VALID FOR ENTRY", { x: 40,y: 215,size: 20,font });
      page.drawText(input.id, { x: 40,y: 140,size: 12 });
      attachments.push({ name: "Symphony-of-Faith-Delivery-Test.pdf", content: Buffer.from(await pdf.save()).toString("base64") });
    }
    const providers = createProviderRegistry({ ...process.env, REAL_TRANSACTIONS_ENABLED: "true", EMAIL_PROVIDER: "brevo", ...(input.kind === "CALLBACK" ? { DIKONTAK_API_MODE: "structured" } : {}) });
    const result = channel === "WHATSAPP"
      ? await providers.notification.sendTemplate({
        recipient: process.env.DELIVERY_TEST_WHATSAPP!, reference: input.id,
        ...diagnosticMessage(checked.data, origin, code),
      })
      : await providers.email.send({
      recipient: process.env.DELIVERY_TEST_EMAIL!, reference: input.id, subject, html: emailLayout(subject,content),
      attachments: otp ? undefined : attachments,
    });
    await db()`UPDATE delivery_diagnostics SET status=CASE WHEN status='PROCESSING' THEN 'SENT' ELSE status END,
      provider_reference=coalesce(provider_reference,${result.reference}),updated_at=now() WHERE id=${input.id}`;
    for (const event of await readDeliveryEvents(channel === "EMAIL" ? "brevo" : "dikontak",channel,result.reference)) {
      if (event.status !== "SENT") await applyDiagnosticEmailEvent(event.reference,event.dispatchKey,event.status,channel);
    }
  } catch (error) {
    const status = error instanceof ProviderSendError && !error.uncertain ? "FAILED" : "UNKNOWN";
    await db()`UPDATE delivery_diagnostics SET status=${status},last_error=${error instanceof ProviderSendError ? error.message : "Diagnostic submission requires reconciliation"},
      updated_at=now() WHERE id=${input.id} AND status='PROCESSING'`;
  }
  const [row] = await db()`SELECT id,kind,status,provider_reference,last_error FROM delivery_diagnostics WHERE id=${input.id}`;
  return Response.json(row);
}

export async function applyDiagnosticEmailEvent(reference: string, dispatchKey: string | undefined, status: "DELIVERED" | "READ" | "FAILED", channel: "EMAIL" | "WHATSAPP" = "EMAIL") {
  await recordDeliveryEvent({provider: channel === "EMAIL" ? "brevo" : "dikontak",channel,status,reference,dispatchKey});
  await db()`UPDATE delivery_diagnostics SET status=${status},provider_reference=coalesce(provider_reference,${reference}),updated_at=now()
    WHERE channel=${channel} AND (provider_reference=${reference} OR (provider_reference IS NULL AND id=${dispatchKey || null}::uuid))
      AND (status IN ('PROCESSING','SENT','UNKNOWN') OR (status='FAILED' AND ${status} IN ('DELIVERED','READ')) OR (status='DELIVERED' AND ${status}='READ'))`;
}
