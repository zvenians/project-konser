import "server-only";
import { isUatMode } from "./uat-policy.ts";
import { uatProviderRegistry } from "./uat-provider-client.ts";

export type ProviderMode = "disabled" | "simulation" | "production";
export type StreamingProviderName = "simulation" | "youtube" | "cloudflare";
export type PlaybackAccess =
  | { provider: "simulation"; sampleUrl?: string }
  | { provider: "youtube"; videoId: string }
  | { provider: "cloudflare"; iframeUrl: string; expiresAt: string };
export interface PaymentProvider { mode: ProviderMode; createPayment(input: { orderId: string; amount: number; customer: { name: string; email: string; phone?: string } }): Promise<{ reference: string; redirectUrl?: string }> }
export interface NotificationProvider { mode: ProviderMode; sendTemplate(input: { recipient: string; template: string; variables: string[]; reference?: string }): Promise<{ reference: string }>; sendDocument(input: { recipient: string; url: string; filename: string; caption?: string }): Promise<{ reference: string }> }
export interface EmailProvider { mode: ProviderMode; send(input: { recipient: string; subject: string; html: string; text?: string; attachments?: Array<{ name: string; content: string }>; reference?: string }): Promise<{ reference: string }> }
export interface StreamingProvider { name: StreamingProviderName; connectionStatus(): Promise<"configured" | "not_configured" | "simulation">; createViewerAccess(input: { videoId?: string; expiresInSeconds?: number }): Promise<PlaybackAccess> }

type ProviderEnvironment = Record<string, string | undefined>;
export function realTransactionsEnabled(env: ProviderEnvironment = process.env) {
  return isUatMode(env) || (env.REAL_TRANSACTIONS_ENABLED === "true" && env.VERCEL_ENV === "production" && env.DEMO_MODE !== "true");
}
const disabled = (name: string): never => { throw new Error(`${name} belum diaktifkan oleh penyelenggara.`); };
function required(env: ProviderEnvironment, key: string) { const value = env[key]?.trim(); if (!value) throw new Error(`${key} belum dikonfigurasi.`); return value; }
function messageReference(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 500;
}

const dikontakTemplates: Readonly<Record<string, string>> = {
  symphony_otp: "DIKONTAK_TEMPLATE_OTP",
  symphony_order_delivery: "DIKONTAK_TEMPLATE_ORDER",
  symphony_ticket_resend: "DIKONTAK_TEMPLATE_RESEND",
  symphony_livestream: "DIKONTAK_TEMPLATE_LIVESTREAM",
  symphony_donation: "DIKONTAK_TEMPLATE_DONATION",
};

export class ProviderSendError extends Error {
  constructor(provider: string, status?: number, code?: string) {
    const reason = code && /^[a-z][a-z0-9_]{1,79}$/.test(code) ? ` [${code}]` : "";
    super(status ? `${provider} tidak mengonfirmasi pengiriman (HTTP ${status}).${reason}` : `${provider} tidak memberi konfirmasi pengiriman.${reason}`);
    this.uncertain = !status || status === 408 || status === 409 || status >= 500 || status < 400;
  }
  readonly uncertain: boolean;
}

async function sendRequest(transport: typeof fetch, url: string, init: RequestInit, provider: string) {
  return transport(url, { ...init, redirect: "error" }).catch(() => { throw new ProviderSendError(provider); });
}

export function createStreamingProvider(name: StreamingProviderName, env: ProviderEnvironment = process.env): StreamingProvider {
  if (name === "simulation") return {
    name,
    async connectionStatus() { return "simulation"; },
    async createViewerAccess() { return { provider: "simulation", sampleUrl: env.STREAM_SIMULATION_URL }; },
  };
  if (name === "youtube") return {
    name,
    async connectionStatus() { return env.YOUTUBE_LIVE_VIDEO_ID || env.YOUTUBE_LIVE_URL ? "configured" : "not_configured"; },
    async createViewerAccess(input) {
      const source = input.videoId || env.YOUTUBE_LIVE_VIDEO_ID || env.YOUTUBE_LIVE_URL;
      if (!source) throw new Error("Video YouTube Live belum dikonfigurasi.");
      const match = source.match(/(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:watch\?v=|embed\/|live\/))([A-Za-z0-9_-]{11})/) || source.match(/^([A-Za-z0-9_-]{11})$/);
      if (!match) throw new Error("URL atau ID YouTube tidak valid.");
      return { provider: "youtube", videoId: match[1] };
    },
  };
  return {
    name,
    async connectionStatus() { return env.CLOUDFLARE_STREAM_ACCOUNT_ID && env.CLOUDFLARE_STREAM_API_TOKEN && env.CLOUDFLARE_STREAM_CUSTOMER_CODE ? "configured" : "not_configured"; },
    async createViewerAccess(input) {
      const account = required(env, "CLOUDFLARE_STREAM_ACCOUNT_ID");
      const token = required(env, "CLOUDFLARE_STREAM_API_TOKEN");
      const customerCode = required(env, "CLOUDFLARE_STREAM_CUSTOMER_CODE");
      const videoId = input.videoId || required(env, "CLOUDFLARE_STREAM_VIDEO_UID");
      const expiresAt = new Date(Date.now() + Math.min(900, Math.max(60, input.expiresInSeconds ?? 300)) * 1000);
      const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/stream/${videoId}/token`, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ exp: Math.floor(expiresAt.getTime() / 1000), downloadable: false }), signal: AbortSignal.timeout(10_000),
      });
      const payload = await response.json() as { success?: boolean; result?: { token?: string } };
      if (!response.ok || !payload.success || !payload.result?.token) throw new Error(`Cloudflare Stream token gagal (${response.status}).`);
      return { provider: "cloudflare", iframeUrl: `https://customer-${customerCode}.cloudflarestream.com/${payload.result.token}/iframe`, expiresAt: expiresAt.toISOString() };
    },
  };
}

