"use client";

import { useActionState, useState } from "react";
import { reviewQrisPayment } from "@/app/actions";

const messages: Record<string, [string, string]> = {
  INVALID_AMOUNT: [
    "Masukkan nominal rupiah yang tercatat di riwayat merchant.",
    "Enter the amount recorded in your merchant history.",
  ],
  INVALID_REFERENCE: [
    "Masukkan referensi QRIS yang valid.",
    "Enter a valid QRIS reference.",
  ],
  INVALID_TIME: [
    "Masukkan tanggal dan jam transaksi merchant yang valid (WIB).",
    "Enter a valid merchant transaction date and time (WIB).",
  ],
  LATE_PAYMENT: [
    "Pembayaran melewati batas pesanan. Catat kasus pembayaran terlambat dan minta rekonsiliasi Finance.",
    "Payment was made after the order deadline. Record a late-payment case for Finance reconciliation.",
  ],
  UNCONFIRMED: [
    "Cocokkan transaksi dengan riwayat merchant terlebih dahulu.",
    "Match the payment against your merchant history first.",
  ],
  INVALID_REASON: [
    "Tulis alasan penolakan sepanjang 8–500 karakter.",
    "Enter an 8–500 character rejection reason.",
  ],
  AMOUNT_MISMATCH: [
    "Nominal diterima tidak sama dengan tagihan. Pembayaran belum disetujui.",
    "The received amount does not match the bill. Payment was not approved.",
  ],
  ALREADY_REVIEWED: [
    "Status atau bukti telah berubah. Muat ulang sebelum melanjutkan.",
    "The status or proof has changed. Reload the page before continuing.",
  ],
  DUPLICATE_REFERENCE: [
    "Referensi QRIS sudah digunakan untuk transaksi lain.",
    "This QRIS reference is already used for another transaction.",
  ],
  STOCK_CONFLICT: [
    "Alokasi stok tidak cocok. Periksa inventaris sebelum menyetujui.",
    "Ticket allocations do not match. Check inventory before approval.",
  ],
  INVALID_REVIEW: [
    "Verifikasi tidak dapat disimpan. Muat ulang dan coba lagi.",
    "The review could not be saved. Reload the page and try again.",
  ],
};

export function PaymentReviewActions({
  sourceId,
  sourceType = "ORDER",
  total,
  proofUrl,
  proofId = proofUrl.split("/").at(-1),
  locale = "id",
  returnFilters = "",
  reviewable = true,
}: {
  sourceId: string;
  sourceType?: "ORDER" | "DONATION";
  total: number;
  proofUrl: string;
  proofId?: string;
  locale?: "id" | "en";
  returnFilters?: string;
  reviewable?: boolean;
}) {
  const [state, action, pending] = useActionState(reviewQrisPayment, "");
  const [zoom, setZoom] = useState(false);
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [paidAt, setPaidAt] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [reason, setReason] = useState("");
  const en = locale === "en";
  const error = messages[state]?.[en ? 1 : 0];
  const expected = new Intl.NumberFormat(en ? "en-ID" : "id-ID", {
    style: "currency",
    currency: "IDR",
    maximumFractionDigits: 0,
  }).format(total);
  const fields = (
    <>
      <input type="hidden" name="sourceType" value={sourceType} />
      <input type="hidden" name="sourceId" value={sourceId} />
      <input type="hidden" name="proofId" value={proofId} />
      <input type="hidden" name="returnFilters" value={returnFilters} />
    </>
  );

  return (
    <section className="panel qris-review-panel">
      <h2>{en ? "Payment proof" : "Bukti pembayaran"}</h2>
      <div className="qris-proof-preview">
        <button
          type="button"
          className="secondary-button"
          aria-pressed={zoom}
          onClick={() => setZoom(!zoom)}
        >
          {zoom ? (en ? "Zoom out" : "Perkecil") : en ? "Zoom in" : "Perbesar"}
        </button>
        {/* The same-origin finance-only endpoint uses session cookies and must not use the image optimizer. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          className={zoom ? "is-zoomed" : undefined}
          src={proofUrl}
          alt={
            en
              ? "Payment proof uploaded by the customer"
              : "Bukti pembayaran yang diunggah pembeli"
          }
        />
      </div>
      {reviewable && (
        <>
          {error && <p role="alert">{error}</p>}
          <h2>{en ? "Verify QRIS payment" : "Verifikasi pembayaran QRIS"}</h2>
          <p>
            {en ? "Expected amount" : "Nominal tagihan"}:{" "}
            <strong>{expected}</strong>.{" "}
            {en
              ? "Fill in the payment details from your merchant history, not just from the screenshot."
              : "Isi rincian dari riwayat merchant, bukan hanya dari gambar bukti."}
          </p>
          <form action={action} className="qris-review-form">
            {fields}
            <input type="hidden" name="decision" value="approve" />
            <label>
              {en ? "Amount received (IDR)" : "Nominal diterima (rupiah)"}
              <input
                required
                name="receivedAmount"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                type="text"
                inputMode="numeric"
                pattern="[1-9][0-9]{0,11}"
                maxLength={12}
              />
            </label>
            <label>
              {en ? "QRIS transaction reference" : "Referensi transaksi QRIS"}
              <input
                required
                name="qrisReference"
                value={reference}
                onChange={(event) => setReference(event.target.value)}
                minLength={4}
                maxLength={100}
                autoCapitalize="off"
                spellCheck={false}
              />
            </label>
            <label>
              {en
                ? "Merchant transaction date and time (WIB)"
                : "Tanggal dan jam transaksi merchant (WIB)"}
              <input
                required
                name="merchantPaidAt"
                value={paidAt}
                onChange={(event) => setPaidAt(event.target.value)}
                type="datetime-local"
              />
            </label>
            <label className="check">
              <input
                required
                type="checkbox"
                name="merchantConfirmed"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
              />
              {en
                ? "I matched the payment against merchant history."
                : "Saya sudah mencocokkan pembayaran dengan riwayat merchant."}
            </label>
            <button type="submit" disabled={pending}>
              {en ? "Approve payment" : "Setujui pembayaran"}
            </button>
          </form>
          <details>
            <summary>
              {en ? "Reject payment proof" : "Tolak bukti pembayaran"}
            </summary>
            <form
              action={action}
              className="qris-review-form reject-payment-form"
            >
              {fields}
              <input type="hidden" name="decision" value="reject" />
              <label>
                {en ? "Rejection reason" : "Alasan penolakan"}
                <textarea
                  required
                  name="rejectionReason"
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  minLength={8}
                  maxLength={500}
                  rows={2}
                />
              </label>
              <button
                type="submit"
                disabled={pending}
                className="danger-button"
              >
                {en ? "Reject proof" : "Tolak bukti"}
              </button>
            </form>
          </details>
        </>
      )}
    </section>
  );
}
