import { redirect } from "next/navigation";
import Link from "next/link";
import { staffPage } from "@/lib/admin-access";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { getLocale } from "@/lib/i18n";
import { dateWib, pageNumber } from "@/lib/admin-view";
import { deliveryStatus } from "@/lib/delivery-labels";
import { retryDelivery, reconcileDelivery } from "@/lib/delivery-admin-actions";
import {
  BREVO_DAILY_LIMIT,
  BREVO_OTP_RESERVE,
  brevoQuotaSummary,
} from "@/lib/brevo-quota";
import { realTransactionsEnabled } from "@/lib/providers";

const kinds: Record<string, [string, string]> = {
  CHECKOUT: ["Pesanan dibuat", "Order created"],
  REMINDER: ["Pengingat pembayaran", "Payment reminder"],
  ORDER_PROOF: ["Bukti tiket diterima", "Ticket proof received"],
  ORDER_REJECTED: ["Bukti tiket ditolak", "Ticket proof rejected"],
  ORDER_EXPIRED: ["Reservasi berakhir", "Reservation expired"],
  HELP: ["Bantuan pembayaran", "Payment help requested"],
  RESTORED: ["Reservasi dipulihkan", "Reservation restored"],
  DONATION_CREATED: ["Donasi dibuat", "Donation created"],
  DONATION_PROOF: ["Bukti donasi diterima", "Donation proof received"],
  DONATION_EXPIRED: ["Donasi kedaluwarsa", "Donation expired"],
  DONATION_REJECTED: ["Periksa bukti donasi", "Donation proof rejected"],
  ORDER_FULFILLMENT: ["Pesanan tiket", "Ticket order"],
  TICKET_RESEND: ["Klaim tiket", "Ticket claim"],
  TICKET_OTP: ["Kode verifikasi tiket", "Ticket verification code"],
  LIVESTREAM_OTP: [
    "Kode verifikasi livestream",
    "Livestream verification code",
  ],
  DONATION_FULFILLMENT: ["Donasi", "Donation"],
  LIVESTREAM_DELIVERY: ["Livestream", "Livestream"],
  STREAM_ACCESS: ["Kode livestream", "Livestream access code"],
  STREAM_ACCESS_RESEND: [
    "Kirim ulang kode livestream",
    "Resend livestream access code",
  ],
};
const statuses = [
  "PENDING",
  "PROCESSING",
  "SENT",
  "DELIVERED",
  "READ",
  "FAILED",
  "UNKNOWN",
  "SIMULATED",
  "CANCELLED",
];