export function createProviderRegistry(env: ProviderEnvironment = process.env, transport: typeof fetch = fetch) {
  if (isUatMode(env)) return uatProviderRegistry(env, transport);
  const enabled = realTransactionsEnabled(env);
  const notificationProvider = env.NOTIFICATION_PROVIDER?.trim().toLowerCase() || "disabled";
  const emailProvider = env.EMAIL_PROVIDER?.trim().toLowerCase() || "brevo";
  return {
    payment: { mode: enabled ? "production" : "disabled", async createPayment(input) {
      if (!enabled) return disabled("Midtrans");
      const key = required(env, "MIDTRANS_SERVER_KEY");
      const base = env.MIDTRANS_IS_PRODUCTION === "true" ? "https://app.midtrans.com" : "https://app.sandbox.midtrans.com";
      const origin = env.NEXT_PUBLIC_APP_URL || "https://symphonyoffaith.online";
      const response = await fetch(`${base}/snap/v1/transactions`, { method: "POST", headers: { Authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}`, "Content-Type": "application/json" }, body: JSON.stringify({ transaction_details: { order_id: input.orderId, gross_amount: input.amount }, customer_details: input.customer, callbacks: { finish: `${origin}/orders/${input.orderId}` } }), signal: AbortSignal.timeout(10_000) });
      const payload = await response.json() as { token?: string; redirect_url?: string };
      if (!response.ok || !payload.token) throw new Error(`Midtrans menolak transaksi (${response.status}).`);
      return { reference: payload.token, redirectUrl: payload.redirect_url };
    }} satisfies PaymentProvider,
    notification: { mode: enabled ? "production" : "disabled", async sendTemplate(input) {
      if (!enabled) return disabled("WhatsApp Business API");
      if (notificationProvider === "dikontak") {
        const base = required(env, "DIKONTAK_API_BASE_URL");
        const token = required(env, "DIKONTAK_API_TOKEN");
        const templateKey = dikontakTemplates[input.template];
        if (!templateKey) throw new Error("Template Dikontak tidak dikenal.");
        const template = required(env, templateKey);
        const selector = /^[a-z][a-z0-9_]*$/.test(template) ? { name: template, language: "id" } : { id: template };
        const variables = input.template === "symphony_otp" ? input.variables.slice(0, 1) : input.variables;
        const otp = input.template === "symphony_otp";
        if (otp && !/^\d{6}$/.test(variables[0] || "")) throw new Error("Kode OTP harus enam digit.");
        if (base !== "https://dikontak.com/api/v3") throw new Error("Base URL Dikontak harus endpoint resmi.");
        const shared = (otp && env.DIKONTAK_OTP_API_MODE ? env.DIKONTAK_OTP_API_MODE : env.DIKONTAK_API_MODE) === "shared";
        if (shared && !/^(?:\d{1,64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(template)) throw new Error("WABA Shared memerlukan ID template yang disetujui.");
        const flatVariables = otp && env.DIKONTAK_OTP_CODE_LOCATION === "body_and_button"
          ? [variables[0], variables[0]] : variables;
        const response = await sendRequest(transport, base + (shared ? "/waba-shared/message" : "/waba/template"), {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify(shared ? { template_id: template, phone: input.recipient.replace(/^\+/, ""), variables: flatVariables }
            : { reference_id: input.reference, to: input.recipient.replace(/^\+/, ""), template: selector,
            ...(otp && env.DIKONTAK_OTP_CODE_LOCATION === "button"
              ? { buttons: [{ index: 0, type: "otp", code: variables[0] }] } : { body: { variables } }) }),
          signal: AbortSignal.timeout(15000),
        }, "Dikontak");
        const payload = await response.json().catch(() => null) as { status?: boolean; message_id?: unknown; error?: { code?: string; message?: string }; data?: { message_id?: unknown } } | null;
        const reference = shared ? payload?.message_id : payload?.data?.message_id;
        if (!response.ok || payload?.status !== true || typeof reference !== "string" || !reference.trim() || reference.length > 250) {
          const error = new ProviderSendError("Dikontak", response.status, payload?.error?.code);
          const counts = /^body\.variables expects (\d{1,2}) value\(s\), got (\d{1,2})\.$/.exec(payload?.error?.message || "");
          if (counts) error.message += ` Expected ${counts[1]} variables, received ${counts[2]}.`;
          throw error;
        }
        return { reference };
      }
      if (notificationProvider !== "meta") return disabled("Provider WhatsApp");
      const token = required(env, "WHATSAPP_ACCESS_TOKEN"), phone = required(env, "WHATSAPP_PHONE_NUMBER_ID"), version = env.WHATSAPP_GRAPH_VERSION ?? "v21.0";
      const response = await sendRequest(transport, `https://graph.facebook.com/${version}/${phone}/messages`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ messaging_product: "whatsapp", to: input.recipient, type: "template", template: { name: input.template, language: { code: "id" }, components: input.variables.length ? [{ type: "body", parameters: input.variables.map((text) => ({ type: "text", text })) }] : [] } }), signal: AbortSignal.timeout(10_000) }, "WhatsApp");
      const payload = await response.json().catch(() => null) as { messages?: Array<{ id?: string }> } | null;
      const reference = payload?.messages?.[0]?.id;
      if (!response.ok || !messageReference(reference)) throw new ProviderSendError("WhatsApp", response.status);
      return { reference };
    }, async sendDocument(input) {
      if (!enabled) return disabled("WhatsApp Business API");
      if (notificationProvider === "dikontak") {
        required(env, "DIKONTAK_API_BASE_URL");
        required(env, "DIKONTAK_API_TOKEN");
        return disabled("Dikontak WABA Shared: kontrak dokumen resmi belum dikonfigurasi");
      }
      if (notificationProvider !== "meta") return disabled("Provider WhatsApp");
      const token = required(env, "WHATSAPP_ACCESS_TOKEN"), phone = required(env, "WHATSAPP_PHONE_NUMBER_ID"), version = env.WHATSAPP_GRAPH_VERSION ?? "v21.0";
      const response = await fetch(`https://graph.facebook.com/${version}/${phone}/messages`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ messaging_product: "whatsapp", to: input.recipient, type: "document", document: { link: input.url, filename: input.filename, caption: input.caption } }), signal: AbortSignal.timeout(10_000) });
      const payload = await response.json() as { messages?: Array<{ id?: string }> }; const reference = payload.messages?.[0]?.id;
      if (!response.ok || !reference) throw new Error(`WhatsApp menolak dokumen (${response.status}).`); return { reference };
    }} satisfies NotificationProvider,
    email: { mode: enabled ? "production" : "disabled", async send(input) {
      if (!enabled) return disabled("Provider email");
      if (emailProvider === "resend") {
        const apiKey = required(env, "RESEND_API_KEY");
        const from = required(env, "RESEND_FROM");
        const response = await sendRequest(transport, "https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", ...(input.reference ? { "Idempotency-Key": input.reference } : {}) }, body: JSON.stringify({ from, to: [input.recipient], subject: input.subject, html: input.html, text: input.text, attachments: input.attachments?.map(item => ({ filename: item.name, content: item.content })) }), signal: AbortSignal.timeout(15_000) }, "Resend");
        const payload = await response.json().catch(() => ({})) as { id?: string };
        if (!response.ok || !messageReference(payload.id)) throw new ProviderSendError("Resend", response.status);
        return { reference: payload.id };
      }
      if (emailProvider !== "brevo") return disabled("Provider email");
      const apiKey = required(env, "BREVO_API_KEY");
      const senderEmail = required(env, "BREVO_SENDER_EMAIL");
      const senderName = env.BREVO_SENDER_NAME || "Symphony of Faith";
      const response = await sendRequest(transport, "https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { "api-key": apiKey, "Content-Type": "application/json", accept: "application/json" }, body: JSON.stringify({ sender: { email: senderEmail, name: senderName }, to: [{ email: input.recipient }], subject: input.subject, htmlContent: input.html, textContent: input.text, headers: input.reference ? { IdempotencyKey: input.reference } : undefined, tags: input.reference ? [`sof-${input.reference}`] : undefined, attachment: input.attachments?.length ? input.attachments.map(item => ({ name: item.name, content: item.content })) : undefined }), signal: AbortSignal.timeout(15_000) }, "Brevo");
      const payload = await response.json().catch(() => ({})) as { messageId?: string };
      if (!response.ok || !messageReference(payload.messageId)) throw new ProviderSendError("Brevo", response.status);
      return { reference: payload.messageId };
    }} satisfies EmailProvider,
  };
}

export const productionProviders = createProviderRegistry();
