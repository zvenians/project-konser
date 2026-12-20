"use client";
import { PaymentTime } from "./payment-time";
import { useRouter } from "next/navigation";

import { useActionState, useState, useRef } from "react";
import { requestPaymentHelp } from "@/lib/payment-help";
import { readCart, saveCart, type Cart } from "@/lib/cart";

export function Reorder({
  en,
  cart,
  check,
}: {
  en: boolean;
  cart: Cart;
  check: () => Promise<boolean>;
}) {
  const router = useRouter();
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  async function restore() {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError(false);
    try {
      const before = JSON.stringify(readCart());
      if (
        !confirm(
          en
            ? "Replace the cart with the tickets shown? Availability and prices may change."
            : "Ganti isi keranjang dengan tiket di atas? Harga dan stok bisa berubah.",
        )
      )
        return;
      if (!(await check()) || before !== JSON.stringify(readCart())) {
        setError(true);
        router.refresh();
        return;
      }
      saveCart(cart);
      router.push("/checkout");
      return;
    } catch {
      setError(true);
      router.refresh();
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return (
    <>
      <button type="button" disabled={pending} onClick={restore}>
        {en
          ? "Haven’t paid? Order tickets again"
          : "Belum bayar? Pesan tiket lagi"}
      </button>
      {error && (
        <p role="alert">
          {en
            ? "Cart unchanged. Check availability and try again."
            : "Keranjang tidak berubah. Periksa stok dan coba lagi."}
        </p>
      )}
    </>
  );
}

export function PaymentHelp({
  id,

  en,
  received,
}: {
  id: string;

  en: boolean;
  received: boolean;
}) {
  const [state, action, pending] = useActionState(
    async (previous: string, data: FormData) => {
      try {
        return await requestPaymentHelp(previous, data);
      } catch {
        return "uncertain";
      }
    },
    "",
  );
  const errors: Record<string, string[]> = {
    INVALID_TIME: [
      "Cek tanggal, jam, dan zona waktu struk.",
      "Check the receipt date, time and time zone.",
    ],
    INVALID_REFERENCE: [
      "Salin nomor transaksi pada struk, termasuk angkanya.",
      "Enter the transaction number on your receipt, including the digits.",
    ],
    INVALID_AMOUNT: [
      "Masukkan jumlah rupiah tanpa pemisah.",
      "Enter the amount in whole rupiah.",
    ],
    proof: [
      "Gunakan JPG, PNG atau WebP yang bisa dibuka, maksimal 4 MB. Ubah HEIC ke JPG dulu.",
      "Choose a readable JPG, PNG or WebP up to 4 MB. Convert HEIC to JPG first.",
    ],
    conflict: [
      "Laporan sebelumnya masih tersimpan. Untuk koreksi, hubungi panitia.",
      "Your previous report is on file. Contact the committee to correct it.",
    ],
    retry: [
      "Layanan sedang sibuk. Coba lagi.",
      "The service is busy. Try again.",
    ],
    uncertain: [
      "Hasil belum diketahui. Muat ulang dan cek laporan sebelum mencoba lagi.",
      "Result unknown. Reload and check the report before retrying.",
    ],
  };
  if (state === "resolved")
    return (
      <p role="status">
        {en
          ? "Review complete. Contact the committee for corrections."
          : "Pemeriksaan selesai. Hubungi panitia untuk koreksi."}
      </p>
    );
  if (received || state === "received")
    return (
      <p role="status">
        {en
          ? "The committee is checking your payment."
          : "Panitia sedang memeriksa pembayaranmu."}
      </p>
    );
  return (
    <details className="proof-upload-panel">
      <summary>
        {en
          ? "Already paid? Ask the committee for help"
          : "Sudah bayar? Minta bantuan panitia"}
      </summary>
      <form onReset={(e) => e.preventDefault()} action={action}>
        <input type="hidden" name="orderId" value={id} />

        <label>
          {en ? "Buyer name" : "Nama pembeli"}
          <input required name="buyer" maxLength={200} autoComplete="name" />
        </label>
        <label>
          {en
            ? "Purchase email or WhatsApp"
            : "Email atau WhatsApp saat pembelian"}
          <input required name="contact" maxLength={320} />
        </label>
        <label>
          {en ? "Amount paid (IDR)" : "Nominal dibayar (Rp)"}
          <input
            required
            name="receivedAmount"
            type="number"
            min={1}
            max={999999999999}
          />
        </label>
        <PaymentTime
          context="buyer"
          locale={en ? "en" : "id"}
          name="merchantPaidAt"
        />
        <label>
          {en ? "QRIS reference" : "Referensi QRIS"}
          <input required name="qrisReference" maxLength={100} />
        </label>
        <label>
          {en ? "Private proof" : "Bukti pribadi"} · JPG, PNG, WebP ≤ 4 MB
          <input
            required
            name="proof"
            type="file"
            accept="image/jpeg,image/png,image/webp"
          />
        </label>
        <label>
          {en ? "What happened?" : "Keterangan"}
          <textarea required name="note" maxLength={900} />
        </label>
        <label>
          <input type="checkbox" required name="merchantConfirmed" />
          {en
            ? "I checked the details against my payment receipt."
            : "Saya sudah mencocokkan data dengan bukti pembayaran."}
        </label>
        {state && (
          <p role="alert">
            {errors[state]?.[en ? 1 : 0] ??
              (state === "limit"
                ? en
                  ? "Try again in 15 minutes."
                  : "Coba lagi dalam 15 menit."
                : en
                  ? "Request unsuccessful. Check buyer details, reference, time and image, or contact the committee."
                  : "Permintaan gagal. Periksa data pembeli, referensi, waktu dan gambar, atau hubungi panitia.")}{" "}
            {en
              ? "Check the file before resubmitting."
              : "Pastikan file masih dipilih sebelum mengirim lagi."}
          </p>
        )}
        <button
          disabled={pending || state === "uncertain" || state === "conflict"}
        >
          {pending ? "…" : en ? "Send request" : "Kirim permintaan"}
        </button>
      </form>
    </details>
  );
}
