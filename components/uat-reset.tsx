"use client";

import { toast } from "sonner";
import { useRef, useState, useTransition } from "react";
import { resetUatDataAction, type UatResetState } from "@/lib/uat-actions";
import type { Locale } from "@/lib/i18n";

export function UatReset({ locale = "en" }: { locale?: Locale }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [requestId, setRequestId] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [state, setState] = useState<UatResetState>({ message: "", ok: false });
  const [pending, startTransition] = useTransition();
  const continuing = useRef(false);
  const en = locale === "en";
  return (
    <>
      <button
        type="button"
        className="danger-button"
        onClick={() => {
          if (!requestId || state.ok) {
            let saved: string | null = null;
            try {
              saved = sessionStorage.getItem("sof-uat-reset-request");
            } catch {
              /* Storage may be blocked. The open dialog still retains its request ID. */
            }
            const id =
              saved && /^[0-9a-f-]{36}$/.test(saved)
                ? saved
                : crypto.randomUUID();
            setRequestId(id);
            setState({ message: "", ok: false });
            try {
              sessionStorage.setItem("sof-uat-reset-request", id);
            } catch {
              /* Keep the in-memory request ID. */
            }
          }
          setConfirmation("");
          dialog.current?.showModal();
        }}
      >
        {en ? "Reset preview UAT" : "Reset UAT preview"}
      </button>
      <dialog
        ref={dialog}
        className="demo-reset-dialog"
        aria-labelledby="uat-reset-title"
        onCancel={(event) => {
          if (pending) event.preventDefault();
        }}
      >
        <h3 id="uat-reset-title">
          {en ? "Reset preview UAT stock?" : "Reset stok UAT preview?"}
        </h3>
        <p>
          {en
            ? "Orders and donations will be cancelled and access revoked. All old tickets and QR codes will be voided. Transaction history stays. Missing private PDFs are prepared in resumable chunks first; the atomic reset runs only when reserve stock can supply all 985 fresh tickets."
            : "Pesanan dan donasi dibatalkan serta akses dicabut. Semua tiket dan QR lama dibatalkan. Riwayat transaksi tetap disimpan. PDF privat yang kurang disiapkan bertahap dan dapat dilanjutkan; reset atomik hanya berjalan setelah cadangan memenuhi 985 tiket baru."}
        </p>
        <form
          action={(form) => {
            continuing.current = true;
            startTransition(async () => {
              try {
                let next: UatResetState;
                do {
                  next = await resetUatDataAction(
                    { message: "", ok: false },
                    form,
                  );
                  setState(next);
                  if (next.ok)
                    toast.success(next.message, {
                      id: `uat-reset-${requestId}`,
                    });
                  else if (!next.preparing)
                    toast(next.message, { id: `uat-reset-${requestId}` });
                  if (next.ok) {
                    try {
                      sessionStorage.removeItem("sof-uat-reset-request");
                    } catch {
                      /* The completed request remains safe to replay. */
                    }
                  }
                } while (next.preparing && continuing.current);
              } catch {
                setState({
                  ok: false,
                  message: en
                    ? "Connection interrupted. Refresh counts, then resume with this same request."
                    : "Koneksi terputus. Muat ulang jumlah, lalu lanjutkan permintaan yang sama.",
                });
              } finally {
                continuing.current = false;
              }
            });
          }}
        >
          <input type="hidden" name="requestId" value={requestId} />
          <label htmlFor="uat-reset-confirmation">
            {en
              ? "Type RESET PREVIEW UAT to confirm"
              : "Ketik RESET PREVIEW UAT untuk konfirmasi"}
          </label>
          <input
            id="uat-reset-confirmation"
            name="confirmation"
            value={confirmation}
            onChange={(event) => setConfirmation(event.target.value)}
            autoComplete="off"
            required
            disabled={pending}
          />
          <p role="status" aria-live="polite">
            {state.message}
          </p>
          {state.refill && (
            <progress
              max={state.refill.total || 985}
              value={state.refill.verified}
              aria-label={
                en ? "Verified reserve PDFs" : "PDF cadangan terverifikasi"
              }
            />
          )}
          <div className="demo-payment-actions">
            {pending && (
              <button
                type="button"
                className="secondary-button"
                onClick={() => {
                  continuing.current = false;
                }}
              >
                {en
                  ? "Pause after this request"
                  : "Jeda setelah permintaan ini"}
              </button>
            )}
            <button
              type="button"
              className="secondary-button"
              disabled={pending}
              onClick={() => dialog.current?.close()}
            >
              {en ? "Close" : "Tutup"}
            </button>
            <button
              type="submit"
              className="danger-button"
              disabled={
                pending ||
                state.ok ||
                confirmation !== "RESET PREVIEW UAT" ||
                !requestId
              }
            >
              {pending
                ? en
                  ? "Preparing / resetting…"
                  : "Menyiapkan / mereset…"
                : en
                  ? "Prepare reserve and reset UAT"
                  : "Siapkan cadangan dan reset UAT"}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
