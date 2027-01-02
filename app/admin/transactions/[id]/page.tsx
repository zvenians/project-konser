import "../transactions.css";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { currentUser } from "@/lib/auth";
import { hasCapability } from "@/lib/permissions";
import { demoModeEnabled } from "@/lib/demo-config";
import { getLocale } from "@/lib/i18n";
import {
  findTransaction,
  nextTransaction,
  transactionKind,
} from "@/lib/admin-transactions";
import {
  parseTransactionFilters,
  transactionFilterQuery,
  transactionLabels,
  type TransactionSearch,
} from "@/lib/qris-review";
import { PaymentReviewActions } from "@/components/payment-review-actions";
import { revokeGuestAccess } from "@/lib/order-token-actions";
import { db } from "@/lib/db";
import { AdminActionFeedback } from "@/components/admin-action-feedback";
import { StatusRefresh } from "@/components/status-refresh";
import { deliveryStatus } from "@/lib/delivery-labels";

export default async function TransactionDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<TransactionSearch>;
}) {
  const user = await currentUser();
  if (!user) redirect("/admin/login");
  if (!hasCapability(user.role, "finance")) redirect("/admin");
  const id = z.uuid().safeParse((await params).id);
  if (!id.success) notFound();
  const [locale, search, row] = await Promise.all([
    getLocale(),
    searchParams,
    findTransaction(demoModeEnabled(), id.data),
  ]);
  if (!row) notFound();

  const en = locale === "en";
  const labels = transactionLabels[locale];
  const filterState = parseTransactionFilters(search);
  const filters = transactionFilterQuery(filterState);
  const nextId = await nextTransaction(demoModeEnabled(), filterState, row.id);
  const nextHref = nextId
    ? `/admin/transactions/${nextId}?${transactionFilterQuery({ ...filterState, cursor: "" })}`
    : null;
  const anchor =
    filterState.status !== "ALL" && filterState.status !== row.status
      ? filterState.cursor || row.id
      : row.id;
  const formatMoney = new Intl.NumberFormat(en ? "en-ID" : "id-ID", {
    style: "currency",
    currency: "IDR",
    maximumFractionDigits: 0,
  });
  const formatDate = new Intl.DateTimeFormat(en ? "en-GB" : "id-ID", {
    dateStyle: "medium",
    timeStyle: "medium",
    timeZone: "Asia/Jakarta",
  });
  const proofUrl = row.proof_id
    ? `/api/admin/payment-proofs/${row.proof_id}`
    : null;
  const result =
    search.result === "approve" && row.status === "CONFIRMED"
      ? en
        ? "Payment verified."
        : "Pembayaran terverifikasi."
      : search.result === "reject" && row.status === "REJECTED"
        ? en
          ? "Payment proof rejected."
          : "Bukti pembayaran ditolak."
        : null;

  const fields = [
    [en ? "Buyer / donor" : "Pembeli / donatur", row.name],
    ["Email", row.email],
    ["WhatsApp", row.phone],
    [en ? "Type" : "Jenis", labels[transactionKind(row)]],
    [en ? "Package" : "Paket", row.category],
    [
      en ? "Expected amount" : "Nominal tagihan",
      formatMoney.format(Number(row.total)),
    ],
    [
      en ? "Amount received" : "Nominal diterima",
      row.merchant_amount !== null
        ? formatMoney.format(Number(row.merchant_amount))
        : null,
    ],
    [en ? "Created (WIB)" : "Dibuat (WIB)", formatDate.format(row.created_at)],
    [
      en ? "Proof submitted (WIB)" : "Bukti diunggah (WIB)",
      row.submitted_at && formatDate.format(row.submitted_at),
    ],
    [
      en ? "Merchant transaction (WIB)" : "Transaksi merchant (WIB)",
      row.merchant_paid_at && formatDate.format(row.merchant_paid_at),
    ],
    [
      en ? "Reviewed (WIB)" : "Diperiksa (WIB)",
      row.reviewed_at && formatDate.format(row.reviewed_at),
    ],
    [en ? "Payment reference" : "Referensi pembayaran", row.reference],
    [en ? "Rejection reason" : "Alasan penolakan", row.rejection_reason],
  ];

  const facts = (
    <dl className="qris-review-facts">
      {fields
        .filter(([, value]) => value !== null && value !== "")
        .map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
    </dl>
  );
  const deliveries =
    row.status === "CONFIRMED"
      ? await db()`SELECT channel,status FROM delivery_jobs
    WHERE (order_id=${row.id} OR donation_id=${row.id}) AND right(kind,4)<>'_OTP' ORDER BY channel,created_at DESC,id DESC`
      : [];
  const [issuance] =
    row.source_type === "ORDER" && row.status === "CONFIRMED"
      ? await db()`SELECT count(*)::int AS issued
    FROM ticket_inventory t JOIN ticket_allocations a ON a.ticket_id=t.id JOIN order_items i ON i.id=a.item_id
    WHERE i.order_id=${row.id} AND t.status='SOLD' AND t.is_demo=${demoModeEnabled()}`
      : [{ issued: 0 }];

  return (
    <main className="dashboard-section qris-admin-transactions">
      <nav
        className="qris-detail-navigation"
        aria-label={en ? "Transaction navigation" : "Navigasi transaksi"}
      >
        <Link href={`/admin/transactions?${filters}#transaction-${anchor}`}>
          {en ? "Back to transactions" : "Kembali ke transaksi"}
        </Link>
        {nextHref ? (
          <Link className="secondary-button" href={nextHref}>
            {en ? "Next transaction" : "Transaksi berikutnya"}
          </Link>
        ) : (
          <span>
            {en ? "End of filtered queue" : "Akhir antrean terfilter"}
          </span>
        )}
      </nav>
      <div className="ops-page-heading">
        <h1>
          {en ? "Transaction" : "Transaksi"} #{row.id.slice(0, 8).toUpperCase()}
        </h1>
        <span className="status" data-status={row.status}>
          {labels[row.status]}
        </span>
      </div>
      {row.name && (
        <p className="ops-page-description">
          {row.name}
          {row.category ? ` · ${row.category}` : ""}
        </p>
      )}
      {result && (
        <AdminActionFeedback
          id={`review-${row.id}-${row.status}`}
          message={result}
        />
      )}
      {result && (
        <p role="status" className="qris-review-success">
          {result}{" "}
          {nextHref && (
            <Link href={nextHref}>
              {en ? "Review next transaction" : "Periksa transaksi berikutnya"}
            </Link>
          )}
        </p>
      )}
      {row.status === "CONFIRMED" && (
        <section
          className="panel"
          aria-label={en ? "Fulfillment" : "Penerbitan dan pengiriman"}
        >
          <h2>{en ? "Payment approved" : "Pembayaran disetujui"}</h2>
          {row.source_type === "ORDER" && (
            <p>
              {en ? "PDF tickets issued" : "Tiket PDF diterbitkan"}:{" "}
              <strong>{issuance.issued}</strong>
            </p>
          )}
          <ul>
            {deliveries.map((job, index) => (
              <li key={`${job.channel}-${index}`}>
                {job.channel === "EMAIL" ? "Email" : "WhatsApp"} ·{" "}
                {deliveryStatus(job.status, locale)}
              </li>
            ))}
          </ul>
          <p>
            {en
              ? "Ticket access remains available while delivery is processed or retried."
              : "Tiket tetap dapat diakses saat pengiriman diproses atau dicoba ulang."}
          </p>
          <Link href="/admin/deliveries">
            {en ? "Manage delivery" : "Kelola pengiriman"}
          </Link>
          <StatusRefresh
            locale={locale}
            settled={
              deliveries.length > 0 &&
              deliveries.every((job) =>
                ["DELIVERED", "READ", "FAILED", "UNKNOWN"].includes(job.status),
              )
            }
          />
        </section>
      )}
      {proofUrl && row.proof_id ? (
        <PaymentReviewActions
          min={new Date(row.created_at).toISOString()}
          max={new Date(row.expires_at).toISOString()}
          sourceId={row.id}
          sourceType={row.source_type}
          proofId={row.proof_id}
          proofUrl={proofUrl}
          total={Number(row.total)}
          locale={locale}
          returnFilters={filters}
          reviewable={row.status === "REVIEW"}
          transactionFacts={facts}
        />
      ) : (
        <section className="panel">
          <h2>{en ? "Transaction details" : "Rincian transaksi"}</h2>
          <p className="ops-page-description">
            {en
              ? "No payment proof has been submitted for this transaction."
              : "Belum ada bukti pembayaran untuk transaksi ini."}
          </p>
          {facts}
        </section>
      )}
      <section className="qris-review-other-actions">
        <Link href="/admin/reconciliation">
          {en ? "Record a payment exception" : "Catat kasus pembayaran"}
        </Link>
        {user.role === "ADMIN" && (
          <details>
            <summary>
              {en ? "Revoke tracking link" : "Cabut tautan pelacakan"}
            </summary>
            <p>
              {en
                ? "This revokes guest tracking access; verified email claims remain a separate recovery method."
                : "Tindakan ini mencabut akses pelacakan tamu; klaim email terverifikasi tetap menjadi jalur pemulihan terpisah."}
            </p>
            <form action={revokeGuestAccess}>
              <input type="hidden" name="id" value={row.id} />
              <input type="hidden" name="scope" value={row.source_type} />
              <label>
                {en ? "Reason" : "Alasan"}
                <textarea
                  name="reason"
                  minLength={8}
                  maxLength={500}
                  required
                />
              </label>
              <button>{en ? "Revoke link" : "Cabut tautan"}</button>
            </form>
          </details>
        )}
      </section>
    </main>
  );
}
