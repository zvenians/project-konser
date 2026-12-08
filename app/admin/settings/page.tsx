import { staffPage } from "@/lib/admin-access";
import { getLocale } from "@/lib/i18n";
import { demoModeEnabled } from "@/lib/demo-config";
import { DemoReset } from "@/components/demo-reset";
import { productionReadiness } from "@/lib/production-readiness";
import { readinessChecks } from "@/lib/readiness-policy";
import { recordReadiness } from "@/lib/readiness-actions";

export default async function Settings({ searchParams }: { searchParams: Promise<{ demoReset?: string }> }) {
  await staffPage("settings");
  const [locale, params] = await Promise.all([getLocale(), searchParams]);
  const en = locale === "en";
  const demo = demoModeEnabled();
  const readiness = demo ? null : await Promise.all([productionReadiness("VENUE"),productionReadiness("LIVESTREAM"),productionReadiness("DONATION")]);
  return <main className="ops-page"><h1>{en ? "Settings" : "Pengaturan"}</h1>
    <section className="panel"><h2>{en ? "Payment method" : "Metode pembayaran"}</h2>
      <strong>QRIS {en ? "static" : "statis"}</strong><p>PANITIA PEMB GMAHK SUMBUL · NMID ID1026651208708</p>
      <p>{en ? "Match each proof of payment with the merchant transaction history." : "Cocokkan setiap bukti pembayaran dengan riwayat transaksi merchant."}</p>
    </section>
    {readiness && <section className="panel">
      <h2>{en?"Production readiness":"Kesiapan production"}</h2>
      <p>{en?"Sales remain closed until all checks for the purchase type pass. Livestream checks do not block venue tickets. Verification expires after seven days.":"Penjualan tetap ditutup sampai seluruh pemeriksaan jenis pembelian terpenuhi. Kendala livestream tidak menghambat tiket fisik. Verifikasi berlaku tujuh hari."}</p>
      <div className="table-scroll"><table><thead><tr><th>{en?"Purchase type":"Jenis pembelian"}</th><th>Status</th><th>{en?"Open checks":"Pemeriksaan tertunda"}</th></tr></thead><tbody>
        {readiness.map((item,index)=><tr key={index}><th>{[en?"Venue tickets":"Tiket fisik","Livestream",en?"Donations":"Donasi"][index]}</th><td>{item.ready?(en?"Ready":"Siap"):(en?"Blocked":"Tertutup")}</td><td>{item.missing.length}</td></tr>)}
      </tbody></table></div>
      <p>{en?"Provider configuration and the production transaction switch are also checked by the server. A checkbox alone cannot open sales.":"Server juga memeriksa konfigurasi provider dan aktivasi transaksi production. Centang verifikasi saja tidak membuka penjualan."}</p>
      {Object.entries(readinessChecks).map(([key,label])=>{
        const row=readiness[0].checks.find(item=>item.key===key);
        return <details key={key}><summary>{label[en?1:0]} — {row?.verified && row.expires_at && new Date(row.expires_at)>new Date()?(en?"Verified":"Terverifikasi"):(en?"Pending":"Belum terverifikasi")}</summary>
          <form action={recordReadiness}><input type="hidden" name="key" value={key}/><label>{en?"Test evidence reference (no secrets)":"Referensi bukti pengujian (tanpa secret)"}<textarea name="evidence" required minLength={20} maxLength={1000} defaultValue={row?.evidence??""}/></label>
          <label>{en?"Decision":"Keputusan"}<select name="verified"><option value="false">{en?"Not verified / revoke":"Belum terverifikasi / cabut"}</option><option value="true">{en?"Verified in the required environment":"Terverifikasi pada lingkungan yang disyaratkan"}</option></select></label>
          <label className="check"><input type="checkbox" name="confirmed"/>{en?"I reviewed the real evidence; a mocked test is not production delivery proof.":"Saya sudah memeriksa bukti nyata; pengujian tiruan bukan bukti pengiriman production."}</label><button>{en?"Save verification":"Simpan verifikasi"}</button></form></details>;
      })}
    </section>}
    {demo && <section className="dashboard-section">
      <h2>{en ? "Demo data" : "Data demo"}</h2>
      {params.demoReset === "1" && <p role="status">{en ? "Demo data restored." : "Data demo dipulihkan."}</p>}
      <DemoReset locale={locale} />
    </section>}
  </main>;
}
