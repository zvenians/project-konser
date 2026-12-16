import "../contribution.css";
import { givingSettings } from "@/lib/giving-settings";
import { CUSTOM_SLUG, CUSTOM_NAME } from "@/lib/giving";
import { randomUUID } from "node:crypto";
import { submitDemoDonation } from "@/app/actions";
import Link from "next/link";
import { DonationForm, DemoGiftAmount } from "@/components/donation-form";
import { getLocale } from "@/lib/i18n";
import { secondaryMessages } from "@/lib/secondary-messages";
import { demoModeEnabled } from "@/lib/demo-config";
import { contributionTiers } from "@/lib/event";
import { productionReadiness } from "@/lib/production-readiness";

export const dynamic = "force-dynamic";
export default async function DonatePage({
  searchParams,
}: {
  searchParams: Promise<{ tier?: string }>;
}) {
  const demo = demoModeEnabled();
  const ready = demo || (await productionReadiness("DONATION")).ready;
  const locale = await getLocale();
  const t = secondaryMessages(locale).donate;
  const params = await searchParams;
  const selectedTier = contributionTiers.find(
    (tier) => tier.name === params.tier,
  );
  const giving = ready && !selectedTier ? await givingSettings() : null;
  const en = locale === "en";
  const custom =
    giving?.custom && (!params.tier || params.tier === CUSTOM_SLUG)
      ? giving
      : undefined;
  return (
    <main className="wrap section giving-page">
      <p className="eyebrow">SYMPHONY OF FAITH / {t.donationsLabel}</p>
      <h1>{t.giveWithCare}</h1>
      <p>{t.donationsAreRecordedSeparatelyFromTickets}</p>
      {custom && (
        <>
          <h2>{CUSTOM_NAME}</h2>
          <p>{en ? custom.descriptionEn : custom.description}</p>
          <p>
            {en
              ? "This voluntary contribution does not include a concert ticket or livestream access."
              : "Kontribusi ini merupakan dukungan sukarela dan tidak termasuk tiket konser atau akses livestream."}
          </p>
        </>
      )}
      {ready && !selectedTier && !custom ? (
        <section>
          <h2>
            {en ? "Choose a contribution program" : "Pilih program kontribusi"}
          </h2>
          <ul>
            {contributionTiers.map(({ name, price }) => (
              <li key={name}>
                <Link href={`/donate?tier=${encodeURIComponent(name)}`}>
                  {name} · Rp{price.toLocaleString("id-ID")}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : demo ? (
        <div className="split demo-donation-flow">
          <div className="payment-box">
            <h2>
              {locale === "id" ? "Donasi simulasi" : "Simulated donation"}
            </h2>
            <p>
              {locale === "id"
                ? "Tidak ada transfer atau uang nyata. Hasil tersimpan sebagai data demonstrasi."
                : "No transfer or real money is involved. The result is stored as demonstration data."}
            </p>
          </div>
          <form className="panel" action={submitDemoDonation}>
            <input type="hidden" name="locale" value={locale} />
            <input type="hidden" name="idempotencyKey" value={randomUUID()} />
            {selectedTier && (
              <input type="hidden" name="tier" value={selectedTier.name} />
            )}
            {selectedTier && (
              <p className="selected-contribution">
                {selectedTier.name} · Rp
                {selectedTier.price.toLocaleString("id-ID")}
              </p>
            )}
            <label>
              {t.donorName}
              <input name="name" minLength={2} maxLength={100} required />
            </label>
            {custom ? (
              <DemoGiftAmount
                locale={locale}
                giving={custom && { min: custom.min, max: custom.max }}
              />
            ) : (
              <label>
                {t.donationAmountRp}
                <input name="amount" value={selectedTier?.price} readOnly />
              </label>
            )}
            <label className="check">
              <input type="checkbox" name="anonymous" />{" "}
              {t.showMeAsAnonymousIfA}
            </label>
            <button type="submit">
              {locale === "id" ? "Simulasikan donasi" : "Simulate donation"}
            </button>
          </form>
        </div>
      ) : ready ? (
        <div className="split">
          <div className="payment-box">
            <h2>
              {locale === "id" ? "Donasi melalui QRIS" : "Donate with QRIS"}
            </h2>
            <p>
              {locale === "id"
                ? "Isi data donatur terlebih dahulu. QRIS resmi dan formulir bukti pembayaran akan tampil di halaman berikutnya."
                : "Enter your donor details first. The official QRIS and payment-proof form appear on the next page."}
            </p>
          </div>
          <DonationForm
            locale={locale}
            tier={selectedTier?.name ?? CUSTOM_SLUG}
            giving={custom && { min: custom.min, max: custom.max }}
            idempotencyKey={randomUUID()}
          />
        </div>
      ) : (
        <p className="checkout-warning">{t.donationsAreNotOpenYetOfficial}</p>
      )}
      <Link href="/">← {t.backToHome}</Link>
    </main>
  );
}
