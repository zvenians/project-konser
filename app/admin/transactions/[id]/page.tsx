import "../transactions.css";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { currentUser } from "@/lib/auth";
import { hasCapability } from "@/lib/permissions";
import { demoModeEnabled } from "@/lib/demo-config";
import { getLocale } from "@/lib/i18n";
import { findTransaction, transactionKind } from "@/lib/admin-transactions";
import {
  parseTransactionFilters,
  transactionFilterQuery,
  transactionLabels,
  type TransactionSearch,
} from "@/lib/qris-review";
import { PaymentReviewActions } from "@/components/payment-review-actions";
import { revokeGuestAccess } from "@/lib/order-token-actions";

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
    timeStyle: "short",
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

  return (
    <div className="dashboard-section qris-admin-transactions">
      <Link href={`/admin/transactions?${filters}#transaction-${anchor}`}>
        {en ? "Back to transactions" : "Kembali ke transaksi"}
      </Link>
      <h1>
        {en ? "Transaction" : "Transaksi"} #{row.id.slice(0, 8).toUpperCase()}
      </h1>
      {result && (
        <p role="status" className="status">
          {result}
        </p>
      )}
      <p>
        <span className="status">{labels[row.status]}</span>
      </p>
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
      {proofUrl && row.proof_id && (
        <PaymentReviewActions
          sourceId={row.id}
          sourceType={row.source_type}
          proofId={row.proof_id}
          proofUrl={proofUrl}
          total={Number(row.total)}
          locale={locale}
          returnFilters={filters}
          reviewable={row.status === "REVIEW"}
        />
      )}
      <Link href="/admin/reconciliation">{en?"Record a payment exception":"Catat kasus pembayaran"}</Link>
      {user.role==="ADMIN"&&<details><summary>{en?"Revoke tracking link":"Cabut tautan pelacakan"}</summary><p>{en?"This revokes guest tracking access; verified email claims remain a separate recovery method.":"Tindakan ini mencabut akses pelacakan tamu; klaim email terverifikasi tetap menjadi jalur pemulihan terpisah."}</p><form action={revokeGuestAccess}><input type="hidden" name="id" value={row.id}/><input type="hidden" name="scope" value={row.source_type}/><label>{en?"Reason":"Alasan"}<textarea name="reason" minLength={8} maxLength={500} required/></label><button>{en?"Revoke link":"Cabut tautan"}</button></form></details>}
    </div>
  );
}
