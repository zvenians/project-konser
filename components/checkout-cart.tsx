"use client";

import Link from "next/link";
import { unstable_rethrow } from "next/navigation";
import { useFormStatus } from "react-dom";
import { useActionState } from "react";
import { reserveWithFeedback } from "@/lib/buyer-checkout";
import { useBuyerDraft } from "@/components/donation-form";
import { customerFeedback } from "@/lib/secondary-messages";
import { useCart } from "@/lib/cart";
import { formatRupiah, type Locale } from "@/lib/locale-format";
import { Minus, Plus, ArrowRight } from "lucide-react";

type Option = {
  venueAdmission?: boolean;
  id: string;
  name: string;
  mode: "VENUE" | "LIVESTREAM";
  price: number;
  available: number;
  active: boolean;
};
function Submit({ locale }: { locale: Locale }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending}>
      {pending
        ? locale === "id"
          ? "Memproses…"
          : "Processing…"
        : locale === "id"
          ? "Buat reservasi"
          : "Reserve tickets"}
      <ArrowRight size={17} />
    </button>
  );
}
export function CheckoutCart({
  options,
  locale,
  idempotencyKey,
}: {
  options: Option[];
  locale: Locale;
  idempotencyKey: string;
}) {
  const [cart, setCart] = useCart();
  const { draft, update, prepare, reset } = useBuyerDraft(
    "checkout",
    idempotencyKey,
  );
  const [state, action, pending] = useActionState(
    async (previous: string, form: FormData) => {
      prepare(form);
      try {
        return await reserveWithFeedback(previous, form);
      } catch (error) {
        if (
          error instanceof Error &&
          "digest" in error &&
          String(error.digest).startsWith("NEXT_REDIRECT;")
        )
          reset();
        unstable_rethrow(error);
        return "REQUEST_FAILED";
      }
    },
    "",
  );
  const selected = options.filter((option) => cart[option.id] > 0);
  const stale = selected.some(
    (option) =>
      !option.active || cart[option.id] > Math.min(option.available, 10),
  );
  const total = selected.reduce(
    (sum, option) => sum + cart[option.id] * option.price,
    0,
  );
  function change(id: string, delta: number, max: number) {
    setCart((current) => {
      const next = { ...current };
      const quantity = Math.max(0, Math.min(max, (current[id] ?? 0) + delta));
      if (quantity) next[id] = quantity;
      else delete next[id];
      return next;
    });
  }
  if (!selected.length)
    return (
      <div className="checkout-empty">
        <p>
          {locale === "id" ? "Keranjang masih kosong." : "Your cart is empty."}
        </p>
        <Link href="/#tickets">
          {locale === "id" ? "Pilih tiket" : "Choose tickets"}
        </Link>
      </div>
    );
  return (
    <div className="checkout-grid">
      <div className="checkout-list">
        <h2>{locale === "id" ? "Tiket pilihan Anda" : "Your tickets"}</h2>
        {selected.map((option) => (
          <div className="checkout-item" key={option.id}>
            <div>
              <h3>{option.name}</h3>
              <p>
                {option.mode === "VENUE"
                  ? locale === "id"
                    ? "Hadir langsung"
                    : "In person"
                  : `Livestream · ${cart[option.id]} ${locale === "id" ? "perangkat" : cart[option.id] === 1 ? "device" : "devices"}`}
              </p>
              {!option.active && (
                <p className="checkout-warning">
                  {locale === "id"
                    ? "Tiket ini tidak tersedia lagi."
                    : "This ticket is no longer available."}
                </p>
              )}
            </div>
            <div className="checkout-item-end">
              <strong>{formatRupiah(option.price * cart[option.id])}</strong>
              <div className="quantity-control">
                <button
                  type="button"
                  onClick={() => change(option.id, -1, 10)}
                  aria-label={`− ${option.name}`}
                >
                  <Minus size={15} />
                </button>
                <output>{cart[option.id]}</output>
                <button
                  type="button"
                  onClick={() =>
                    change(option.id, 1, Math.min(10, option.available))
                  }
                  disabled={
                    !option.active ||
                    cart[option.id] >= Math.min(10, option.available)
                  }
                  aria-label={`+ ${option.name}`}
                >
                  <Plus size={15} />
                </button>
              </div>
            </div>
          </div>
        ))}
        <Link className="back-link" href="/#tickets">
          {locale === "id" ? "Ubah pilihan tiket" : "Edit ticket selection"}
        </Link>
      </div>
      <aside className="checkout-summary">
        <h2>{locale === "id" ? "Ringkasan" : "Summary"}</h2>
        {selected.map((option) => (
          <div className="summary-line" key={option.id}>
            <span>
              {cart[option.id]} × {option.name}
            </span>
            <strong>{formatRupiah(option.price * cart[option.id])}</strong>
          </div>
        ))}
        <div className="summary-line">
          <span>{locale === "id" ? "Biaya tambahan" : "Additional fees"}</span>
          <strong>{formatRupiah(0)}</strong>
        </div>
        <div className="summary-total">
          <span>Total</span>
          <strong>{formatRupiah(total)}</strong>
        </div>
        <p>
          {locale === "id"
            ? "Transfer sesuai total lewat QRIS, lalu unggah bukti pembayaran."
            : "Pay the exact total via QRIS, then upload your receipt."}
        </p>
        {stale && (
          <p className="checkout-warning">
            {locale === "id"
              ? "Pilihan berubah. Hapus atau sesuaikan tiket yang tidak tersedia."
              : "Your selection changed. Remove or adjust unavailable tickets."}
          </p>
        )}
        <form
          action={action}
          className="buyer-form"
          aria-busy={pending}
          aria-describedby={state ? "checkout-error" : undefined}
        >
          <div className="buyer-fields">
            <label>
              <span>{locale === "id" ? "Nama lengkap" : "Full name"}</span>
              <input
                name="name"
                value={draft.name}
                onChange={(e) => update({ name: e.target.value })}
                autoComplete="off"
                minLength={2}
                maxLength={100}
                required
              />
            </label>
            <label>
              <span>WhatsApp</span>
              <input
                name="phone"
                value={draft.phone}
                onChange={(e) => update({ phone: e.target.value })}
                maxLength={30}
                type="tel"
                inputMode="tel"
                autoComplete="off"
                placeholder="0812 3456 7890"
                required
              />
            </label>
            <label>
              <span>
                {locale === "id"
                  ? "Email (wajib untuk livestream)"
                  : "Email (required for livestream)"}
              </span>
              <input
                name="email"
                value={draft.email}
                onChange={(e) => update({ email: e.target.value })}
                maxLength={254}
                type="email"
                autoComplete="off"
                required={selected.some((item) => item.mode === "LIVESTREAM")}
              />
            </label>
          </div>
          <input
            type="hidden"
            name="items"
            value={JSON.stringify(
              [...selected]
                .sort((a, b) => a.id.localeCompare(b.id))
                .map((option) => ({
                  classId: option.id,
                  quantity: cart[option.id],
                })),
            )}
          />
          <input type="hidden" name="locale" value={locale} />
          <input
            type="hidden"
            name="idempotencyKey"
            value={draft.idempotencyKey}
          />
          <input
            type="hidden"
            name="recoveryToken"
            value={draft.recoveryToken}
          />
          <div hidden aria-hidden="true">
            <label>
              Website
              <input name="website" tabIndex={-1} autoComplete="off" />
            </label>
          </div>
          {state && (
            <p id="checkout-error" className="checkout-warning" role="alert">
              {customerFeedback(locale, state)}
            </p>
          )}
          <fieldset disabled={stale || pending || !draft.recoveryToken}>
            <Submit locale={locale} />
          </fieldset>
        </form>
      </aside>
    </div>
  );
}
