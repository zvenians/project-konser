"use client";
import { useRouter } from "next/navigation";
import { useBuyerDraft } from "@/components/donation-form";
import { useActionState, useState } from "react";
import { requestPaymentHelp } from "@/lib/payment-help";
import { readCart, saveCart, type Cart } from "@/lib/cart";

export function Reorder({
  en,
  cart,
  buyer,
}: {
  en: boolean;
  cart: Cart;
  buyer: { name: string; phone?: string; email?: string };
}) {
  const { draft, update } = useBuyerDraft("checkout", "");
  const router = useRouter();
  const [error, setError] = useState(false);
  function restore() {
    try {
      if (
        Object.keys(readCart()).length &&
        !confirm(
          en ? "Replace your current cart?" : "Ganti isi keranjang saat ini?",
        )
      )
        return;
      saveCart(cart);
      update({
        name: buyer.name,
        phone: buyer.phone ?? (draft.name === buyer.name ? draft.phone : ""),
        email: buyer.email ?? (draft.name === buyer.name ? draft.email : ""),
        idempotencyKey: crypto.randomUUID(),
        signature: "",
        recoveryToken: "",
      });
      router.push("/checkout");
    } catch {
      setError(true);
    }
  }
  return (
    <>
      <button type="button" onClick={restore}>
        {en ? "Order tickets again" : "Pesan tiket kembali"}
      </button>
      {error && (
        <p role="alert">
          {en
            ? "Unable to save the cart. Choose tickets again."
            : "Keranjang gagal disimpan. Pilih tiket kembali."}
        </p>
      )}
    </>
  );
}

export function PaymentHelp({
  id,
  access,
  en,
  received,
}: {
  id: string;
  access?: string;
  en: boolean;
  received: boolean;
}) {
  const [state, action, pending] = useActionState(requestPaymentHelp, "");
  if (received || state === "received")
    return (
      <p role="status">
        {en
          ? "We received your request. The committee will check your payment and ticket availability. If you already paid, please do not pay again."
          : "Permintaanmu sudah diterima. Panitia akan memeriksa pembayaran dan ketersediaan tiketmu. Kalau sudah membayar, jangan melakukan pembayaran ulang, ya."}
      </p>
    );
  return (
    <details className="proof-upload-panel">
      <summary>
        {en ? "Request payment assistance" : "Ajukan bantuan pembayaran"}
      </summary>
      <form action={action}>
        <label>
          {en ? "Order" : "Pesanan"}
          <input readOnly name="orderId" value={id} />
        </label>
        {access && <input type="hidden" name="accessToken" value={access} />}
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
