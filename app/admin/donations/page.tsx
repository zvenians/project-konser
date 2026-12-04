import Link from "next/link";
import { staffPage } from "@/lib/admin-access";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { getLocale } from "@/lib/i18n";
import { adminMoney, dateWib, pageNumber } from "@/lib/admin-view";
import { secondaryStatus } from "@/lib/secondary-messages";

export default async function Donations({ searchParams }: { searchParams: Promise<{ q?: string; page?: string }> }) {
  await staffPage("finance");
  const [locale, params] = await Promise.all([getLocale(), searchParams]);
  const en = locale === "en";
  const demo = demoModeEnabled();
  const search = (params.q ?? "").slice(0, 120).trim();
  const page = pageNumber(params.page);
  const [summary, rows] = await Promise.all([
    db()`SELECT status,count(*)::integer AS count,COALESCE(sum(amount),0) AS total FROM donations WHERE is_demo=${demo} GROUP BY status`,
    db()`SELECT id, donor_name, amount, status, anonymous, created_at FROM donations
      WHERE is_demo=${demo} AND (${!search} OR donor_name ILIKE ${"%" + search + "%"} OR id::text ILIKE ${search + "%"})
      ORDER BY created_at DESC,id DESC LIMIT 26 OFFSET ${(page - 1) * 25}`,
  ]);
  const pageLink = (value: number) => "/admin/donations?" + new URLSearchParams({ q: search, page: String(value) });
  return <main className="ops-page">
    <h1>{en ? "Donations" : "Donasi"}</h1>
    <div className="metric-grid">{summary.map((item) => <div key={item.status}><span>{secondaryStatus(locale, item.status)} · {item.count}</span><strong>{adminMoney(item.total, locale)}</strong></div>)}</div>
    <p className="ops-links"><Link href="/admin/transactions?kind=DONATION&status=ALL">{en ? "Review QRIS payments" : "Verifikasi pembayaran QRIS"}</Link><a href="/api/admin/reports?kind=donations">{en ? "Download CSV" : "Unduh CSV"}</a></p>
    <form method="get" className="order-filter"><label>{en ? "Donor name or ID" : "Nama donatur atau ID"}<input name="q" maxLength={120} defaultValue={search} /></label><button>{en ? "Search" : "Cari"}</button></form>
    {rows.length === 0 ? <p className="empty">{en ? "No donations found." : "Tidak ada donasi yang cocok."}</p> : <div className="table-scroll"><table>
      <thead><tr><th scope="col">{en ? "Donor" : "Donatur"}</th><th scope="col">{en ? "Amount" : "Nominal"}</th><th scope="col">Status</th><th scope="col">{en ? "Time" : "Waktu"}</th></tr></thead>
      <tbody>{rows.slice(0, 25).map((row) => <tr key={row.id}><th scope="row">{row.anonymous ? (en ? "Anonymous" : "Anonim") : row.donor_name}<br /><small>#{String(row.id).slice(0, 8).toUpperCase()}</small></th><td>{adminMoney(row.amount, locale)}</td><td>{secondaryStatus(locale, row.status)}</td><td>{dateWib(row.created_at, locale)}</td></tr>)}</tbody>
    </table></div>}
    <nav aria-label={en ? "Pages" : "Halaman"} className="pagination">
      {page > 1 && <Link href={pageLink(page - 1)}>{en ? "Previous" : "Sebelumnya"}</Link>}
      <span>{en ? "Page" : "Halaman"} {page}</span>
      {rows.length > 25 && <Link href={pageLink(page + 1)}>{en ? "Next" : "Berikutnya"}</Link>}
    </nav>
  </main>;
}