export default async function Deliveries({
  searchParams,
}: {
  searchParams: Promise<{
    q?: string;
    channel?: string;
    status?: string;
    page?: string;
    result?: string;
  }>;
}) {
  await staffPage("finance");
  const [locale, params] = await Promise.all([getLocale(), searchParams]);
  const en = locale === "en";
  const demo = demoModeEnabled();
  const enabled = realTransactionsEnabled();
  const quota =
    !demo &&
    (process.env.EMAIL_PROVIDER?.trim().toLowerCase() || "brevo") === "brevo"
      ? await brevoQuotaSummary()
      : null;
  const quotaUsed = quota?.used ?? null;
  const scheduler =
    enabled &&
    !demo &&
    process.env.PAYMENT_REMINDER_SCHEDULER_ENABLED === "true" &&
    process.env.UAT_MODE !== "true";
  const [clock] =
    await db()`SELECT now() AS current_at, (SELECT string_agg(hours::text,', ' ORDER BY hours DESC) FROM payment_reminder_hours) AS hours`;
  const [backlog] = await db()`SELECT count(*)::int AS due,
    (SELECT json_build_object('at',ran_at,'status',status,'durationMs',duration_ms,'disabled',disabled) FROM recovery_health WHERE job='delivery') delivery_run,
    (SELECT json_build_object('at',ran_at,'status',status,'durationMs',duration_ms,'disabled',disabled) FROM recovery_health WHERE job='expire') expire_run,
    (SELECT count(*) FROM delivery_jobs j JOIN orders o ON o.id=j.order_id WHERE o.is_demo=${demo} AND j.kind LIKE 'MAIL:REMINDER:%' AND j.status='CANCELLED' AND j.created_at>now()-interval '24 hours') suppressed,
    (SELECT count(*) FROM delivery_jobs j JOIN orders o ON o.id=j.order_id WHERE o.is_demo=${demo} AND j.kind LIKE 'MAIL:REMINDER:%' AND j.status IN ('READ','DELIVERED','SENT') AND j.submission_started_at>now()-interval '24 hours' AND j.submission_started_at>=j.created_at AND j.submission_started_at<j.created_at+interval '15 minutes') on_time,
    (SELECT count(*) FROM delivery_jobs j LEFT JOIN orders o ON j.order_id=o.id LEFT JOIN donations d ON j.donation_id=d.id WHERE j.status='UNKNOWN' AND coalesce(o.is_demo,d.is_demo)=${demo}) unknown_count,
    floor(extract(epoch FROM now()-min(due_at))/60)::int AS minutes,
    (SELECT count(*)::int FROM orders o WHERE is_demo=${demo} AND status IN ('PENDING','PAYMENT_REJECTED')
      AND expires_at<=now()-interval '5 minutes'
      AND NOT EXISTS(SELECT FROM payment_submissions p WHERE p.source_type='ORDER' AND p.source_id=o.id AND p.status='SUBMITTED')) AS overdue
    FROM (SELECT CASE WHEN j.status='PROCESSING' THEN j.updated_at+interval '5 minutes' ELSE j.next_attempt_at END AS due_at
      FROM delivery_jobs j LEFT JOIN orders o ON o.id=j.order_id LEFT JOIN donations d ON d.id=j.donation_id
      WHERE coalesce(o.is_demo,d.is_demo)=${demo} AND
      ((j.status='PROCESSING' AND j.updated_at<now()-interval '5 minutes') OR
       ((j.status='PENDING' OR (j.status='FAILED' AND j.failure_class='TEMPORARY')) AND j.attempts<5 AND j.next_attempt_at<=now()))) jobs`;
  const now = new Date(clock.current_at).getTime();
  const runs = [
    ["delivery", backlog.delivery_run, 15],
    ["expire", backlog.expire_run, 1560],
  ] as const;
  const delay = runs.some(
    ([, run, limit]) =>
      !run ||
      run.disabled ||
      run.status !== 200 ||
      now - Date.parse(run.at) >= limit * 60000,
  );
  const waiting = (date: Date) => {
    const minutes = Math.max(
      0,
      Math.ceil((new Date(date).getTime() - now) / 60_000),
    );
    return en ? `${minutes} min remaining` : `tersisa ${minutes} menit`;
  };
  const q = (params.q ?? "").slice(0, 100).trim();
  const channel =
    params.channel === "WHATSAPP" || params.channel === "EMAIL"
      ? params.channel
      : "";
  const status = statuses.includes(params.status ?? "") ? params.status! : "";
  const page = pageNumber(params.page);
  const rows =
    await db()`SELECT j.id, j.order_id, j.donation_id, j.channel, j.kind,j.payload->>'topic' AS topic, j.payload->>'hours' AS hours,payment_mail_priority(j.kind) AS priority,
      CASE WHEN j.kind LIKE 'MAIL:%' THEN payment_mail_eligible(j) ELSE true END AS eligible, j.status, j.attempts, j.updated_at, j.dispatch_key,
      j.created_at,j.next_attempt_at,j.last_error,j.failure_class,j.provider_name,j.provider_reference,
      j.manual_retry_count,j.last_manual_retry_at,coalesce(u.name,o.buyer_name,d.donor_name) AS name
    FROM delivery_jobs j LEFT JOIN orders o ON o.id=j.order_id LEFT JOIN users u ON u.id=o.user_id
    LEFT JOIN donations d ON d.id=j.donation_id
    WHERE coalesce(o.is_demo,d.is_demo)=${demo} AND (${!channel} OR j.channel=${channel}) AND (${!status} OR j.status=${status})
      AND (${!q} OR coalesce(u.name,o.buyer_name,d.donor_name,'') ILIKE ${"%" + q + "%"} OR coalesce(o.id,d.id)::text ILIKE ${q + "%"})
    ORDER BY j.updated_at DESC,j.id DESC LIMIT 26 OFFSET ${(page - 1) * 25}`;
  const pageLink = (value: number) =>
    "/admin/deliveries?" +
    new URLSearchParams({ q, channel, status, page: String(value) });
  if (page > 1 && !rows.length) redirect(pageLink(1));
  return (
    <main className="ops-page">
      <h1>{en ? "Deliveries" : "Pengiriman"}</h1>
      <section role={delay ? "alert" : "status"} className="ops-status-note">
        <strong>{en ? "Recovery checks" : "Pemeriksaan pemulihan"}</strong>
        {runs.map(([key, run]) => (
          <div key={key}>
            {key} ·{" "}
            {run
              ? `HTTP ${run.status} · ${run.durationMs} ms · ${Math.floor((now - new Date(run.at).getTime()) / 60000)} min${run.disabled ? (en ? " (off)" : " (nonaktif)") : ""}`
              : en
                ? "No record yet"
                : "Belum ada catatan"}
          </div>
        ))}
        <div>
          {en
            ? "Reminders in 24 hours (within 15 min of queueing)"
            : "Pengingat 24 jam (dalam 15 menit sejak masuk antrean)"}{" "}
          · {backlog.on_time} {en ? "on time" : "tepat waktu"} ·{" "}
          {backlog.suppressed} {en ? "suppressed" : "dibatalkan"} ·{" "}
          {backlog.unknown_count} UNKNOWN
        </div>
        {delay && (
          <p>
            {en
              ? "Check GitHub Actions and the daily expiry schedule. Run the recovery workflow by manual dispatch if needed. Check UNKNOWN jobs with the provider and do not resend."
              : "Periksa GitHub Actions dan jadwal kedaluwarsa harian. Jalankan pemulihan manual bila perlu. Untuk status UNKNOWN, cek penyedia dulu dan jangan kirim ulang."}
          </p>
        )}
      </section>
      <p className="ops-status-note">
        {scheduler && clock.hours
          ? en
            ? `Payment reminders configured for ${clock.hours} hours before expiry. A frequent scheduler is required.`
            : `Pengingat diatur ${clock.hours} jam sebelum batas pembayaran. Penjadwal berkala diperlukan.`
          : en
            ? "Timed payment reminders are off."
            : "Pengingat pembayaran terjadwal nonaktif."}{" "}
        {en
          ? "Priority 1 is highest. Access codes and ticket delivery take precedence."
          : "Prioritas 1 paling tinggi. Kode akses dan tiket didahulukan."}
      </p>
      {!enabled && (
        <p className="ops-status-note">
          {en
            ? "Delivery actions are disabled by the production gates."
            : "Tindakan pengiriman dinonaktifkan oleh gerbang produksi."}
        </p>
      )}
      {(backlog.minutes >= 5 || backlog.overdue > 0) && (
        <p role="alert">
          {en
            ? `Check the scheduler. ${backlog.due} jobs due, oldest ${backlog.minutes ?? 0} min late. ${backlog.overdue} reservations overdue by at least 5 min.`
            : `Periksa penjadwal. ${backlog.due} tugas menunggu, paling lama ${backlog.minutes ?? 0} menit. ${backlog.overdue} reservasi lewat batas minimal 5 menit.`}
        </p>
      )}
      {quotaUsed !== null && (
        <p className="ops-status-note">
          {en
            ? "Brevo attempts in the last 24 hours"
            : "Percobaan Brevo dalam 24 jam terakhir"}{" "}
          <strong>
            {quotaUsed}/{BREVO_DAILY_LIMIT}
          </strong>
          .{" "}
          {en
            ? `${BREVO_OTP_RESERVE} slots reserved for OTP.`
            : `${BREVO_OTP_RESERVE} slot dicadangkan untuk OTP.`}
          {quotaUsed >= Math.floor(BREVO_DAILY_LIMIT * 0.8) && (
            <strong>
              {" "}
              {quotaUsed >= BREVO_DAILY_LIMIT - BREVO_OTP_RESERVE
                ? en
                  ? "Regular email waits for capacity."
                  : "Email reguler menunggu kuota."
                : en
                  ? "Email quota is nearly full."
                  : "Kuota email hampir habis."}
            </strong>
          )}
        </p>
      )}
      {quota?.regular_retry_at && (
        <p className="ops-status-note">
          {en
            ? "Regular email capacity returns"
            : "Kuota email reguler tersedia kembali"}
          : {dateWib(quota.regular_retry_at, locale)} (
          {waiting(quota.regular_retry_at)}).
        </p>
      )}
      {quota?.otp_retry_at && (
        <p className="ops-status-note">
          {en ? "OTP capacity returns" : "Kuota OTP tersedia kembali"}:{" "}
          {dateWib(quota.otp_retry_at, locale)} ({waiting(quota.otp_retry_at)}).
        </p>
      )}
      {params.result === "queued" && (
        <p role="status">
          {en
            ? "Retry queued with a minimum five-minute wait."
            : "Percobaan ulang masuk antrean dengan jeda minimal lima menit."}
        </p>
      )}
      {params.result === "reconciled" && (
        <p role="status">
          {en
            ? "Reconciliation recorded. No message was sent."
            : "Rekonsiliasi tercatat. Tidak ada pesan yang dikirim."}
        </p>
      )}
      {params.result === "unavailable" && (
        <p role="status">
          {en
            ? "This job cannot be resent in its current state."
            : "Pesan ini belum bisa dikirim ulang."}
        </p>
      )}
      <form className="order-filter" method="get">
        <label>
          {en ? "Name or reference" : "Nama atau referensi"}
          <input name="q" defaultValue={q} maxLength={100} />
        </label>
        <label>
          {en ? "Channel" : "Kanal"}
          <select name="channel" defaultValue={channel}>
            <option value="">{en ? "All" : "Semua"}</option>
            <option value="WHATSAPP">WhatsApp</option>
            <option value="EMAIL">Email</option>
          </select>
        </label>
        <label>
          Status
          <select name="status" defaultValue={status}>
            <option value="">{en ? "All" : "Semua"}</option>
            {statuses.map((value) => (
              <option key={value} value={value}>
                {deliveryStatus(value, locale)}
              </option>
            ))}
          </select>
        </label>
        <button>{en ? "Search" : "Cari"}</button>
      </form>
      {!rows.length ? (
        <p className="empty">
          {en ? "No deliveries found." : "Tidak ada pengiriman yang cocok."}
        </p>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">{en ? "Transaction" : "Transaksi"}</th>
                <th scope="col">{en ? "Message" : "Pesan"}</th>
                <th scope="col">Status</th>
                <th scope="col">{en ? "Updated" : "Diperbarui"}</th>
                <th scope="col">{en ? "Actions" : "Tindakan"}</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 25).map((row) => {
                const otp = String(row.kind).endsWith("_OTP");
                const automaticRetry =
                  row.status === "FAILED" &&
                  row.failure_class === "TEMPORARY" &&
                  row.attempts < 5;
                const retryCoolingDown =
                  row.last_manual_retry_at &&
                  now - new Date(row.last_manual_retry_at).getTime() <=
                    5 * 60_000;
                const overdueReceipt =
                  row.status === "SENT" &&
                  now - new Date(row.updated_at).getTime() > 15 * 60_000;
                const staleProcessing =
                  row.status === "PROCESSING" &&
                  now - new Date(row.updated_at).getTime() > 5 * 60_000;
                const guidance: Record<string, [string, string]> = {
                  PENDING: [
                    "Menunggu percobaan terjadwal; periksa waktu percobaan berikutnya.",
                    "Queued for a scheduled attempt; check the next attempt time.",
                  ],
                  PROCESSING: staleProcessing
                    ? [
                        "Pemrosesan melebihi lima menit. Tunggu pemulihan worker dan periksa penerimaan penyedia sebelum mengirim ulang.",
                        "Processing has exceeded five minutes. Await worker recovery and check provider acceptance before resending.",
                      ]
                    : [
                        "Sedang diproses; tunggu hasil penyedia sebelum mengambil tindakan.",
                        "Processing; wait for the provider outcome before taking action.",
                      ],
                  SENT: overdueReceipt
                    ? [
                        "Konfirmasi delivery belum diterima. Periksa receipt provider dan rekonsiliasi; jangan kirim ulang pesan yang sudah diterima provider.",
                        "Delivery confirmation is overdue. Check the provider receipt and reconcile; do not resend an accepted message.",
                      ]
                    : [
                        "Diterima penyedia; menunggu konfirmasi terkirim. Jangan kirim ulang.",
                        "Accepted by provider; awaiting delivery confirmation. Do not resend.",
                      ],
                  UNKNOWN: [
                    "Penerimaan penyedia belum pasti. Periksa bukti dan rekonsiliasi sebelum mencoba ulang.",
                    "Provider acceptance is uncertain. Check evidence and reconcile before retrying.",
                  ],
                  DELIVERED: [
                    "Pesan sudah terkirim; jangan kirim ulang.",
                    "Message delivered; do not resend.",
                  ],
                  READ: [
                    "Pesan sudah dibaca; jangan kirim ulang.",
                    "Message read; do not resend.",
                  ],
                  SIMULATED: [
                    "Simulasi; tidak ada pesan nyata yang dikirim.",
                    "Simulation; no real message was sent.",
                  ],
                };
                if (row.status === "FAILED") {
                  guidance.FAILED = otp
                    ? [
                        "Minta kode verifikasi baru melalui halaman pembeli; kode lama tidak dapat dikirim ulang di sini.",
                        "Request a new verification code from the buyer page; old codes cannot be retried here.",
                      ]
                    : automaticRetry
                      ? [
                          "Percobaan ulang otomatis terjadwal; periksa rincian dan waktu berikutnya.",
                          "Automatic retry is scheduled; check the detail and next attempt time.",
                        ]
                      : row.manual_retry_count >= 3
                        ? [
                            "Batas percobaan manual tercapai. Tinjau kegagalan bersama tim operasional.",
                            "Manual retry limit reached. Review the failure with the operations team.",
                          ]
                        : retryCoolingDown
                          ? [
                              "Tunggu minimal lima menit sejak percobaan manual terakhir sebelum mencoba ulang.",
                              "Wait at least five minutes after the last manual retry before retrying.",
                            ]
                          : [
                              "Tinjau rincian dan perbaiki penyebab kegagalan sebelum mengantrekan ulang dengan alasan.",
                              "Review the detail and correct the failure before queuing a retry with a reason.",
                            ];
                }
                return (
                  <tr key={row.id}>
                    <th scope="row">
                      <Link
                        href={
                          "/admin/transactions/" +
                          (row.order_id ?? row.donation_id)
                        }
                      >
                        {row.name ?? "—"}{" "}
                        <small>
                          #
                          {String(row.order_id ?? row.donation_id)
                            .slice(0, 8)
                            .toUpperCase()}
                        </small>
                      </Link>
                    </th>
                    <td>
                      {row.channel === "WHATSAPP" ? "WhatsApp" : "Email"}
                      <br />
                      {kinds[row.topic ?? row.kind]?.[en ? 1 : 0] ?? row.kind}
                      {row.hours && ` · ${row.hours} ${en ? "h" : "jam"}`}
                      <small className="ops-status-note">
                        {en ? "Priority" : "Prioritas"} {row.priority}
                      </small>
                    </td>
                    <td>
                      {row.status === "CANCELLED"
                        ? en
                          ? "Cancelled"
                          : "Dibatalkan"
                        : deliveryStatus(row.status, locale)}
                      {(row.status === "FAILED" ||
                        row.status === "UNKNOWN" ||
                        overdueReceipt ||
                        staleProcessing) && (
                        <strong className="ops-status-note">
                          {en ? "Needs attention" : "Perlu perhatian"}
                        </strong>
                      )}
                      {guidance[row.status] && (
                        <small className="ops-status-note">
                          {guidance[row.status][en ? 1 : 0]}
                        </small>
                      )}
                      {row.failure_class && (
                        <small className="ops-status-note">
                          {row.failure_class === "PERMANENT"
                            ? en
                              ? "Permanent failure; review required"
                              : "Gagal permanen; perlu ditinjau"
                            : row.failure_class === "TEMPORARY"
                              ? en
                                ? "Temporary failure"
                                : "Gangguan sementara"
                              : en
                                ? "Check provider acceptance before retrying"
                                : "Periksa penerimaan penyedia sebelum mencoba ulang"}
                        </small>
                      )}
                      {row.last_error && (
                        <details>
                          <summary>
                            {en
                              ? "Failure / waiting detail"
                              : "Rincian kegagalan / penantian"}
                          </summary>
                          <p>{row.last_error}</p>
                        </details>
                      )}
                      <details>
                        <summary>
                          {en ? "Provider reference" : "Referensi penyedia"}
                        </summary>
                        <p>
                          {row.provider_name ?? "-"}
                          <br />
                          <code style={{ overflowWrap: "anywhere" }}>
                            {row.provider_reference ?? "-"}
                          </code>
                        </p>
                        <p>
                          {en ? "Dispatch" : "Pengiriman"}:{" "}
                          <code style={{ overflowWrap: "anywhere" }}>
                            {row.dispatch_key}
                          </code>
                        </p>
                      </details>
                    </td>
                    <td>
                      {dateWib(row.updated_at, locale)}
                      <br />
                      <small>
                        {row.attempts}/5 {en ? "attempts" : "percobaan"};{" "}
                        {row.manual_retry_count}/3{" "}
                        {en ? "manual retries" : "percobaan manual"}
                      </small>
                      <small className="ops-status-note">
                        {en ? "Created" : "Dibuat"}{" "}
                        {dateWib(row.created_at, locale)} (
                        {Math.max(
                          0,
                          Math.floor(
                            (now - new Date(row.created_at).getTime()) / 60_000,
                          ),
                        )}{" "}
                        {en ? "min ago" : "menit lalu"})
                      </small>
                      {(row.status === "PENDING" ||
                        (row.status === "FAILED" &&
                          row.failure_class === "TEMPORARY" &&
                          row.attempts < 5)) && (
                        <small className="ops-status-note">
                          {en ? "Next attempt" : "Percobaan berikutnya"}:{" "}
                          {dateWib(row.next_attempt_at, locale)} (
                          {waiting(row.next_attempt_at)})
                        </small>
                      )}
                    </td>
                    <td>
                      {enabled &&
                        !otp &&
                        row.status === "FAILED" &&
                        ["TEMPORARY", "PERMANENT"].includes(
                          row.failure_class,
                        ) &&
                        row.manual_retry_count < 3 &&
                        row.eligible !== false &&
                        (row.topic !== "REMINDER" || scheduler) &&
                        !retryCoolingDown && (
                          <form action={retryDelivery}>
                            <input type="hidden" name="id" value={row.id} />
                            <input type="hidden" name="q" value={q} />
                            <input
                              type="hidden"
                              name="channel"
                              value={channel}
                            />
                            <input type="hidden" name="status" value={status} />
                            <input type="hidden" name="page" value={page} />
                            <input
                              type="hidden"
                              name="dispatchKey"
                              value={row.dispatch_key}
                            />
                            <label>
                              {en
                                ? "Correction / reason for retry"
                                : "Perbaikan / alasan mencoba ulang"}
                              <textarea
                                name="reason"
                                required
                                minLength={10}
                                maxLength={500}
                              />
                            </label>
                            <button className="secondary-button" type="submit">
                              {en ? "Queue retry" : "Antrekan ulang"}
                            </button>
                          </form>
                        )}
                      {enabled &&
                        (row.status === "UNKNOWN" ||
                          row.status === "SENT" ||
                          row.status === "DELIVERED") && (
                          <details>
                            <summary>
                              {en
                                ? "Reconcile with provider"
                                : "Rekonsiliasi dengan penyedia"}
                            </summary>
                            <form action={reconcileDelivery}>
                              <input type="hidden" name="id" value={row.id} />
                              <input
                                type="hidden"
                                name="dispatchKey"
                                value={row.dispatch_key}
                              />
                              <input type="hidden" name="q" value={q} />
                              <input
                                type="hidden"
                                name="channel"
                                value={channel}
                              />
                              <input
                                type="hidden"
                                name="status"
                                value={status}
                              />
                              <input type="hidden" name="page" value={page} />
                              <label>
                                {en
                                  ? "Confirmed provider outcome"
                                  : "Hasil terkonfirmasi dari penyedia"}
                                <select name="outcome" required defaultValue="">
                                  <option value="" disabled>
                                    {en ? "Choose outcome" : "Pilih hasil"}
                                  </option>
                                  {row.status === "UNKNOWN" &&
                                    !row.provider_reference && (
                                      <option value="SENT">
                                        {en ? "Accepted" : "Diterima"}
                                      </option>
                                    )}
                                  {row.status !== "DELIVERED" && (
                                    <option value="DELIVERED">
                                      {en ? "Delivered" : "Terkirim"}
                                    </option>
                                  )}
                                  <option value="READ">
                                    {en ? "Read" : "Dibaca"}
                                  </option>
                                  {row.status === "UNKNOWN" &&
                                    !row.provider_reference && (
                                      <option value="NOT_ACCEPTED">
                                        {en
                                          ? "Confirmed not accepted"
                                          : "Dipastikan tidak diterima"}
                                      </option>
                                    )}
                                </select>
                              </label>
                              <label>
                                {en
                                  ? "Provider reference (required for accepted / delivered / read)"
                                  : "Referensi penyedia (wajib untuk diterima / terkirim / dibaca)"}
                                <input
                                  name="providerReference"
                                  maxLength={500}
                                  defaultValue={row.provider_reference ?? ""}
                                />
                              </label>
                              <label>
                                {en
                                  ? "Evidence / reason (no personal data or secrets)"
                                  : "Bukti / alasan (tanpa data pribadi atau rahasia)"}
                                <textarea
                                  name="reason"
                                  required
                                  minLength={10}
                                  maxLength={500}
                                />
                              </label>
                              <button
                                className="secondary-button"
                                type="submit"
                              >
                                {en
                                  ? "Record reconciliation"
                                  : "Catat rekonsiliasi"}
                              </button>
                            </form>
                          </details>
                        )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <nav className="pagination" aria-label={en ? "Pages" : "Halaman"}>
        {page > 1 && (
          <Link href={pageLink(page - 1)}>
            {en ? "Previous" : "Sebelumnya"}
          </Link>
        )}
        <span>
          {en ? "Page" : "Halaman"} {page}
        </span>
        {rows.length > 25 && (
          <Link href={pageLink(page + 1)}>{en ? "Next" : "Berikutnya"}</Link>
        )}
      </nav>
    </main>
  );
}
