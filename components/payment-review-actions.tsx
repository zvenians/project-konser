"use client";

import { useRef, useState } from "react";
import { confirmOrder, rejectDonationPayment, rejectPayment, verifyDonation } from "@/app/actions";

export function PaymentReviewActions({ sourceId, sourceType = "ORDER", total, proofUrl, locale = "id" }: { sourceId: string; sourceType?: "ORDER" | "DONATION"; total: number; proofUrl: string; locale?: "id" | "en" }) {
  const preview = useRef<HTMLDialogElement>(null);
  const approve = useRef<HTMLDialogElement>(null);
  const [zoom, setZoom] = useState(false);
  const en = locale === "en";
  const approveAction = sourceType === "ORDER" ? confirmOrder : verifyDonation;
  const rejectAction = sourceType === "ORDER" ? rejectPayment : rejectDonationPayment;
  const idName = sourceType === "ORDER" ? "orderId" : "donationId";
  return <div className="payment-review-actions">
    <button type="button" className="secondary-button" onClick={() => preview.current?.showModal()}>{en ? "Preview proof" : "Preview bukti"}</button>
    <button type="button" onClick={() => approve.current?.showModal()}>{en ? "Approve" : "Setujui"}</button>
    <dialog ref={preview} className="proof-preview"><button type="button" className="dialog-close" onClick={() => preview.current?.close()}>{en ? "Close" : "Tutup"}</button><button type="button" aria-pressed={zoom} onClick={() => setZoom(!zoom)}>{zoom ? "−" : "+"} Zoom</button><img loading="lazy" style={zoom ? {width:"max-content",maxWidth:"none",maxHeight:"none"} : undefined} src={proofUrl} alt={en ? "Customer payment proof" : "Bukti pembayaran pembeli"} /></dialog>
    <dialog ref={approve} className="payment-confirm-dialog"><h3>{en ? "Confirm approval" : "Konfirmasi persetujuan"}</h3><p>{en ? "The screenshot is supporting evidence only. Match the amount and reference against the merchant history before approval." : "Screenshot hanya bukti pendukung. Cocokkan nominal dan referensi dengan riwayat transaksi merchant sebelum menyetujui."}</p><form action={approveAction}><input type="hidden" name={idName} value={sourceId}/><input type="hidden" name="receivedAmount" value={total}/><label>{en ? "QRIS transaction reference" : "Referensi transaksi QRIS"}<input name="qrisReference" required minLength={4} maxLength={100}/></label><label className="check"><input type="checkbox" name="merchantConfirmed" required/> {en ? "Matched against merchant history" : "Sudah dicocokkan dengan riwayat merchant"}</label><div className="dialog-actions"><button type="button" className="secondary-button" onClick={() => approve.current?.close()}>{en ? "Cancel" : "Batal"}</button><button type="submit">{en ? "Approve payment" : "Setujui pembayaran"}</button></div></form></dialog>
    <form action={rejectAction} className="reject-payment-form"><input type="hidden" name={idName} value={sourceId}/><label>{en ? "Rejection reason" : "Alasan penolakan"}<input name="rejectionReason" required minLength={8} maxLength={500}/></label><button type="submit" className="danger-button">{en ? "Reject" : "Tolak"}</button></form>
  </div>;
}
