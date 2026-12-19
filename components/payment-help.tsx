"use client";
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
  const [state, action, pending] = useActionState(requestPaymentHelp, "");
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
      <form action={action}>
        <label>
          {en ? "Order" : "Pesanan"}
          <input readOnly name="orderId" value={id} />
        </label>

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
        <label>
          {en ? "Merchant payment time (WIB)" : "Waktu bayar merchant (WIB)"}
          <input required name="merchantPaidAt" type="datetime-local" />
        </label>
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
            {state === "limit"
              ? en
                ? "Try again in 15 minutes."
                : "Coba lagi dalam 15 menit."
              : en
                ? "Request unsuccessful. Check buyer details, reference, time and image, or contact the committee."
                : "Permintaan gagal. Periksa data pembeli, referensi, waktu dan gambar, atau hubungi panitia."}
          </p>
        )}
        <button disabled={pending}>
          {pending ? "…" : en ? "Send request" : "Kirim permintaan"}
        </button>
      </form>
    </details>
  );
}
