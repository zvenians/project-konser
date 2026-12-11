import { currentUser } from "@/lib/auth";
import { demoModeEnabled } from "@/lib/demo-config";
import { currentClaim } from "@/lib/guest";
import { requestClaim, verifyClaim } from "@/lib/claim-actions";
import { getLocale } from "@/lib/i18n";
import { StreamViewingRoom } from "@/components/stream-viewing-room";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false } };

export default async function LivestreamPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const [query, locale, claim, demoUser] = await Promise.all([
    searchParams,
    getLocale(),
    currentClaim("LIVESTREAM"),
    demoModeEnabled() ? currentUser() : null,
  ]);
  if (claim || demoUser?.role === "CUSTOMER")
    return <StreamViewingRoom locale={locale} />;
  const label = (id: string, en: string) => (locale === "en" ? en : id);
  return (
    <main className="claim-page event-container">
      <h1>{label("Masuk ke livestream", "Watch the livestream")}</h1>
      <p>
        {label(
          "Masukkan email pembelian dan kode akses 6 digit yang dikirim setelah pembayaran disetujui. Kode dapat digunakan kembali hingga 7 Februari 2027 pukul 22.00 WIB.",
          "Enter your purchase email and the 6-digit access code sent after payment approval. You can reuse the code until February 7, 2027 at 22:00 WIB.",
        )}
      </p>
      {query.otp === "1" && query.invalid !== "1" && (
        <p role="status">
          {label(
            "Jika email cocok dengan pesanan terkonfirmasi, kode akses akan dikirim ulang ke email tersebut.",
            "If the email matches a confirmed order, the access code will be resent to that address.",
          )}
        </p>
      )}
      {query.invalid === "1" && (
        <p role="alert" className="checkout-warning">
          {label(
            "Email atau kode akses tidak cocok, akses dicabut, atau kode sudah kedaluwarsa.",
            "The email or access code does not match, access has been revoked, or the code has expired.",
          )}
        </p>
      )}
      <form action={verifyClaim} className="claim-form">
        <input type="hidden" name="channel" value="EMAIL" />
        <input type="hidden" name="scope" value="LIVESTREAM" />
        <label>
          {label("Email pembelian", "Purchase email")}
          <input
            name="destination"
            type="email"
            autoComplete="email"
            maxLength={254}
            required
          />
        </label>
        <label>
          {label("Kode akses 6 digit", "6-digit access code")}
          <input
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
          />
        </label>
        <button type="submit">
          {label("Buka ruang tayang", "Open viewing room")}
        </button>
        <button type="submit" formAction={requestClaim}>
          {label("Kirim ulang kode ke email", "Resend code to email")}
        </button>
      </form>
    </main>
  );
}
