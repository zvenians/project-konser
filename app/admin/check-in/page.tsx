import Link from "next/link";
import { staffPage } from "@/lib/admin-access";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { getLocale } from "@/lib/i18n";
import { dateWib, pageNumber } from "@/lib/admin-view";
import { DemoCheckIn } from "@/components/demo-check-in";
import { wibInputValue } from "@/lib/checkin-window";
import { CheckinWindowForm } from "./window-form";

export default async function CheckIn({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const staff = await staffPage("checkin");
  const [locale, params] = await Promise.all([getLocale(), searchParams]);
  const en = locale === "en";
  const demo = demoModeEnabled();
  const page = pageNumber(params.page);
  const [totals, history, events] = await Promise.all([
    db()`SELECT count(*)::integer AS total FROM ticket_checkins x JOIN ticket_inventory t ON t.id=x.ticket_id WHERE t.is_demo=${demo} AND t.status='SOLD'`,
    db()`SELECT x.ticket_id, t.barcode, c.name AS category, u.name AS operator, x.checked_in_at
      FROM ticket_checkins x JOIN ticket_inventory t ON t.id=x.ticket_id JOIN ticket_classes c ON c.id=t.class_id
      LEFT JOIN users u ON u.id=x.checked_in_by WHERE t.is_demo=${demo}
      ORDER BY x.checked_in_at DESC, x.ticket_id DESC LIMIT 26 OFFSET ${(page - 1) * 25}`,
    db()`SELECT id,title,checkin_opens_at,checkin_closes_at FROM events ORDER BY starts_at,id`,
  ]);
  return <main className="ops-page">
    <h1>Check-in</h1>
    <p>{totals[0]?.total ?? 0} {en ? "tickets checked in" : "tiket sudah masuk"}</p>
    <section className="panel">
      <h2>{en ? "Check-in window" : "Jadwal check-in"}</h2>
      <p>{en ? "Check-in follows this window independently of the concert schedule. Entry opens at the opening time and stops at the closing time. All times are WIB (UTC+7)." : "Check-in mengikuti jadwal ini secara terpisah dari jadwal konser. Masuk dimulai saat waktu buka dan berakhir saat waktu tutup. Semua waktu dalam WIB (UTC+7)."}</p>
      {events.length ? events.map((event) => <div key={event.id}>
        <h3>{event.title}</h3>
        <p>{en ? "Opens" : "Dibuka"}: {dateWib(event.checkin_opens_at, locale)}<br />
          {en ? "Closes" : "Ditutup"}: {dateWib(event.checkin_closes_at, locale)}</p>
        {staff.role === "ADMIN" && <CheckinWindowForm eventId={event.id} locale={locale}
          opensAt={wibInputValue(event.checkin_opens_at)} closesAt={wibInputValue(event.checkin_closes_at)} />}
      </div>) : <p>{en ? "No event configured." : "Belum ada acara yang dikonfigurasi."}</p>}
    </section>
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
