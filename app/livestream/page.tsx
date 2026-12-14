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
          "Masukkan email saat membeli tiket dan kode 6 digit dari email kami. Satu tiket untuk satu perangkat. Kode yang sama bisa dipakai sampai siaran selesai.",
          "Use your purchase email and the 6-digit code we emailed you. One device per ticket. Reuse the same code until the broadcast ends.",
        )}
      </p>
      {query.otp === "1" && query.invalid !== "1" && (
        <p role="status">
          {label(
            "Jika email cocok dengan pesanan terkonfirmasi, cek kotak masuk dan spam. Tunggu satu menit sebelum meminta lagi.",
            "If the email matches a confirmed order, check your inbox and spam folder. Wait one minute before trying again.",
          )}
        </p>
      )}
      {query.invalid === "1" && (
        <p role="alert" className="checkout-warning">
          {label(
            "Belum bisa masuk. Cek email dan kode, atau minta kode dikirim lagi. Setelah 10 kali salah, tunggu 15 menit.",
            "Check your email and code or request another email. After 10 wrong attempts, wait 15 minutes.",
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
