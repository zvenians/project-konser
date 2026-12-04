"use client";

import { useState } from "react";
import { Download, Copy, Check } from "lucide-react";

export function QrisPayment({ amount, locale }: { amount: number; locale: "id" | "en" }) {
  const [copied, setCopied] = useState(false);
  const formatted = `Rp${amount.toLocaleString("id-ID")}`;
  async function copyAmount() {
    await navigator.clipboard.writeText(String(amount));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }
  return <section className="qris-payment-card" aria-labelledby="qris-title">
    <div className="qris-heading"><div><p className="eyebrow">QRIS STATIS</p><h2 id="qris-title">PANITIA PEMB GMAHK SUMBUL</h2><p>NMID ID1026651208708</p></div><strong>{formatted}</strong></div>
    <div className="qris-image-shell"><img src="/payment/ID1026651208708.png" alt="QRIS PANITIA PEMB GMAHK SUMBUL, NMID ID1026651208708" width="1400" height="1972" /></div>
    <div className="qris-actions">
      <a href="/payment/ID1026651208708.png" download="QRIS-PANITIA-PEMB-GMAHK-SUMBUL.png"><Download size={17}/>{locale === "id" ? "Download QRIS" : "Download QRIS"}</a>
      <button type="button" onClick={copyAmount}>{copied ? <Check size={17}/> : <Copy size={17}/>} {copied ? (locale === "id" ? "Nominal disalin" : "Amount copied") : (locale === "id" ? "Salin nominal" : "Copy amount")}</button>
    </div>
    <ol className="qris-steps"><li>{locale === "id" ? "Buka aplikasi bank atau dompet digital dan pindai QRIS." : "Open your bank or wallet app and scan the QRIS."}</li><li>{locale === "id" ? `Masukkan nominal tepat ${formatted}. QRIS ini tidak mengisi nominal otomatis.` : `Enter the exact amount ${formatted}. This static QRIS does not prefill the amount.`}</li><li>{locale === "id" ? "Periksa nama merchant, selesaikan pembayaran, lalu unggah bukti di bawah." : "Check the merchant name, complete payment, then upload proof below."}</li></ol>
  </section>;
}
