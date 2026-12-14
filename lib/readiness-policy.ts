export const readinessChecks = {
  qris_workflow: ["Pembayaran QRIS", "Production QRIS workflow"],
  venue_pdf_download: [
    "PDF privat dan QR asli",
    "Private PDFs and original QR",
  ],
  email_fulfillment: [
    "Pengiriman email pesanan nyata",
    "Real order email delivery",
  ],
  whatsapp_fulfillment: [
    "Pengiriman WhatsApp dan rekonsiliasi status",
    "WhatsApp delivery and status reconciliation",
  ],
  recovery: [
    "Pengiriman ulang dan pengecekan status",
    "Recovery and reconciliation",
  ],
  privacy: ["Hak akses dan privasi", "Access control and privacy"],
  livestream_sales_approval: [
    "Persetujuan panitia untuk prapenjualan livestream",
    "Organizer approval for livestream presales",
  ],
  livestream_access: [
    "Kode akses email dan hak menonton",
    "Email access code and viewing entitlement",
  ],
  livestream_capacity: ["Uji 1.000 penonton", "1,000-viewer load"],
  livestream_playback_3h: [
    "Uji siaran langsung selama tiga jam",
    "Three-hour real playback",
  ],
} as const;
export type SaleMode = "VENUE" | "LIVESTREAM" | "DONATION";
export const READINESS_WARNING_DAYS = 7;
export function readinessValidityDays(
  value: unknown = process.env.READINESS_VALID_DAYS,
) {
  const days = value === undefined || value === "" ? 30 : Number(value);
  if (!Number.isInteger(days) || days < 1 || days > 90)
    throw new Error("Readiness validity must be 1–90 days");
  return days;
}
export function readinessReviewState(
  check: { verified: boolean; expires_at: Date | string | null },
  now = Date.now(),
) {
  const expires = check.expires_at ? new Date(check.expires_at).getTime() : NaN;
  if (!check.verified || !Number.isFinite(expires)) return "pending";
  if (expires <= now) return "expired";
  return expires - now <= READINESS_WARNING_DAYS * 86_400_000
    ? "expiring"
    : "verified";
}
export type ReadinessPurpose = "sales" | "playback";
export function requiredReadiness(
  mode: SaleMode,
  purpose: ReadinessPurpose = "sales",
) {
  const common = [
    "qris_workflow",
    "email_fulfillment",
    "whatsapp_fulfillment",
    "recovery",
    "privacy",
  ];
  if (mode === "LIVESTREAM")
    return purpose === "playback"
      ? [
          "privacy",
          "livestream_access",
          "livestream_capacity",
          "livestream_playback_3h",
        ]
      : [...common, "livestream_access", "livestream_sales_approval"];
  return mode === "VENUE" ? [...common, "venue_pdf_download"] : common;
}
export function readinessMissing(
  mode: SaleMode,
  checks: Array<{
    key: string;
    verified: boolean;
    expires_at: Date | string | null;
  }>,
  now = Date.now(),
  purpose: ReadinessPurpose = "sales",
) {
  return requiredReadiness(mode, purpose).filter(
    (key) =>
      !checks.some(
        (item) =>
          item.key === key &&
          item.verified &&
          item.expires_at &&
          new Date(item.expires_at).getTime() > now,
      ),
  );
}
