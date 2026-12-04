import { staffPage } from "@/lib/admin-access";
import { getLocale } from "@/lib/i18n";
import { demoModeEnabled } from "@/lib/demo-config";
import { DemoReset } from "@/components/demo-reset";

export default async function Settings({ searchParams }: { searchParams: Promise<{ demoReset?: string }> }) {
  await staffPage("settings");
  const [locale, params] = await Promise.all([getLocale(), searchParams]);
  const en = locale === "en";
  const demo = demoModeEnabled();
  return <main className="ops-page"><h1>{en ? "Settings" : "Pengaturan"}</h1>
    <section className="panel"><h2>{en ? "Payment method" : "Metode pembayaran"}</h2>
      <strong>QRIS {en ? "static" : "statis"}</strong><p>PANITIA PEMB GMAHK SUMBUL · NMID ID1026651208708</p>
      <p>{en ? "Match each proof of payment with the merchant transaction history." : "Cocokkan setiap bukti pembayaran dengan riwayat transaksi merchant."}</p>
    </section>
    {demo && <section className="dashboard-section">
      <h2>{en ? "Demo data" : "Data demo"}</h2>
      {params.demoReset === "1" && <p role="status">{en ? "Demo data restored." : "Data demo dipulihkan."}</p>}
      <DemoReset locale={locale} />
    </section>}
  </main>;
}
