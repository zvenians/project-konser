import { LiveGiving } from "@/components/live-giving";
import { getLocale } from "@/lib/i18n";
export const metadata = {
  robots: { index: false, follow: false },
  referrer: "no-referrer" as const,
};
export default async function DonationHistory() {
  const locale = await getLocale();
  return (
    <main className="claim-page event-container">
      <h1>{locale === "id" ? "Donasi saya" : "My donations"}</h1>
      <LiveGiving locale={locale} />
    </main>
  );
}
