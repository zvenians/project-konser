import Link from "next/link";
import { staffPage } from "@/lib/admin-access";
import { hasCapability } from "@/lib/permissions";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { getLocale } from "@/lib/i18n";
import { adminMoney, dateWib, pageNumber } from "@/lib/admin-view";
import { secondaryStatus } from "@/lib/secondary-messages";
import { givingSettings } from "@/lib/giving-settings";
import {
  channel,
  channels,
  labels,
  filteredDonations,
  donationDetails,
} from "../reports/ledger";
import { Controls } from "./controls";
import "./giving.css";

export default async function Donations({
  searchParams,
}: {
  searchParams: Promise<{
    q?: string;
    page?: string;
    source?: string;
    history?: string;
  }>;
}) {
  const user = await staffPage("finance");
  const admin = hasCapability(user.role, "settings");
  const [locale, params] = await Promise.all([getLocale(), searchParams]);
  const en = locale === "en",
    demo = demoModeEnabled();
  const names = labels(en);
  const q = (params.q ?? "").slice(0, 120).trim(),
    history = (params.history ?? "").slice(0, 36);
  const page = pageNumber(params.page),
    source = channel(params.source);
  const [summary, rows, settings, log] = await Promise.all([
    db()`SELECT status,count(*) AS count,coalesce(sum(CASE WHEN status='VERIFIED' THEN CASE WHEN reconciled THEN received ELSE 0 END ELSE amount END),0) AS total
 FROM (${filteredDonations(demo, source, q, history)}) gifts GROUP BY status`,
    donationDetails(demo, source, q, history, (page - 1) * 25),
    admin ? givingSettings() : null,
    admin
      ? db()`SELECT a.id,a.created_at,u.name,a.details->>'reason' AS reason FROM audit_logs a LEFT JOIN users u ON u.id=a.actor_id WHERE a.action='UPDATE_GIVING' AND a.resource_id='giving' ORDER BY a.id DESC LIMIT 10`
      : [],
  ]);
  const filters = new URLSearchParams({ source, q, history });
  const pageLink = (value: number) =>
    "/admin/donations?" + filters + "&page=" + value;
  const money = (n: string) => adminMoney(n, locale);
  const time = (t: Date) => dateWib(t, locale);
  return (
    <main className="ops-page giving">
      <h1>{en ? "Donations" : "Donasi"}</h1>
      {settings && (
        <details>
          <summary>
            {en
              ? "Giving settings and payment reminders"
              : "Pengaturan donasi dan pengingat pembayaran"}
          </summary>
          <Controls en={en} settings={settings} />
          {log.length > 0 && (
            <>
              <h3>{en ? "Recent changes" : "Perubahan terakhir"}</h3>
              {log.map((a) => (
                <p key={a.id}>
                  {time(a.created_at)} · {a.name} · {a.reason}
                </p>
              ))}
            </>
          )}
        </details>
      )}
      <form method="get" className="order-filter">
        <label>
          {en ? "Source" : "Sumber"}
          <select name="source" defaultValue={source}>
            <option value="">{en ? "All" : "Semua"}</option>
            {channels.map((k) => (
              <option key={k} value={k}>
                {names[k]}
              </option>
            ))}
          </select>
        </label>
        <label>
          {en ? "Donor, email, ID or QRIS" : "Donatur, email, ID atau QRIS"}
          <input name="q" maxLength={120} defaultValue={q} />
        </label>
        {history && <input type="hidden" name="history" value={history} />}
        <button>{en ? "Search" : "Cari"}</button>
      </form>
      {history && <h2>{en ? "Donor history" : "Riwayat donatur"}</h2>}
      <p className="ops-links">
        <Link href="/admin/donations">
          {en ? "Reset filters" : "Hapus filter"}
        </Link>
        <Link href="/admin/transactions?kind=DONATION&status=ALL">
          {en ? "Review QRIS payments" : "Verifikasi pembayaran QRIS"}
        </Link>
        <a href={"/api/admin/reports?kind=donations&" + filters}>
          {en ? "Download filtered CSV" : "Unduh CSV sesuai filter"}
        </a>
      </p>
      <div className="metric-grid">
        {["VERIFIED", "PENDING", "REJECTED", "EXPIRED"].map((status) => {
          const item = summary.find((x) => x.status === status);
          return (
            <div key={status}>
              <span>
                {secondaryStatus(locale, status)} · {item?.count ?? 0}
              </span>
              <strong>{money(item?.total ?? "0")}</strong>
            </div>
          );
        })}
      </div>
      <p>
        {en
          ? "Verified amounts include matching bank receipts net of refunds and withdrawals. Counts include all records."
          : "Nominal terverifikasi hanya mencakup bukti bank yang cocok setelah pengembalian dan penarikan. Jumlah transaksi mencakup semua catatan."}
      </p>
      {rows.length === 0 ? (
        <p className="empty">
          {en ? "No donations found." : "Tidak ada donasi yang cocok."}
        </p>
      ) : (
        <div className="record-list">
          {rows.slice(0, 25).map((row) => {
            const review =
              "/admin/transactions/" + row.id + "?kind=DONATION&status=ALL";
            return (
              <article key={row.id} className="gift">
                <header>
                  <strong>
                    {row.donor_name}
                    {row.anonymous && (en ? " · Anonymous" : " · Anonim")}
                  </strong>
                  <span>
                    {names[row.channel as (typeof channels)[number]]} ·{" "}
                    {time(row.created_at)}
                  </span>
                  <strong>{money(row.amount)}</strong>
                </header>
                <p data-status={row.status}>
                  {secondaryStatus(locale, row.status)}
                  {row.status === "PENDING" &&
                    (row.submission_status === "SUBMITTED"
                      ? en
                        ? " · Proof under review"
                        : " · Bukti sedang diperiksa"
                      : en
                        ? " · Awaiting proof"
                        : " · Menunggu bukti")}
                  {row.moderated && (en ? " · Hidden" : " · Disembunyikan")}
                  {row.excluded_at
                    ? " · " +
                      (en
                        ? "Refunded or withdrawn"
                        : "Dikembalikan atau ditarik") +
                      " · " +
                      time(row.excluded_at)
                    : row.status === "VERIFIED" &&
                      !row.reconciled &&
                      (en ? " · Check bank receipt" : " · Periksa bukti bank")}
                </p>
                <details>
                  <summary>
                    {en
                      ? "Payment details and history"
                      : "Rincian pembayaran dan riwayat"}
                  </summary>
                  <p>
                    {row.id} · {row.donor_email ?? "—"} ·{" "}
                    {row.contribution_tier ?? "—"} ·{" "}
                    {row.event_title ?? row.event_id ?? "—"}
                  </p>
                  <p>
                    {en ? "Requested" : "Diajukan"} {money(row.amount)} ·{" "}
                    {en ? "Received" : "Diterima"}{" "}
                    {row.received ? money(row.received) : "—"} · QRIS{" "}
                    {row.qris_reference ?? "—"}{" "}
                    {row.merchant_paid_at && time(row.merchant_paid_at)}
                  </p>
                  <p>
                    {en ? "Proof" : "Bukti"} {row.submission_status ?? "—"}{" "}
                    {row.submitted_at && time(row.submitted_at)} ·{" "}
                    {en ? "Reviewer" : "Pemeriksa"} {row.reviewer ?? "—"}{" "}
                    {(row.reviewed_at || row.verified_at) &&
                      time(row.reviewed_at || row.verified_at)}
                  </p>
                  {row.source === "LIVE" && (
                    <p>
                      {row.publish
                        ? en
                          ? "Publication permitted"
                          : "Publikasi diizinkan"
                        : en
                          ? "No publication consent"
                          : "Tanpa izin publikasi"}
                    </p>
                  )}
                  {row.audit_history && <p>{row.audit_history}</p>}
                  {row.known && (
                    <Link
                      prefetch={false}
                      href={"/admin/donations?history=" + row.id}
                    >
                      {en ? "Donor history" : "Riwayat donatur"}
                    </Link>
                  )}
                  {admin && row.status === "VERIFIED" && (
                    <Controls
                      en={en}
                      donation={{
                        id: row.id,
                        live: row.source === "LIVE",
                        hidden: row.moderated,
                        excluded: !!row.excluded_at,
                      }}
                    />
                  )}
                </details>
                <Link prefetch={false} href={review}>
                  {en
                    ? "View proof and review QRIS"
                    : "Lihat bukti dan tinjau QRIS"}
                </Link>
              </article>
            );
          })}
        </div>
      )}
      <nav aria-label={en ? "Pages" : "Halaman"} className="pagination">
        {page > 1 && (
          <Link href={pageLink(page - 1)}>
            {en ? "Previous" : "Sebelumnya"}
          </Link>
        )}
        <span>
          {en ? "Page" : "Halaman"} {page}
        </span>
        {rows.length > 25 && (
          <Link href={pageLink(page + 1)}>{en ? "Next" : "Berikutnya"}</Link>
        )}
      </nav>
    </main>
  );
}
