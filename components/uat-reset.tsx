"use client";

import { useActionState, useRef, useState } from "react";
import { resetUatDataAction } from "@/lib/uat-actions";
import type { Locale } from "@/lib/i18n";

export function UatReset({ locale = "en" }: { locale?: Locale }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [requestId, setRequestId] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [state, action, pending] = useActionState(resetUatDataAction, { message: "", ok: false });
  const en = locale === "en";
  return <>
    <button type="button" className="danger-button" onClick={() => {
      setRequestId(crypto.randomUUID()); setConfirmation(""); dialog.current?.showModal();
    }}>{en ? "Reset preview UAT" : "Reset UAT preview"}</button>
    <dialog ref={dialog} className="demo-reset-dialog" aria-labelledby="uat-reset-title" onCancel={(event) => { if (pending) event.preventDefault(); }}>
      <h3 id="uat-reset-title">{en ? "Reset preview UAT stock?" : "Reset stok UAT preview?"}</h3>
      <p>{en ? "Orders will be cancelled and access revoked. All old tickets and QR codes will be voided. History stays. A prepared PDF reserve supplies 985 fresh tickets." : "Pesanan dibatalkan dan akses dicabut. Semua tiket dan QR lama dibatalkan. Riwayat tetap disimpan. Cadangan PDF menyediakan 985 tiket baru."}</p>
      <form action={action}>
        <input type="hidden" name="requestId" value={requestId} />
        <label htmlFor="uat-reset-confirmation">{en ? "Type RESET PREVIEW UAT to confirm" : "Ketik RESET PREVIEW UAT untuk konfirmasi"}</label>
        <input id="uat-reset-confirmation" name="confirmation" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} autoComplete="off" required disabled={pending} />
        <p role="status" aria-live="polite">{state.message}</p>
        <div className="demo-payment-actions">
          <button type="button" className="secondary-button" disabled={pending} onClick={() => dialog.current?.close()}>{en ? "Close" : "Tutup"}</button>
          <button type="submit" className="danger-button" disabled={pending || confirmation !== "RESET PREVIEW UAT" || !requestId}>{pending ? (en ? "Resetting…" : "Mereset…") : (en ? "Confirm UAT reset" : "Konfirmasi reset UAT")}</button>
        </div>
      </form>
    </dialog>
  </>;
}
