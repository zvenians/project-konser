import { staffPage } from "@/lib/admin-access";
import { getLocale } from "@/lib/i18n";
import { Download } from "lucide-react";

export default async function Reports() {
  await staffPage("finance");
  const en = (await getLocale()) === "en";
  const reports = [
    ["orders", en ? "Ticket orders" : "Pesanan tiket"],
    ["venue", en ? "Venue tickets" : "Tiket venue"],
    ["venue-capacity", en ? "Venue capacity and inventory" : "Kapasitas dan stok venue"],
    ["livestream", "Livestream"],
    ["donations", en ? "Donations" : "Donasi"],
  ];
  return <main className="ops-page"><h1>{en ? "Reports" : "Laporan"}</h1>
    <div className="record-list">{reports.map(([key, label]) => <div className="record" key={key}><strong>{label}</strong><a className="secondary-button" href={"/api/admin/reports?kind=" + key}><Download aria-hidden size={16} /> CSV</a></div>)}</div>
  </main>;
}
