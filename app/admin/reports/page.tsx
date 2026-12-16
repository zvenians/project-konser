import { financialSummary, labels } from "./ledger";
import { adminMoney } from "@/lib/admin-view";
import { demoModeEnabled } from "@/lib/demo-config";
import { staffPage } from "@/lib/admin-access";
import { getLocale } from "@/lib/i18n";
import { Download } from "lucide-react";

export default async function Reports() {
  await staffPage("finance");
  const locale = await getLocale();
  const en = locale === "en";
  const rows = await financialSummary(demoModeEnabled());
  const names = labels(en);
  const reports = [
    ["summary", en ? "Financial summary" : "Ringkasan keuangan"],
    ["orders", en ? "Ticket orders" : "Pesanan tiket"],
    ["venue", en ? "Venue tickets" : "Tiket venue"],
    [
      "venue-capacity",
      en ? "Venue capacity and inventory" : "Kapasitas dan stok venue",
    ],
    ["livestream", "Livestream"],
    ["donations", en ? "Donations" : "Donasi"],
  ];
  return (
    <main className="ops-page">
      <h1>{en ? "Reports" : "Laporan"}</h1>
      <p>
        {en
          ? "Verified receipts must match the bank amount and ticket lines. Anonymous gifts are included. Unique donors are counted across sources by known email or account."
          : "Penerimaan terverifikasi harus cocok dengan nominal bank dan rincian tiket. Donasi anonim sudah termasuk. Donatur unik dihitung lintas sumber berdasarkan email atau akun yang diketahui."}
      </p>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              {(en
                ? [
                    "Source",
                    "Verified receipts",
                    "Pending",
                    "Ticket refunds",
                    "Refunded or withdrawn gifts",
                    "Unreconciled verified",
                    "Of which anonymous (verified)",
                    "Unique donors",
                  ]
                : [
                    "Sumber",
                    "Penerimaan terverifikasi",
                    "Menunggu",
                    "Pengembalian tiket",
                    "Donasi dikembalikan atau ditarik",
                    "Terverifikasi belum cocok",
                    "Anonim (termasuk penerimaan)",
                    "Donatur unik",
                  ]
              ).map((h) => (
                <th scope="col" key={h}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[
              ...Object.entries(names).filter(([key]) => key !== "total"),
              ...(rows.some((r) => r.channel === "unallocated")
                ? [["unallocated", en ? "Unallocated" : "Belum dialokasikan"]]
                : []),
              ["total", "Total"],
            ].map(([key, label]) => {
              const item = rows.find((row) => row.channel === key);
              return (
                <tr key={key}>
                  <th scope="row">{label}</th>
                  {[
                    "actual",
                    "pending",
                    "refunded",
                    "excluded",
                    "unmatched",
                    "anonymous",
                  ].map((field) => (
                    <td key={field}>
                      {adminMoney(item?.[field] ?? 0, locale)}
                    </td>
                  ))}
                  <td>{item?.donors ?? 0}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="record-list">
        {reports.map(([key, label]) => (
          <div className="record" key={key}>
            <strong>{label}</strong>
            <a
              className="secondary-button"
              href={"/api/admin/reports?kind=" + key}
            >
              <Download aria-hidden size={16} /> CSV
            </a>
          </div>
        ))}
      </div>
    </main>
  );
}
