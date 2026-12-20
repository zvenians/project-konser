import "./transactions.css";
import Link from "next/link";
import { redirect } from "next/navigation";
import { currentUser } from "@/lib/auth";
import { hasCapability } from "@/lib/permissions";
import { demoModeEnabled } from "@/lib/demo-config";
import { getLocale } from "@/lib/i18n";
import {
  listTransactions,
  countTransactions,
  transactionKind,
  transactionPageSize,
} from "@/lib/admin-transactions";
import {
  parseTransactionFilters,
  transactionFilterQuery,
  transactionLabels,
  type TransactionSearch,
} from "@/lib/qris-review";
import { releaseExpired } from "@/app/actions";

const path = "/admin/transactions";

export default async function TransactionsPage({
  searchParams,
}: {
  searchParams: Promise<TransactionSearch>;
}) {
  const user = await currentUser();
  if (!user) redirect("/admin/login");
  if (!hasCapability(user.role, "finance")) redirect("/admin");

  const locale = await getLocale();
  const en = locale === "en";
  const labels = transactionLabels[locale];
  const raw = await searchParams;
  const filters = parseTransactionFilters(raw);
  const invalid =
    Array.isArray(raw.from) ||
    Array.isArray(raw.to) ||
    !!((raw.from && !filters.from) || (raw.to && !filters.to));
  const reversed = !!(filters.from && filters.to && filters.from > filters.to);
  if (reversed) [filters.from, filters.to] = [filters.to, filters.from];
  const [results, counts] = await Promise.all([
    listTransactions(demoModeEnabled(), filters),
    countTransactions(demoModeEnabled(), filters),
  ]);
  if (filters.page > 1 && !results.length)
    redirect(
      `${path}?${transactionFilterQuery({ ...filters, page: 1, cursor: "" })}`,
    );
  const rows = results.slice(0, transactionPageSize);
  const formatMoney = new Intl.NumberFormat(en ? "en-ID" : "id-ID", {
    style: "currency",
    currency: "IDR",
    maximumFractionDigits: 0,
  });
  const formatDate = new Intl.DateTimeFormat(en ? "en-GB" : "id-ID", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Jakarta",
  });

  return (
    <main className="dashboard-section qris-admin-transactions">
      {invalid && (
        <p role="alert">
          {en
            ? "Check invalid or repeated date filters. Invalid dates were ignored."
            : "Periksa tanggal yang tidak valid atau ganda. Tanggal yang salah diabaikan."}
        </p>
      )}
      {reversed && (
        <p role="alert">
          {en
            ? "Dates were reversed. Showing the earlier date first."
            : "Tanggal awal dan akhir tertukar. Kami sudah mengurutkannya."}
        </p>
      )}
      <div className="ops-page-heading">
        <div>
          <h1>{en ? "Transactions" : "Transaksi"}</h1>
          <p className="ops-page-description">
            {en
              ? "Review ticket payments and donations against merchant records."
              : "Periksa pembayaran tiket dan donasi dengan riwayat merchant."}
          </p>
        </div>
        <span className="ops-result-total">
          {counts[filters.status as keyof typeof counts].toLocaleString(
            en ? "en-GB" : "id-ID",
          )}{" "}
          {en ? "transactions" : "transaksi"}
        </span>
      </div>
      <nav
        className="ops-status-tabs"
        aria-label={
          en ? "Filter by transaction status" : "Filter status transaksi"
        }
      >
        {(
          [
            "REVIEW",
            "PENDING",
            "CONFIRMED",
            "REJECTED",
            "REFUNDED",
            "CLOSED",
            "ALL",
          ] as const
        ).map((status) => (
          <Link
            key={status}
            href={`${path}?${transactionFilterQuery({ ...filters, status, page: 1, cursor: "" })}`}
            aria-current={filters.status === status ? "page" : undefined}
          >
            {labels[status]}
            <span>{counts[status].toLocaleString(en ? "en-GB" : "id-ID")}</span>
          </Link>
        ))}
      </nav>
      <form method="get" action={path} className="order-filter">
        <input type="hidden" name="status" value={filters.status} />
        <label>
          {en ? "Find transaction" : "Cari transaksi"}
          <input
            name="q"
            maxLength={100}
            defaultValue={filters.q}
            placeholder={en ? "Name, ID, reference" : "Nama, ID, referensi"}
          />
        </label>
        <label>
          {en ? "Type" : "Jenis"}
          <select name="kind" defaultValue={filters.kind}>
            {(["ALL", "VENUE", "LIVESTREAM", "DONATION"] as const).map(
              (kind) => (
                <option key={kind} value={kind}>
                  {labels[kind]}
                </option>
              ),
            )}
          </select>
        </label>
        <label>
          {en
            ? "Proof received or created from (WIB)"
            : "Bukti diterima atau dibuat mulai (WIB)"}
          <input type="date" name="from" defaultValue={filters.from} />
        </label>
        <label>
          {en ? "To (WIB)" : "Sampai (WIB)"}
          <input type="date" name="to" defaultValue={filters.to} />
        </label>
        <label>
          {en ? "Order" : "Urutkan"}
          <select name="sort" defaultValue={filters.sort}>
            <option value="newest">{en ? "Newest" : "Terbaru"}</option>
            <option value="oldest">{en ? "Oldest" : "Terlama"}</option>
          </select>
        </label>
        <button type="submit">
          {en ? "Apply filters" : "Terapkan filter"}
        </button>
      </form>
      {user.role === "ADMIN" && (
        <form action={releaseExpired}>
          {/^\d+$/.test(String((await searchParams).released)) && (
            <p role="status">
              {en ? "Expired orders released" : "Pesanan yang stoknya dilepas"}:{" "}
              {String((await searchParams).released)}
            </p>
          )}
          <label>
            <input type="checkbox" name="confirmed" required />
            {en
              ? "Only unpaid or rejected orders past their deadline. Orders under review stay reserved."
              : "Saya hanya melepas stok pesanan yang lewat batas waktu dan belum dibayar atau buktinya ditolak. Pesanan yang sedang diperiksa tetap aman."}
          </label>
          <button type="submit" className="secondary-button">
            {en
              ? "Release expired reservations"
              : "Lepaskan stok pesanan yang melewati batas waktu"}
          </button>
        </form>
      )}
      {results.length === 0 ? (
        <p className="empty">
          {en
            ? "No transactions match these filters."
            : "Tidak ada transaksi yang cocok dengan filter."}
        </p>
      ) : (
        <div
          className="table-scroll"
          tabIndex={0}
          role="region"
          aria-label={en ? "Transaction results" : "Hasil transaksi"}
        >
          <table>
            <thead>
              <tr>
                {[
                  en ? "Transaction" : "Transaksi",
                  en ? "Type" : "Jenis",
                  en ? "Amount" : "Nominal",
                  "Status",
                  en ? "Time (WIB)" : "Waktu (WIB)",
                ].map((label) => (
                  <th key={label} scope="col">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={row.id} id={`transaction-${row.id}`}>
                  <td>
                    <Link
                      href={`${path}/${row.id}?${transactionFilterQuery({ ...filters, cursor: rows[index + 1]?.id ?? rows[index - 1]?.id ?? row.id })}`}
                    >
                      <strong>
                        {row.name ||
                          (en ? "View transaction" : "Lihat transaksi")}
                      </strong>
                      <span className="transaction-ref">
                        #{row.id.slice(0, 8).toUpperCase()}
                      </span>
                    </Link>
                  </td>
                  <td>{labels[transactionKind(row)]}</td>
                  <td>{formatMoney.format(Number(row.total))}</td>
                  <td>
                    <span className="status" data-status={row.status}>
                      {labels[row.status]}
                    </span>
                  </td>
                  <td>
                    {row.submitted_at
                      ? en
                        ? "Proof received"
                        : "Bukti diterima"
                      : en
                        ? "Created"
                        : "Dibuat"}{" "}
                    {formatDate.format(row.submitted_at ?? row.created_at)} WIB
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <nav
        className="pagination"
        aria-label={en ? "Transaction pages" : "Halaman transaksi"}
      >
        {filters.page > 1 && (
          <Link
            href={`${path}?${transactionFilterQuery({ ...filters, page: filters.page - 1 })}`}
          >
            {en ? "Previous" : "Sebelumnya"}
          </Link>
        )}
        <span>
          {en ? "Page" : "Halaman"} {filters.page}
        </span>
        {results.length > transactionPageSize && (
          <Link
            href={`${path}?${transactionFilterQuery({ ...filters, page: filters.page + 1 })}`}
          >
            {en ? "Next" : "Berikutnya"}
          </Link>
        )}
      </nav>
    </main>
  );
}
