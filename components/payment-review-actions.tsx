"use client";

import {
  useActionState,
  useRef,
  useState,
  useEffect,
  type FormEvent,
  type ReactNode,
} from "react";
import { PaymentTime } from "./payment-time";
import { referenceKey, validReference } from "@/lib/qris-review";
import { checkReference } from "@/lib/payment-exception-actions";
import { reviewQrisPayment } from "@/app/actions";
import { toast } from "sonner";

const messages: Record<string, [string, string]> = {
  RECOVERY_MISMATCH: [
    "Nomor, waktu, atau nominal berbeda dari hasil pemulihan. Cek rekonsiliasi.",
    "Check the reference, time and amount against the recovery record.",
  ],
  BOUNDARY_REVIEW: [
    "Periksa detik transaksi di mutasi sebelum melanjutkan.",
    "Check the exact time on the statement.",
  ],
  SERVICE_RETRY: [
    "Transaksi dibatalkan. Perbarui halaman sebelum mencoba lagi.",
    "Transaction rolled back. Refresh before retrying.",
  ],
  INVALID_AMOUNT: [
    "Masukkan nominal rupiah yang tercatat di riwayat merchant.",
    "Enter the amount recorded in your merchant history.",
  ],
  INVALID_REFERENCE: [
    "Salin nomor transaksi dari riwayat QRIS. Jangan isi nama bank atau aplikasi.",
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
    "Nomor ini sudah dipakai. Cocokkan lagi nomor, waktu, dan jumlah uang di riwayat QRIS.",
    "This QRIS reference is already used for another transaction.",
  ],
  STOCK_CONFLICT: [
    "Alokasi stok tidak cocok. Periksa inventaris sebelum menyetujui.",
    "Ticket allocations do not match. Check inventory before approval.",
  ],
  REVIEW_UNCERTAIN: [
    "Hasilnya belum bisa dipastikan. Buka kembali transaksi dan cek statusnya sebelum mencoba lagi.",
    "We couldn’t confirm the result. Reopen the transaction and check its status before retrying.",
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
  transactionFacts,
  min,
  max,
}: {
  sourceId: string;
  sourceType?: "ORDER" | "DONATION";
  total: number;
  proofUrl: string;
  proofId?: string;
  locale?: "id" | "en";
  returnFilters?: string;
  reviewable?: boolean;
  min?: string;
  max?: string;
  transactionFacts?: ReactNode;
}) {
  const submitting = useRef(false);
  const confirmedSubmission = useRef(false);
  const pendingForm = useRef<HTMLFormElement | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [state, action, pending] = useActionState(
    async (previous: string, form: FormData) => {
      try {
        return await reviewQrisPayment(previous, form);
      } finally {
        submitting.current = false;
        confirmedSubmission.current = false;
      }
    },
    "",
  );
  const [zoom, setZoom] = useState(false);
  const [proofFailed, setProofFailed] = useState(false);
  const [decision, setDecision] = useState("approve");
  const [amount, setAmount] = useState("");
  const lookup = useRef(0);
  const snapshot = useRef("");
  const [lookupFailed, setFailed] = useState(false);
  const [used, setUsed] = useState("");
  const [reference, setReference] = useState("");
  const [paidAt, setPaidAt] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [reason, setReason] = useState("");
  const en = locale === "en";
  const error = state
    ? (messages[state] ?? messages.INVALID_REVIEW)[en ? 1 : 0]
    : null;
  useEffect(() => {
    if (error)
      toast.error(error, { id: `payment-review-${sourceId}-${state}` });
  }, [error, sourceId, state]);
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

  function confirmReview(event: FormEvent<HTMLFormElement>) {
    if (submitting.current || pending) {
      event.preventDefault();
      return;
    }
    const data = new FormData(event.currentTarget);
    const current = JSON.stringify([...data]);
    const approving = data.get("decision") === "approve";
    if (
      data.get("proofId") !== proofId ||
      (approving &&
        (!validReference(reference.trim()) ||
          used === reference.trim() ||
          Number(amount) !== total ||
          !confirmed))
    ) {
      event.preventDefault();
      confirmedSubmission.current = false;
      return;
    }
    if (confirmedSubmission.current) {
      confirmedSubmission.current = false;
      if (snapshot.current !== current) {
        event.preventDefault();
        return;
      }
      submitting.current = true;
      return;
    }
    event.preventDefault();
    snapshot.current = current;
    pendingForm.current = event.currentTarget;
    setDecision(String(new FormData(event.currentTarget).get("decision")));
    dialog.current?.showModal();
  }

  return (
    <section
      className="qris-review-panel"
      aria-label={en ? "Payment review" : "Pemeriksaan pembayaran"}
    >
      <div className="qris-proof-column">
        <div className="panel qris-proof-panel">
          <div className="qris-proof-heading">
            <h2>{en ? "Payment proof" : "Bukti pembayaran"}</h2>
            <button
              type="button"
              className="secondary-button"
              aria-pressed={zoom}
              disabled={proofFailed}
              onClick={() => setZoom(!zoom)}
            >
              {zoom
                ? en
                  ? "Zoom out"
                  : "Perkecil"
                : en
                  ? "Zoom in"
                  : "Perbesar"}
            </button>
          </div>
          <div
            className="qris-proof-preview"
            tabIndex={0}
            role="region"
            aria-label={en ? "Payment proof image" : "Gambar bukti pembayaran"}
          >
            {proofFailed ? (
              <p role="alert">
                {en
                  ? "The proof could not be loaded. Open the original or reload the page."
                  : "Bukti tidak dapat dimuat. Buka berkas asli atau muat ulang halaman."}
              </p>
            ) : (
              <>
                {/* The finance-only endpoint needs session cookies; the image optimizer cannot forward them. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  className={zoom ? "is-zoomed" : undefined}
                  src={proofUrl}
                  onError={() => setProofFailed(true)}
                  alt={
                    en
                      ? "Payment proof uploaded by the customer"
                      : "Bukti pembayaran yang diunggah pembeli"
                  }
                />
              </>
            )}
          </div>
          <a
            className="qris-original-proof"
            href={proofUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            {en
              ? "Open original proof in a new tab"
              : "Buka bukti asli di tab baru"}
          </a>
        </div>
        {transactionFacts && (
          <details className="panel qris-facts-panel">
            <summary>
              {en ? "Transaction details" : "Rincian transaksi"}
            </summary>
            {transactionFacts}
          </details>
        )}
      </div>
      <div className="qris-review-side">
        {reviewable ? (
          <section className="panel qris-merchant-panel" aria-busy={pending}>
            <h2>{en ? "Verify QRIS payment" : "Verifikasi pembayaran QRIS"}</h2>
            <p className="qris-expected">
              {en ? "Expected amount" : "Nominal tagihan"}
              <strong>{expected}</strong>
            </p>
            <p className="ops-page-description">
              {en
                ? "Fill in the details from your merchant history, not just from the screenshot."
                : "Isi rincian dari riwayat merchant, bukan hanya dari gambar bukti."}
            </p>
            {error && (
              <p role="alert" className="qris-review-error">
                {error}
              </p>
            )}
            <form
              action={action}
              onSubmit={confirmReview}
              className="qris-review-form"
              id={`approve-${sourceId}`}
            >
              {fields}
              <input type="hidden" name="decision" value="approve" />
              <fieldset disabled={pending}>
                <label>
                  {en ? "Amount received (IDR)" : "Nominal diterima (rupiah)"}
                  <input
                    required
                    name="receivedAmount"
                    value={amount}
                    onChange={(event) => {
                      setConfirmed(false);
                      setAmount(event.target.value);
                    }}
                    type="text"
                    inputMode="numeric"
                    pattern="[1-9][0-9]{0,11}"
                    maxLength={12}
                  />
                </label>
                <label>
                  {en
                    ? "QRIS transaction reference / RRN"
                    : "Nomor referensi transaksi QRIS / RRN"}
                  <input
                    required
                    name="qrisReference"
                    aria-invalid={used !== "" && used === reference.trim()}
                    onBlur={() => {
                      const raw = reference.trim(),
                        id = ++lookup.current,
                        key = referenceKey(raw);
                      if (validReference(raw))
                        void checkReference(raw)
                          .then((taken) => {
                            if (
                              id === lookup.current &&
                              key === referenceKey(reference)
                            ) {
                              setUsed(taken ? raw : "");
                              setFailed(false);
                            }
                          })
                          .catch(() => {
                            if (id === lookup.current) setFailed(true);
                          });
                    }}
                    value={reference}
                    onChange={(event) => {
                      lookup.current++;
                      setConfirmed(false);
                      setFailed(false);
                      setUsed("");
                      setReference(event.target.value);
                    }}
                    minLength={4}
                    maxLength={100}
                    autoCapitalize="off"
                    spellCheck={false}
                  />
                  <small>
                    {en
                      ? "Copy the number from the merchant’s QRIS history, not the bank or app name."
                      : "Salin nomor transaksi dari riwayat QRIS panitia. Jangan isi nama bank atau aplikasi."}
                  </small>
                  {reference.trim() &&
                    (!validReference(reference.trim()) ||
                      used === reference.trim()) && (
                      <span role="alert">
                        {
                          messages[
                            used === reference.trim()
                              ? "DUPLICATE_REFERENCE"
                              : "INVALID_REFERENCE"
                          ][en ? 1 : 0]
                        }
                      </span>
                    )}
                </label>
                {lookupFailed && (
                  <span role="alert">
                    {en
                      ? "Reference check unavailable. Check the statement."
                      : "Referensi belum dapat diperiksa. Cek lagi mutasi."}
                  </span>
                )}
                {amount && Number(amount) !== total && (
                  <span role="alert">
                    {messages.AMOUNT_MISMATCH[en ? 1 : 0]}{" "}
                    {en ? "Open reconciliation." : "Buka rekonsiliasi."}
                  </span>
                )}
                <PaymentTime
                  name="merchantPaidAt"
                  locale={locale}
                  context="merchant"
                  min={min}
                  max={max}
                  onChange={(v) => {
                    setPaidAt(v);
                    setConfirmed(false);
                  }}
                />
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
              </fieldset>
            </form>
            <form
              action={action}
              onSubmit={confirmReview}
              className="qris-review-form reject-payment-form"
              id={`reject-${sourceId}`}
            >
              {fields}
              <input type="hidden" name="decision" value="reject" />
              <label>
                {en
                  ? "Rejection reason (required to reject)"
                  : "Alasan penolakan (wajib untuk menolak)"}
                <textarea
                  required
                  name="rejectionReason"
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  minLength={8}
                  maxLength={500}
                  rows={3}
                  disabled={pending}
                />
              </label>
            </form>
            <div className="qris-review-sticky-actions">
              <span role="status" aria-live="polite">
                {pending
                  ? en
                    ? "Saving review…"
                    : "Menyimpan verifikasi…"
                  : en
                    ? "Merchant verification required"
                    : "Wajib verifikasi merchant"}
              </span>
              <div>
                <button
                  form={`reject-${sourceId}`}
                  type="submit"
                  className="secondary-button"
                  disabled={pending}
                >
                  {en ? "Reject proof" : "Tolak bukti"}
                </button>
                <button
                  form={`approve-${sourceId}`}
                  type="submit"
                  disabled={pending}
                >
                  {en ? "Approve payment" : "Setujui pembayaran"}
                </button>
              </div>
            </div>
          </section>
        ) : (
          <p className="panel">
            {en
              ? "This transaction is not awaiting review. Its current status is shown above."
              : "Transaksi ini tidak sedang menunggu verifikasi. Status terkini tercantum di atas."}
          </p>
        )}
      </div>
      <dialog
        ref={dialog}
        className="qris-confirm-dialog"
        aria-labelledby={`review-confirm-${sourceId}`}
        onClose={() => {
          confirmedSubmission.current = false;
        }}
      >
        <h2 id={`review-confirm-${sourceId}`}>
          {decision === "approve"
            ? en
              ? "Approve this payment?"
              : "Setujui pembayaran ini?"
            : en
              ? "Reject this proof?"
              : "Tolak bukti ini?"}
        </h2>
        <p>
          {decision === "approve" ? (
            <>
              {sourceId.slice(0, 8).toUpperCase()} · {reference}
              <br />
              {en ? "Invoice" : "Tagihan"} {expected}
              <br />
              {en ? "Received" : "Diterima"} Rp
              {Number(amount).toLocaleString("id-ID")} ·{" "}
              {en ? "Difference" : "Selisih"} Rp
              {(Number(amount) - total).toLocaleString("id-ID")}
              <br />
              {paidAt.replace("T", " ").replaceAll(":", ".")} WIB
            </>
          ) : en ? (
            "The rejection and this reason will be recorded:"
          ) : (
            "Penolakan dan alasan berikut akan dicatat:"
          )}
        </p>
        {decision === "reject" && <blockquote>{reason}</blockquote>}
        <div className="qris-confirm-actions">
          <button
            type="button"
            className="secondary-button"
            autoFocus
            onClick={() => dialog.current?.close()}
          >
            {en ? "Cancel" : "Batal"}
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              if (!dialog.current?.open) return;
              dialog.current.close();
              confirmedSubmission.current = true;
              pendingForm.current?.requestSubmit();
            }}
          >
            {decision === "approve"
              ? en
                ? "Confirm approval"
                : "Konfirmasi persetujuan"
              : en
                ? "Confirm rejection"
                : "Konfirmasi penolakan"}
          </button>
        </div>
      </dialog>
    </section>
  );
}
