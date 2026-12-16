"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import { Download, Copy, Check } from "lucide-react";

export function QrisPayment({
  amount,
  locale,
  testMode = false,
}: {
  amount: number;
  locale: "id" | "en";
  testMode?: boolean;
}) {
  const root = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState<"amount" | "reference" | "">("");
  const [copyError, setCopyError] = useState(false);
  const [preview, setPreview] = useState<{ url: string; name: string } | null>(
    null,
  );
  const [proofError, setProofError] = useState("");
  const formatted = `Rp${amount.toLocaleString("id-ID")}`;
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(""), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);
  useEffect(() => {
    // Enhance the existing server-rendered proof form without replacing its action.
    const input = (root.current?.closest("dialog") ?? root.current?.closest("main"))
      ?.querySelector<HTMLInputElement>('input[type="file"][name="proof"]');
    if (!input) return;
    let url = "";
    function update() {
      if (url) URL.revokeObjectURL(url);
      url = "";
      const file = input!.files?.[0];
      const error =
        file &&
        (!["image/jpeg", "image/png", "image/webp"].includes(file.type) ||
          file.size > 4 * 1024 * 1024)
          ? locale === "id"
            ? "Pilih JPG, PNG, atau WebP maksimal 4 MB."
            : "Choose a JPG, PNG, or WebP up to 4 MB."
          : "";
      input!.setCustomValidity(error);
      setProofError(error);
      if (file && !error) url = URL.createObjectURL(file);
      setPreview(url && file ? { url, name: file.name } : null);
    }
    update();
    input.addEventListener("change", update);
    return () => {
      input.removeEventListener("change", update);
      input.setCustomValidity("");
      if (url) URL.revokeObjectURL(url);
    };
  }, [locale]);
  async function copy(kind: "amount" | "reference") {
    const id = root.current
      ?.closest("main")
      ?.querySelector<HTMLInputElement>(
        'input[name="orderId"], input[name="donationId"]',
      )?.value;
    const value =
      kind === "amount" ? String(amount) : id?.slice(0, 8).toUpperCase();
    try {
      if (!value) throw new Error("Missing reference");
      await navigator.clipboard.writeText(value);
      setCopyError(false);
      setCopied(kind);
    } catch {
      setCopied("");
      setCopyError(true);
    }
  }
  if (testMode)
    return (
      <section
        ref={root}
        className="qris-payment-card"
        aria-label="UAT payment"
      >
        <h2>
          {locale === "id"
            ? "Pembayaran pengujian — jangan transfer"
            : "Test payment — do not transfer"}
        </h2>
        <strong>{formatted}</strong>
        <p>
          {locale === "id"
            ? "Unggah gambar bukti simulasi, lalu gunakan akun Finance UAT untuk menolak atau menyetujui. QRIS merchant asli tidak ditampilkan di lingkungan ini."
            : "Upload a simulated proof image, then reject or approve using the UAT Finance account. The real merchant QRIS is not shown in this environment."}
        </p>
        <button type="button" onClick={() => copy("amount")}>
          {locale === "id" ? "Salin nominal uji" : "Copy test amount"}
        </button>
        {copied && (
          <p role="status">
            {locale === "id" ? "Nominal disalin" : "Amount copied"}
          </p>
        )}
        {copyError && (
          <p role="alert">
            {locale === "id"
              ? "Salin nominal secara manual."
              : "Copy the amount manually."}
          </p>
        )}
      </section>
    );
  return (
    <section
      ref={root}
      className="qris-payment-card"
      aria-labelledby="qris-title"
    >
      <div className="qris-heading">
        <div>
          <p className="eyebrow">
            {locale === "id" ? "Bayar dengan QRIS" : "Pay with QRIS"}
          </p>
          <h2 id="qris-title">PANITIA PEMB GMAHK SUMBUL</h2>
          <p>NMID ID1026651208708</p>
        </div>
        <strong>{formatted}</strong>
      </div>
      <div className="qris-image-shell">
        <Image
          unoptimized
          src="/payment/ID1026651208708.png"
          alt="QRIS PANITIA PEMB GMAHK SUMBUL, NMID ID1026651208708"
          width="1400"
          height="1972"
        />
      </div>
      <div className="qris-actions">
        <a
          href="/payment/ID1026651208708.png"
          download="QRIS-PANITIA-PEMB-GMAHK-SUMBUL.png"
        >
          <Download size={17} />
          {locale === "id" ? "Download QRIS" : "Download QRIS"}
        </a>
        <button type="button" onClick={() => copy("amount")}>
          {copied === "amount" ? <Check size={17} /> : <Copy size={17} />}{" "}
          {copied === "amount"
            ? locale === "id"
              ? "Nominal disalin"
              : "Amount copied"
            : locale === "id"
              ? "Salin nominal"
              : "Copy amount"}
        </button>
        <button type="button" onClick={() => copy("reference")}>
          <Copy size={17} />{" "}
          {copied === "reference"
            ? locale === "id"
              ? "Referensi disalin"
              : "Reference copied"
            : locale === "id"
              ? "Salin referensi"
              : "Copy reference"}
        </button>
      </div>
      <p role="status" aria-live="polite">
        {copyError
          ? locale === "id"
            ? "Tidak dapat menyalin. Salin nominal atau referensi secara manual dari ringkasan."
            : "Unable to copy. Copy the amount or reference manually from the summary."
          : copied
            ? locale === "id"
              ? "Disalin ke papan klip."
              : "Copied to clipboard."
            : ""}
      </p>
      {proofError && (
        <p className="checkout-warning" role="alert">
          {proofError}
        </p>
      )}
      {preview && (
        <figure style={{ margin: 0 }}>
          <Image
            unoptimized
            src={preview.url}
            alt={
              locale === "id"
                ? "Pratinjau bukti pembayaran pilihan Anda"
                : "Preview of your selected payment proof"
            }
            width={640}
            height={480}
            style={{
              width: "100%",
              height: "auto",
              maxHeight: "24rem",
              objectFit: "contain",
            }}
          />
          <figcaption>{preview.name}</figcaption>
        </figure>
      )}
      <ol className="qris-steps">
        <li>
          {locale === "id"
            ? "Buka aplikasi bank atau dompet digital dan pindai QRIS."
            : "Open your bank or wallet app and scan the QRIS."}
        </li>
        <li>
          {locale === "id"
            ? `Masukkan nominal tepat ${formatted}. QRIS ini tidak mengisi nominal otomatis.`
            : `Enter the exact amount ${formatted}. Enter the amount manually in your bank or wallet app.`}
        </li>
        <li>
          {locale === "id"
            ? "Periksa nama merchant, selesaikan pembayaran, lalu unggah bukti di bawah."
            : "Check the merchant name, complete payment, then upload proof below."}
        </li>
      </ol>
    </section>
  );
}
