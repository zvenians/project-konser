import {RecoveredLink} from "@/components/recovered-link";
import Link from "next/link";
import { staffPage } from "@/lib/admin-access";
import { getLocale } from "@/lib/i18n";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import {
  correctReceipt,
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
  const receipts = admin
    ? await db()`SELECT b.bank_reference,b.source_id,b.amount,b.source_type FROM bank_receipts b
 WHERE (b.bank_reference ILIKE ${"%" + q + "%"} OR b.source_id::text ILIKE ${"%" + q + "%"})
 AND (EXISTS(SELECT 1 FROM orders WHERE id=b.source_id AND is_demo=${demo} AND status='CONFIRMED') OR EXISTS(SELECT 1 FROM donations WHERE id=b.source_id AND is_demo=${demo} AND status='VERIFIED'))
 ORDER BY (b.bank_reference !~ '[0-9]') DESC,b.recorded_at DESC LIMIT 25`
    : [];
  const notices: Record<string, string> = {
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
    await db()`SELECT p.*,u.name AS actor,CASE WHEN p.source_type='ORDER' THEN (SELECT status FROM orders WHERE id=p.source_id) ELSE (SELECT status FROM donations WHERE id=p.source_id) END AS payment_state FROM payment_exceptions p LEFT JOIN users u ON u.id=p.created_by WHERE p.status=${status} AND (p.reason ILIKE ${"%" + q + "%"} OR p.source_id::text ILIKE ${"%" + q + "%"})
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
                  {en ? "Correct QRIS number" : "Nomor referensi transaksi QRIS yang benar"}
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
                <label><input type="checkbox" name="legacyConfirmed"/>{en?"For old receipts without an upload, I matched the amount and time with the merchant.":"Untuk transaksi lama tanpa unggahan, saya sudah mencocokkan nominal dan waktu dengan riwayat merchant."}</label>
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
        {rows.slice(0,25).map((row) => (
          <details key={row.id}>
            <summary>
              {kinds[row.kind as keyof typeof kinds]} · {row.source_id} ·{" "}
              {row.status==="RESOLVED"?(en?"Resolved":"Selesai"):row.payment_state==="PAYMENT_REVIEW"?(en?"Review proof":"Periksa bukti"):row.reopened_at&&row.payment_state==="PENDING"?(en?"Reservation restored":"Reservasi dipulihkan"):(en?"Open":"Belum selesai")}
            </summary>
            <p>{row.reason}</p>
            {admin&&row.reopened_at&&row.status==="OPEN"&&<RecoveredLink en={en} id={row.id}/>}
            <p>
              {row.actor} ·{" "}
              {new Date(row.created_at).toLocaleString(en ? "en-GB" : "id-ID", {
                timeZone: "Asia/Jakarta",
              })}{" "}
              WIB
            </p>
            {admin &&
              row.status === "OPEN" &&
              row.kind === "LATE" &&
              row.expected_amount === row.received_amount && (
                <form action={reopenLatePayment}>
                  <input type="hidden" name="id" value={row.id} />
                  {evidence}
                  <button>
                    {en
                      ? "Reopen for proof and review for 24 hours"
                      : "Buka kembali untuk unggah dan periksa bukti selama 24 jam"}
                  </button>
                </form>
              )}
            {row.status === "OPEN" && (!row.reopened_at||["CONFIRMED","VERIFIED","CANCELLED","REFUNDED"].includes(row.payment_state)) ? (
              <form action={resolvePaymentException}>
                <input type="hidden" name="id" value={row.id} />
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
              <p>{row.resolution}</p>
            )}
          </details>
        ))}
        {page>1&&<Link
          href={`?q=${encodeURIComponent(q)}&status=${status}&page=${Math.max(1, page - 1)}`}
        >
          {en ? "Previous" : "Sebelumnya"}
        </Link>} {rows.length>25&&<Link
          href={`?q=${encodeURIComponent(q)}&status=${status}&page=${page + 1}`}
        >
          {en ? "Next" : "Berikutnya"}
        </Link>}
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
