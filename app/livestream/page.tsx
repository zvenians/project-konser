import Link from "next/link";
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
  const otp = query.otp === "1";
  return (
    <main className="claim-page event-container">
      <h1>
        {otp
          ? label("Verifikasi email", "Verify email")
          : label("Masuk ke livestream", "Watch the livestream")}
      </h1>
      {otp ? (
        <p>
          {label(
            "Jika email cocok dengan pesanan terkonfirmasi, kode dikirim dan berlaku 5 menit.",
            "If the email matches a confirmed order, a code will be sent and is valid for 5 minutes.",
          )}
        </p>
      ) : (
        <p>
          {label(
            "Gunakan email yang tercatat pada pembelian livestream.",
            "Use the email on your livestream order.",
          )}
        </p>
      )}
      {query.invalid === "1" && (
        <p role="alert" className="checkout-warning">
          {label(
            "Kode tidak valid, sudah dipakai, atau kedaluwarsa.",
            "The code is invalid, already used, or expired.",
          )}
        </p>
      )}
      <form action={otp ? verifyClaim : requestClaim} className="claim-form">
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
        {otp && (
          <label>
            {label("Kode 6 digit", "6-digit code")}
            <input
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              required
            />
          </label>
        )}
        <button type="submit">
          {otp
            ? label("Buka ruang tayang", "Open viewing room")
            : label("Kirim kode email", "Send email code")}
        </button>
        {otp && (
          <Link href="/livestream">
            {label("Minta kode baru", "Request a new code")}
          </Link>
        )}
      </form>
    </main>
  );
}
