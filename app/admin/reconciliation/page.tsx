import { ReceiptComparison } from "@/components/receipt-comparison";
import { PaymentTime } from "@/components/payment-time";
import { VerifiedLink } from "./verified-link";
import { Reservations, OrderSnapshot, wib } from "./reservations";
import { expireReservations } from "@/lib/orders";
import { formatRupiah } from "@/lib/locale-format";
import { RecoveredLink } from "@/components/recovered-link";
import Link from "next/link";
import { staffPage } from "@/lib/admin-access";
import { getLocale } from "@/lib/i18n";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import {
  correctReceipt,
  reviewRefund,
  recordAlternative,
  reopenLatePayment,
  recordPaymentException,
  resolvePaymentException,
} from "@/lib/payment-exception-actions";

export default async function Reconciliation({
  searchParams,
}: {
  searchParams: Promise<{
    result?: string;
    q?: string;
    status?: string;
    page?: string;
  }>;
}) {
  const admin = (await staffPage("finance")).role === "ADMIN";
  const en = (await getLocale()) === "en";
  const query = await searchParams;
  const q = (query.q ?? "").trim().slice(0, 100);
  const status = query.status === "RESOLVED" ? "RESOLVED" : "OPEN";
  const page = /^[1-9][0-9]{0,3}$/.test(query.page ?? "")
    ? Number(query.page)
    : 1;
  const demo = demoModeEnabled();
  await expireReservations();
  const receipts = admin
    ? await db()`SELECT b.bank_reference,b.source_id,b.amount,b.source_type FROM bank_receipts b
 WHERE (b.bank_reference ILIKE ${"%" + q + "%"} OR b.source_id::text ILIKE ${"%" + q + "%"})
 AND (EXISTS(SELECT 1 FROM orders WHERE id=b.source_id AND is_demo=${demo} AND status='CONFIRMED') OR EXISTS(SELECT 1 FROM donations WHERE id=b.source_id AND is_demo=${demo} AND status='VERIFIED'))
 ORDER BY (b.bank_reference !~ '[0-9]') DESC,b.recorded_at DESC LIMIT 25`
    : [];
  const notices: Record<string, string> = {
    report: en
      ? "Use the open buyer report for this order."
      : "Gunakan laporan pembeli yang masih terbuka untuk pesanan ini.",
    INVALID_REFERENCE: en
      ? "Enter the QRIS transaction reference, not the bank name."
      : "Isi nomor referensi transaksi QRIS, bukan nama bank.",
    UNCONFIRMED: en
      ? "Check the merchant statement before continuing."
      : "Cocokkan dulu dengan mutasi merchant.",
    mismatch: en
      ? "The buyer report differs. Check the transaction and explain the difference."
      : "Laporan pembeli berbeda. Cocokkan transaksi dan jelaskan selisihnya.",
    INVALID_AMOUNT: en
      ? "Amount must match the invoice."
      : "Nominal harus sama dengan tagihan.",
    INVALID_TIME: en
      ? "Check the transaction time."
      : "Periksa jam pada mutasi.",
    BOUNDARY_REVIEW: en
      ? "Check the seconds in the statement."
      : "Periksa detik transaksi di mutasi.",
    retry: en
      ? "Change rolled back. Refresh and retry."
      : "Perubahan dibatalkan. Muat ulang dan coba lagi.",
    uncertain: en
      ? "Result unknown. Check the case before retrying."
      : "Hasil belum diketahui. Periksa kasus sebelum mencoba lagi.",
    corrected: en
      ? "Reference corrected. Payment and tickets are unchanged."
      : "Nomor diperbaiki. Pembayaran dan tiket tetap sama.",
    duplicate: en
      ? "Number already used. Check the receipt."
      : "Nomor sudah dipakai. Cek lagi riwayat QRIS.",
    invalid: en
      ? "Check the reference and supporting details."
      : "Cek nomor referensi, alasan dan bukti.",
    stale: en
      ? "Could not confirm the change. Check the latest status."
      : "Perubahan belum bisa dipastikan. Cek status terbaru.",
    stock: en
      ? "Cannot reserve tickets. Check stock and contact the buyer to agree on a solution."
      : "Tiket belum bisa disiapkan. Cek stok dan hubungi pembeli untuk menyepakati penyelesaian.",
    reopened: en
      ? "Reopened for 24 hours. Check proof before approving."
      : "Dibuka lagi selama 24 jam. Minta bukti jika belum ada, lalu periksa seperti biasa.",
  };
  const evidence = (
    <>
      <label>
        {en
          ? "Merchant statement reference and payment time"
          : "Nomor bukti dan waktu pembayaran di riwayat QRIS panitia"}
        <textarea name="evidence" required minLength={12} maxLength={500} />
      </label>
      <label>
        <input required type="checkbox" name="confirmed" />
        {en
          ? "The committee approved this change and I checked the merchant statement."
          : "Panitia menyetujui perubahan ini dan saya sudah memeriksa uang masuk."}
      </label>
    </>
  );
  const rows =
    await db()`SELECT p.*,coalesce(o.created_at,(SELECT d.created_at FROM donations d WHERE d.id=p.source_id)) AS source_created,h.reported_amount,h.reported_note,h.reported_zone,h.id AS help_id,h.reference,h.merchant_paid_at AS reported_time,CASE WHEN h.merchant_paid_at>o.original_deadline THEN false
WHEN h.merchant_paid_at+interval '1 minute'<=o.original_deadline THEN true END AS on_time,u.name AS actor,staff.name AS recovery_actor,CASE WHEN p.source_type='ORDER' THEN (SELECT status FROM orders WHERE id=p.source_id) ELSE (SELECT status FROM donations WHERE id=p.source_id) END AS payment_state FROM payment_exceptions p LEFT JOIN payment_help_requests h ON h.case_id=p.id LEFT JOIN orders o ON o.id=p.source_id AND p.source_type='ORDER' LEFT JOIN users staff ON staff.id=p.reopened_by LEFT JOIN users u ON u.id=p.created_by WHERE p.status=${status} AND (h.reference ILIKE ${"%" + q + "%"} OR p.reason ILIKE ${"%" + q + "%"} OR p.source_id::text ILIKE ${"%" + q + "%"})
    AND ((p.source_type='ORDER' AND EXISTS(SELECT 1 FROM orders o WHERE o.id=p.source_id AND o.is_demo=${demo})) OR(p.source_type='DONATION' AND EXISTS(SELECT 1 FROM donations d WHERE d.id=p.source_id AND d.is_demo=${demo}))) ORDER BY p.created_at DESC,p.id LIMIT 26 OFFSET ${(page - 1) * 25}`;
  const stale =
    await db()`SELECT o.id,o.buyer_name,p.submitted_at,extract(epoch FROM now()-p.submitted_at)/3600 AS hours FROM orders o CROSS JOIN LATERAL(SELECT max(submitted_at) AS submitted_at FROM payment_submissions WHERE source_type='ORDER' AND source_id=o.id) p WHERE o.status='PAYMENT_REVIEW' AND o.is_demo=${demo} AND p.submitted_at<now()-interval '24 hours' ORDER BY p.submitted_at LIMIT 25`;
  const audit =
    await db()`SELECT a.id,a.action,a.resource_id,a.created_at,u.name FROM audit_logs a JOIN users u ON u.id=a.actor_id WHERE (a.action ILIKE ${"%" + q + "%"} OR a.resource_id ILIKE ${"%" + q + "%"}) AND u.is_demo=${demo} ORDER BY a.id DESC LIMIT 30`;
  const kinds = {
    UNDERPAID: en ? "Underpaid" : "Kurang bayar",
    OVERPAID: en ? "Overpaid" : "Lebih bayar",
    LATE: en ? "Late payment" : "Terlambat",
    REFUND: en ? "Refund review" : "Peninjauan refund",
    REVIEW_STALE: en ? "Overdue verification" : "Verifikasi tertahan",
  };
  return (
    <main className="ops-page">
      <h1>{en ? "Payment reconciliation" : "Periksa selisih pembayaran"}</h1>
      <p>
        {en
          ? "Case records do not transfer money, approve payments, release inventory or issue tickets. Finance must verify merchant evidence before a separate payment decision."
          : "Pencatatan kasus tidak memindahkan uang, menyetujui pembayaran, melepas stok, atau menerbitkan tiket. Finance wajib mencocokkan bukti merchant sebelum keputusan pembayaran terpisah."}
      </p>
      {query.result && Object.hasOwn(notices, query.result) && (
        <p role="status">{notices[query.result]}</p>
      )}
      <Reservations en={en} />
      <form method="get" className="panel">
        <label>
          {en ? "Search case / audit" : "Cari kasus / audit"}
          <input name="q" defaultValue={q} maxLength={100} />
        </label>
        <label>
          Status
          <select name="status" defaultValue={status}>
            <option value="OPEN">{en ? "Open" : "Terbuka"}</option>
            <option value="RESOLVED">{en ? "Resolved" : "Selesai"}</option>
          </select>
        </label>
        <button>{en ? "Filter" : "Terapkan"}</button>
      </form>
      {admin && (
        <details className="panel">
          <summary>
            {en ? "Correct a QRIS reference" : "Perbaiki nomor referensi QRIS"}
          </summary>
          <p>
            {en
              ? "Search by order ID or old reference. The original number stays reserved."
              : "Cari ID transaksi atau nomor lama di atas. Nomor lama tetap tidak bisa dipakai lagi."}
          </p>
          {receipts.map((r) => (
            <details key={r.source_id}>
              <summary>
                {r.bank_reference} · Rp
                {Number(r.amount).toLocaleString("id-ID")} ·{" "}
                {r.source_id.slice(0, 8)}
              </summary>
              <Link href={"/admin/transactions/" + r.source_id}>
                {en ? "View transaction" : "Lihat transaksi"}
              </Link>
              <form action={correctReceipt}>
                <input type="hidden" name="id" value={r.source_id} />
                <input type="hidden" name="previous" value={r.bank_reference} />
                <label>
                  {en
                    ? "Correct QRIS number"
                    : "Nomor referensi transaksi QRIS yang benar"}
                  <input name="reference" required maxLength={100} />
                </label>
                <label>
                  {en ? "Reason" : "Alasan"}
                  <textarea
                    name="reason"
                    required
                    minLength={12}
                    maxLength={500}
                  />
                </label>
                {evidence}
                <label>
                  <input type="checkbox" name="legacyConfirmed" />
                  {en
                    ? "For old receipts without an upload, I matched the amount and time with the merchant."
                    : "Untuk transaksi lama tanpa unggahan, saya sudah mencocokkan nominal dan waktu dengan riwayat merchant."}
                </label>
                <button>{en ? "Save correction" : "Simpan perbaikan"}</button>
              </form>
            </details>
          ))}
        </details>
      )}
      <section className="panel">
        <h2>{en ? "Record a payment case" : "Catat kasus pembayaran"}</h2>
        <form action={recordPaymentException}>
          <label>
            {en ? "Transaction type" : "Jenis transaksi"}
            <select name="sourceType">
              <option value="ORDER">{en ? "Order" : "Pesanan"}</option>
              <option value="DONATION">{en ? "Donation" : "Donasi"}</option>
            </select>
          </label>
          <label>
            {en ? "Transaction ID" : "ID transaksi"}
            <input name="sourceId" required />
          </label>
          <label>
            {en ? "Case" : "Kasus"}
            <select name="kind">
              {Object.entries(kinds).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            {en ? "Actual amount received" : "Nominal aktual diterima"}
            <input
              name="receivedAmount"
              type="number"
              min={0}
              max={1000000000}
              required
            />
          </label>
          <label>
            {en
              ? "Reason and evidence reference"
              : "Alasan dan referensi bukti"}
            <textarea name="reason" minLength={12} maxLength={1000} required />
          </label>
          <button>{en ? "Record case" : "Catat kasus"}</button>
        </form>
      </section>
      <section className="panel">
        <h2>{en ? "Cases" : "Daftar kasus"}</h2>
        {!rows.length && (
          <p>{en ? "No matching cases." : "Tidak ada kasus yang sesuai."}</p>
        )}
        {rows.slice(0, 25).map((row) => (
          <details key={row.id}>
            <summary>
              {row.refund_review_at
                ? en
                  ? "Refund review"
                  : "Peninjauan refund"
                : row.stock_failed_at && !row.reopened_at
                  ? en
                    ? "Stock unavailable"
                    : "Stok tidak tersedia"
                  : row.help_id
                    ? row.on_time == null
                      ? en
                        ? "Check the exact time"
                        : "Periksa detik transaksi"
                      : row.on_time
                        ? en
                          ? "Late upload"
                          : "Terlambat unggah"
                        : en
                          ? "Late payment"
                          : "Terlambat bayar"
                    : null}{" "}
              {kinds[row.kind as keyof typeof kinds]} · {row.source_id} ·{" "}
              {row.status === "RESOLVED"
                ? en
                  ? "Resolved"
                  : "Selesai"
                : row.payment_state === "PAYMENT_REVIEW"
                  ? en
                    ? "Review proof"
                    : "Periksa bukti"
                  : row.reopened_at && row.payment_state === "PENDING"
                    ? en
                      ? "Reservation restored"
                      : "Reservasi dipulihkan"
                    : en
                      ? "Open"
                      : "Belum selesai"}
            </summary>
            <p>{row.reason}</p>
            <p>
              {en ? "Expected / reported" : "Tagihan / dilaporkan"} ·{" "}
              {formatRupiah(Number(row.expected_amount))} /{" "}
              {formatRupiah(Number(row.reported_amount ?? row.received_amount))}
            </p>
            {row.source_type === "ORDER" && (
              <OrderSnapshot id={row.source_id} en={en} />
            )}
            {row.help_id && (
              <p>
                {en ? "Buyer report" : "Laporan pembeli"} · {row.reference} ·{" "}
                {wib(row.reported_time, en)}{" "}
                {row.reported_zone &&
                  (en ? "(receipt zone " : "(zona struk ") +
                    row.reported_zone +
                    ")"}{" "}
                ·{" "}
                {formatRupiah(
                  Number(row.reported_amount ?? row.received_amount),
                )}{" "}
                · {row.reported_note !== row.reason && row.reported_note}{" "}
                <a
                  href={"/admin/reconciliation/proof/" + row.help_id}
                  target="_blank"
                  rel="noreferrer"
                >
                  {en ? "Private proof" : "Bukti pribadi"}
                </a>
              </p>
            )}
            {row.recovery_reference && (
              <p>
                {row.recovery_actor} ·{" "}
                {formatRupiah(Number(row.received_amount))} ·{" "}
                {row.recovery_reference} · {wib(row.merchant_paid_at, en)} ·{" "}
                {en ? "Recovery deadline" : "Batas pemulihan"}{" "}
                {wib(row.recovery_deadline, en)}
              </p>
            )}
            {admin &&
              row.kind === "LATE" &&
              row.status === "OPEN" &&
              (row.source_type === "ORDER" ? (
                <VerifiedLink en={en} id={row.id} />
              ) : (
                row.reopened_at && <RecoveredLink en={en} id={row.id} />
              ))}
            {row.alternative_note && <p>{row.alternative_note}</p>}
            {row.status === "OPEN" &&
              row.payment_state === "EXPIRED" &&
              row.stock_failed_at &&
              !row.reopened_at &&
              !row.refund_review_at && (
                <form action={recordAlternative}>
                  <input name="page" type="hidden" value={page} />
                  <input name="q" type="hidden" value={q} />
                  <input name="status" type="hidden" value={status} />
                  <input type="hidden" name="id" value={row.id} />
                  <label>
                    {en
                      ? "Alternative category and buyer consent reference"
                      : "Kategori alternatif dan referensi persetujuan pembeli"}
                    <textarea
                      required
                      name="agreement"
                      minLength={20}
                      maxLength={800}
                    />
                  </label>
                  <label>
                    {en
                      ? "Agreed price difference (IDR)"
                      : "Selisih harga yang disepakati (Rp)"}
                    <input name="difference" type="number" required />
                  </label>
                  <label>
                    <input required type="checkbox" name="consent" />
                    {en
                      ? "Buyer agreed. Recording consent leaves the original tickets and payment unchanged."
                      : "Pembeli setuju. Pencatatan ini tidak mengubah tiket dan pembayaran asli."}
                  </label>
                  <button>{en ? "Record consent" : "Catat persetujuan"}</button>
                </form>
              )}
            {row.payment_state === "EXPIRED" &&
              row.source_type === "ORDER" &&
              row.status === "OPEN" &&
              !row.refund_review_at && (
                <form action={reviewRefund}>
                  <input name="id" type="hidden" value={row.id} />
                  <label>
                    {en
                      ? "Record buyer discussion, consent and any price difference."
                      : "Catat diskusi, persetujuan pembeli dan selisih harga."}
                    <textarea
                      required
                      name="reason"
                      minLength={12}
                      maxLength={500}
                    />
                  </label>
                  <button>
                    {en ? "Request refund review" : "Ajukan peninjauan refund"}
                  </button>
                </form>
              )}

            <p>
              {row.actor ?? (en ? "Buyer" : "Pembeli")} ·{" "}
              {new Date(row.created_at).toLocaleString(en ? "en-GB" : "id-ID", {
                timeZone: "Asia/Jakarta",
              })}{" "}
              WIB
            </p>
            {admin &&
              row.status === "OPEN" &&
              (row.kind === "LATE" || row.help_id) &&
              !row.reopened_at &&
              !row.refund_review_at &&
              (row.expected_amount === row.received_amount || row.help_id) && (
                <form action={reopenLatePayment}>
                  <input name="page" type="hidden" value={page} />
                  <input name="q" type="hidden" value={q} />
                  <input name="status" type="hidden" value={status} />
                  <input type="hidden" name="id" value={row.id} />
                  <label>
                    {en
                      ? "Amount on merchant statement"
                      : "Nominal pada mutasi merchant"}
                    <input
                      type="number"
                      name="receivedAmount"
                      min={1}
                      required
                    />
                  </label>
                  <label>
                    {en ? "Merchant QRIS reference" : "Referensi QRIS merchant"}
                    <input name="qrisReference" required maxLength={100} />
                  </label>
                  <PaymentTime
                    context="merchant"
                    name="merchantPaidAt"
                    locale={en ? "en" : "id"}
                    min={new Date(row.source_created).toISOString()}
                  />
                  {row.help_id && (
                    <ReceiptComparison
                      en={en}
                      amount={Number(
                        row.reported_amount ?? row.received_amount,
                      )}
                      reference={row.reference}
                      time={new Date(row.reported_time).getTime()}
                    />
                  )}
                  <label>
                    <input type="checkbox" required name="merchantConfirmed" />
                    {en
                      ? "I verified all three values against the merchant statement."
                      : "Saya memeriksa ketiga data pada mutasi merchant."}
                  </label>
                  {evidence}
                  <button>
                    {en
                      ? "Reopen for proof and review for 24 hours"
                      : "Buka kembali untuk unggah dan periksa bukti selama 24 jam"}
                  </button>
                </form>
              )}
            {row.status === "OPEN" &&
            (row.refund_review_at ||
              (!row.reopened_at && !row.stock_failed_at) ||
              ["CONFIRMED", "VERIFIED", "CANCELLED", "REFUNDED"].includes(
                row.payment_state,
              )) ? (
              <form action={resolvePaymentException}>
                <input name="page" type="hidden" value={page} />
                <input name="q" type="hidden" value={q} />
                <input name="status" type="hidden" value={status} />
                <input type="hidden" name="id" value={row.id} />
                <label>
                  {en ? "Verified outcome" : "Hasil terverifikasi"}
                  <select name="outcome" required>
                    {row.refund_review_at ? (
                      <option value="VERIFIED_REFUND">
                        {en
                          ? "Refund completed and verified"
                          : "Dana sudah dikembalikan dan diverifikasi"}
                      </option>
                    ) : (
                      <>
                        {(!row.help_id ||
                          [
                            "CONFIRMED",
                            "CANCELLED",
                            "REFUNDED",
                            "VERIFIED",
                          ].includes(row.payment_state)) && (
                          <option value="RECORDED">
                            {en ? "Result recorded" : "Hasil dicatat"}
                          </option>
                        )}
                        {!row.reopened_at && (
                          <option value="NO_MATCH">
                            {en
                              ? "No matching merchant payment"
                              : "Tidak ada pembayaran yang cocok"}
                          </option>
                        )}
                      </>
                    )}
                  </select>
                </label>
                {row.refund_review_at && (
                  <>
                    <label>
                      {en
                        ? "Full amount returned (IDR)"
                        : "Seluruh dana dikembalikan (Rp)"}
                      <input
                        type="number"
                        required
                        min={1}
                        name="receivedAmount"
                      />
                    </label>
                    <label>
                      {en
                        ? "Refund transfer reference"
                        : "Referensi transfer pengembalian"}
                      <input required name="qrisReference" maxLength={100} />
                    </label>
                    <PaymentTime
                      context="refund"
                      name="merchantPaidAt"
                      locale={en ? "en" : "id"}
                      min={new Date(row.refund_review_at).toISOString()}
                    />
                    <label>
                      <input
                        type="checkbox"
                        name="merchantConfirmed"
                        required
                      />
                      {en
                        ? "I verified the completed transfer in the bank statement."
                        : "Saya sudah memverifikasi transfer pengembalian yang berhasil pada mutasi bank."}
                    </label>
                  </>
                )}
                <label>
                  {en
                    ? "Resolution and merchant reference"
                    : "Penyelesaian dan referensi merchant"}
                  <textarea
                    name="resolution"
                    required
                    minLength={20}
                    maxLength={1000}
                  />
                </label>
                <label>
                  <input type="checkbox" name="confirmed" required />
                  {en
                    ? "Evidence reviewed; no refund is sent by this action."
                    : "Bukti diperiksa; tindakan ini tidak mengirim refund."}
                </label>
                <button>{en ? "Resolve record" : "Selesaikan catatan"}</button>
              </form>
            ) : (
              <p>
                {row.resolution} {row.refund_reference}{" "}
                {row.refunded_at && wib(row.refunded_at, en)}
              </p>
            )}
          </details>
        ))}
        {page > 1 && (
          <Link
            href={`?q=${encodeURIComponent(q)}&status=${status}&page=${Math.max(1, page - 1)}`}
          >
            {en ? "Previous" : "Sebelumnya"}
          </Link>
        )}{" "}
        {rows.length > 25 && (
          <Link
            href={`?q=${encodeURIComponent(q)}&status=${status}&page=${page + 1}`}
          >
            {en ? "Next" : "Berikutnya"}
          </Link>
        )}
      </section>
      <section className="panel">
        <h2>
          {en
            ? "Verification older than 24 hours"
            : "Verifikasi lebih dari 24 jam"}
        </h2>
        <p>
          {en
            ? "Stock remains held until Finance reviews the evidence."
            : "Stok tetap ditahan sampai Finance memeriksa bukti."}
        </p>
        {stale.map((row) => (
          <p key={row.id}>
            <Link href={"/admin/transactions/" + row.id}>
              {row.buyer_name} · {row.id.slice(0, 8)}
            </Link>{" "}
            · {Math.floor(Number(row.hours))} {en ? "hours" : "jam"}
          </p>
        ))}
      </section>
      <section className="panel">
        <h2>
          {en
            ? "Recent matching audit records"
            : "Audit terbaru sesuai pencarian"}
        </h2>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>{en ? "Action" : "Tindakan"}</th>
                <th>{en ? "Staff" : "Panitia"}</th>
                <th>{en ? "Resource" : "Referensi"}</th>
              </tr>
            </thead>
            <tbody>
              {audit.map((row) => (
                <tr key={row.id}>
                  <td>{row.action}</td>
                  <td>{row.name ?? "System"}</td>
                  <td>{row.resource_id}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}
