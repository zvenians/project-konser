export function paymentProofError(value: unknown, en: boolean) {
  const messages: Record<string, [string, string]> = {
    REVIEW_REQUIRED: [
      "Bukti ditolak tiga kali. Hubungi panitia di 0823-7921-9493.",
      "Three proofs were declined. Contact the organizer at +62 823 7921 9493.",
    ],
    INVALID_PROOF: [
      "Pilih JPG, PNG, atau WebP maksimal 4 MB. Ubah HEIC ke JPG dulu.",
      "Choose a JPG, PNG, or WebP file up to 4 MB. Convert HEIC to JPG first.",
    ],
    STORAGE_UNAVAILABLE: [
      "Unggah sementara tidak tersedia. Silakan coba lagi.",
      "Uploads are temporarily unavailable. Please try again.",
    ],
    PAYMENT_UNAVAILABLE: [
      "Status pembayaran berubah atau sudah kedaluwarsa. Muat ulang halaman.",
      "The payment status changed or expired. Reload this page.",
    ],
    REQUEST_FAILED: [
      "Bukti belum terkirim. Silakan coba lagi.",
      "Your proof was not submitted. Please try again.",
    ],
  };
  return typeof value === "string" && Object.hasOwn(messages, value)
    ? messages[value][en ? 1 : 0]
    : "";
}
