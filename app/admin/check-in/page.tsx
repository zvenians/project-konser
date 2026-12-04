import Link from "next/link";
import { staffPage } from "@/lib/admin-access";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { getLocale } from "@/lib/i18n";
import { dateWib, pageNumber } from "@/lib/admin-view";
import { DemoCheckIn } from "@/components/demo-check-in";

export default async function CheckIn({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  await staffPage("checkin");
  const [locale, params] = await Promise.all([getLocale(), searchParams]);
  const en = locale === "en";
  const demo = demoModeEnabled();
  const page = pageNumber(params.page);
  const [totals, history] = await Promise.all([
    db()`SELECT count(*)::integer AS total FROM ticket_checkins x JOIN ticket_inventory t ON t.id=x.ticket_id WHERE t.is_demo=${demo}`,
    db()`SELECT x.ticket_id, t.barcode, c.name AS category, u.name AS operator, x.checked_in_at
      FROM ticket_checkins x JOIN ticket_inventory t ON t.id=x.ticket_id JOIN ticket_classes c ON c.id=t.class_id
      LEFT JOIN users u ON u.id=x.checked_in_by WHERE t.is_demo=${demo}
      ORDER BY x.checked_in_at DESC, x.ticket_id DESC LIMIT 26 OFFSET ${(page - 1) * 25}`,
  ]);
  return <main className="ops-page">
    <h1>Check-in</h1>
    <p>{totals[0]?.total ?? 0} {en ? "tickets checked in" : "tiket sudah masuk"}</p>
    <DemoCheckIn locale={locale} demo={demo} />
    <section className="dashboard-section"><h2>{en ? "Entry history" : "Riwayat masuk"}</h2>
    {history.length ? <div className="table-scroll"><table><thead><tr>
      <th scope="col">{en ? "Ticket code" : "Kode tiket"}</th><th scope="col">{en ? "Category" : "Kategori"}</th><th scope="col">{en ? "Time" : "Waktu"}</th><th scope="col">{en ? "Staff" : "Petugas"}</th>
    </tr></thead><tbody>{history.slice(0, 25).map((row) => <tr key={row.ticket_id}><th scope="row">{row.barcode}</th><td>{row.category}</td><td>{dateWib(row.checked_in_at, locale)}</td><td>{row.operator ?? "—"}</td></tr>)}</tbody></table></div>
    : <p className="empty">{en ? "No check-ins recorded." : "Belum ada riwayat masuk."}</p>}
    <nav className="pagination" aria-label={en ? "History pages" : "Halaman riwayat"}>
      {page > 1 && <Link href={"/admin/check-in?page=" + (page - 1)}>{en ? "Previous" : "Sebelumnya"}</Link>}
      {history.length > 25 && <Link href={"/admin/check-in?page=" + (page + 1)}>{en ? "Next" : "Berikutnya"}</Link>}
    </nav>
    </section>
  </main>;
}
