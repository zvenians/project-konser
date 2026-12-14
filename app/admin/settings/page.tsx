import { staffPage } from "@/lib/admin-access";
import { getLocale } from "@/lib/i18n";
import { demoModeEnabled } from "@/lib/demo-config";
import { DemoReset } from "@/components/demo-reset";
import { readinessLabel } from "@/lib/readiness-labels";
import { productionReadiness } from "@/lib/production-readiness";
import {
  readinessChecks,
  readinessValidityDays,
  readinessReviewState,
} from "@/lib/readiness-policy";
import { recordReadiness } from "@/lib/readiness-actions";
import { isUatMode } from "@/lib/uat-policy";
import { UatReset } from "@/components/uat-reset";

export const maxDuration = 60;

export default async function Settings({
  searchParams,
}: {
  searchParams: Promise<{ demoReset?: string }>;
}) {
  await staffPage("settings");
  const [locale, params] = await Promise.all([getLocale(), searchParams]);
  const en = locale === "en";
  const demo = demoModeEnabled();
  const readiness = demo
    ? null
    : await Promise.all([
        productionReadiness("VENUE"),
        productionReadiness("LIVESTREAM"),
        productionReadiness("DONATION"),
        productionReadiness("LIVESTREAM", "playback"),
      ]);
  return (
    <main className="ops-page">
      <h1>{en ? "Settings" : "Pengaturan"}</h1>
      <section className="panel">
        <h2>{en ? "Payment method" : "Metode pembayaran"}</h2>
        <strong>QRIS {en ? "static" : "statis"}</strong>
        <p>PANITIA PEMB GMAHK SUMBUL · NMID ID1026651208708</p>
        <p>
          {en
            ? "Match each proof of payment with the merchant transaction history."
            : "Cocokkan setiap bukti pembayaran dengan riwayat transaksi merchant."}
        </p>
      </section>
      {readiness && (
        <section className="panel" id="readiness">
          <h2>{en ? "System checks" : "Kesiapan sistem"}</h2>
          <p>
            {en
              ? "Each purchase type requires valid verification. A reminder appears seven days before expiry. Renew based on actual evidence; existing expiry dates are preserved. Livestream checks do not block venue tickets."
              : "Cek setiap layanan sebelum tanggal batasnya. Perpanjang setelah diuji. Pemeriksaan penjualan tidak membatalkan tiket yang sudah dibeli. Untuk siaran, pastikan hasil uji masih berlaku sampai acara selesai."}
          </p>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>{en ? "Service" : "Layanan"}</th>
                  <th>Status</th>
                  <th>{en ? "Open checks" : "Pemeriksaan tertunda"}</th>
                </tr>
              </thead>
              <tbody>
                {readiness.map((item, index) => (
                  <tr key={index}>
                    <th>
                      {
                        [
                          en ? "Venue tickets" : "Tiket fisik",
                          "Livestream",
                          en ? "Donations" : "Donasi",
                          en ? "Live playback" : "Siaran langsung",
                        ][index]
                      }
                    </th>
                    <td>
                      {item.ready
                        ? en
                          ? "Ready"
                          : "Siap"
                        : en
                          ? "Blocked"
                          : "Tertutup"}
                    </td>
                    <td>
                      {item.missing.length ? (
                        <ul>
                          {item.missing.map((key) => (
                            <li key={key}>{readinessLabel(key, locale)}</li>
                          ))}
                        </ul>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p>
            {en
              ? "Provider configuration and the production transaction switch are also checked by the server. A checkbox alone cannot open sales."
              : "Sistem juga mengecek apakah pembayaran, penyimpanan, dan pengiriman sudah siap. Mencentang kotak saja tidak membuka penjualan."}
          </p>
          {Object.entries(readinessChecks).map(([key, label]) => {
            const row = readiness[0].checks.find((item) => item.key === key);
            const state = row ? readinessReviewState(row) : "pending";
            const states = {
              verified: en ? "Verified" : "Terverifikasi",
              expiring: en ? "Renew soon" : "Segera perpanjang",
              expired: en ? "Expired" : "Kedaluwarsa",
              pending: en ? "Pending" : "Belum terverifikasi",
            };
            return (
              <details key={key}>
                <summary>
                  {label[en ? 1 : 0]} — {states[state]}
                </summary>
                <p>
                  {en ? "Valid until" : "Berlaku sampai"}:{" "}
                  {row?.expires_at
                    ? new Intl.DateTimeFormat(en ? "en-GB" : "id-ID", {
                        timeZone: "Asia/Jakarta",
                        dateStyle: "medium",
                        timeStyle: "short",
                      }).format(new Date(row.expires_at)) + " WIB"
                    : "—"}
                </p>
                <form action={recordReadiness}>
                  <input type="hidden" name="key" value={key} />
                  <label>
                    {en
                      ? "Test evidence reference (no secrets)"
                      : "Bukti hasil uji (jangan tulis kata sandi atau kode akses)"}
                    <textarea
                      name="evidence"
                      required
                      minLength={20}
                      maxLength={1000}
                      defaultValue={row?.evidence ?? ""}
                    />
                  </label>
                  <label>
                    {en ? "Decision" : "Keputusan"}
                    <select
                      name="verified"
                      defaultValue={row?.verified ? "true" : "false"}
                    >
                      <option value="false">
                        {en
                          ? "Not verified / revoke"
                          : "Belum terverifikasi / cabut"}
                      </option>
                      <option value="true">
                        {en
                          ? "Verified in the required environment"
                          : "Terverifikasi pada lingkungan yang disyaratkan"}
                      </option>
                    </select>
                  </label>
                  <label>
                    {en
                      ? "Validity after review (days, maximum 90)"
                      : "Masa berlaku setelah pemeriksaan (hari, maksimal 90)"}
                    <input
                      name="validDays"
                      type="number"
                      min={1}
                      max={90}
                      required
                      defaultValue={readinessValidityDays()}
                    />
                  </label>
                  <label className="check">
                    <input type="checkbox" name="confirmed" />
                    {en
                      ? "I reviewed the real evidence; a mocked test is not production delivery proof."
                      : "Saya sudah memeriksa hasil uji langsung, termasuk bukti pengiriman jika diperlukan."}
                  </label>
                  <button>
                    {en ? "Save verification" : "Simpan verifikasi"}
                  </button>
                </form>
              </details>
            );
          })}
        </section>
      )}
      {demo && (
        <section className="dashboard-section">
          <h2>{en ? "Demo data" : "Data demo"}</h2>
          {params.demoReset === "1" && (
            <p role="status">
              {en ? "Demo data restored." : "Data demo dipulihkan."}
            </p>
          )}
          <DemoReset locale={locale} />
        </section>
      )}
      {isUatMode() && (
        <section className="panel">
          <h2>UAT</h2>
          <UatReset locale={locale} />
        </section>
      )}
    </main>
  );
}
