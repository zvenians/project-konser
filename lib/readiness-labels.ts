import { readinessChecks } from "./readiness-policy.ts";
const extra: Record<string, readonly [string, string]> = {
  stream_secret: [
    "Kunci kode menonton belum siap. Hubungi pengelola situs.",
    "Ask the site manager to configure the viewing code key.",
  ],
  sales_readiness: [
    "Verifikasi penjualan belum lengkap atau kedaluwarsa",
    "Sales verification is incomplete or expired",
  ],
  sales_closed: ["Penjualan paket belum dibuka", "Package sales are closed"],
  pdf_category_missing: [
    "Kategori PDF belum ditetapkan panitia",
    "Organizer has not assigned a PDF category",
  ],
  pdf_units_missing: [
    "Jumlah PDF per pembelian belum dikonfirmasi",
    "PDF quantity per purchase is not confirmed",
  ],
  venue_admission_unconfirmed: [
    "Hak masuk venue belum dikonfirmasi",
    "Venue admission rights are not confirmed",
  ],
  stock_empty: [
    "Stok PDF bersama tidak mencukupi",
    "Insufficient shared PDF stock",
  ],
  purchase_limit_reached: [
    "Batas penjualan paket telah tercapai",
    "Package purchase limit has been reached",
  ],
  real_transactions_disabled: [
    "Transaksi belum diaktifkan",
    "Transactions are disabled",
  ],
  static_qris: [
    "Konfigurasi pembayaran QRIS belum siap",
    "QRIS payment configuration is incomplete",
  ],
  email_configuration: [
    "Konfigurasi email belum lengkap",
    "Email configuration is incomplete",
  ],
  whatsapp_configuration: [
    "Konfigurasi WhatsApp belum lengkap",
    "WhatsApp configuration is incomplete",
  ],
  private_storage: [
    "Penyimpanan privat belum siap",
    "Private storage is not configured",
  ],
  storage_migration: [
    "Masih ada file aktif di penyimpanan lama",
    "Active files remain in legacy storage",
  ],
  inventory_reconciliation: [
    "Rekonsiliasi 985 PDF resmi belum sesuai",
    "The 985 official PDFs have not reconciled",
  ],
  streaming_configuration: [
    "Sumber video belum dikonfigurasi",
    "Video source is not configured",
  ],
  livestream_email_capacity: [
    "Kuota email belum memenuhi kebutuhan kirim ulang kode untuk 1.000 penonton per 24 jam",
    "Email quota cannot serve 1,000 code requests within 24 hours",
  ],
  uat_delivery_configuration: [
    "Relay pengiriman UAT belum siap",
    "UAT delivery relay is not configured",
  ],
};
export function readinessLabel(key: string, locale: "id" | "en") {
  const labels: Record<string, readonly [string, string]> = {
    ...readinessChecks,
    ...extra,
  };
  return (
    labels[key]?.[locale === "en" ? 1 : 0] ??
    (locale === "en"
      ? "Review service configuration"
      : "Periksa konfigurasi layanan")
  );
}
