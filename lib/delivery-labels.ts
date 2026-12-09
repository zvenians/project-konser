const statuses: Record<string, readonly [string, string]> = {
  PENDING: ["Dalam antrean", "Queued"],
  PROCESSING: ["Sedang diproses", "Processing"],
  SENT: ["Diterima penyedia", "Accepted by provider"],
  DELIVERED: ["Terkirim", "Delivered"],
  READ: ["Dibaca", "Read"],
  FAILED: ["Gagal", "Failed"],
  UNKNOWN: ["Perlu rekonsiliasi", "Needs reconciliation"],
  SIMULATED: ["Simulasi", "Simulated"],
};

export function deliveryStatus(status: string, locale: "id" | "en") {
  return statuses[status]?.[locale === "id" ? 0 : 1] ?? status;
}
