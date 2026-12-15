import { productionReadiness } from "@/lib/production-readiness";
import { readinessLabel } from "@/lib/readiness-labels";
import { brevoQuotaConfiguration } from "@/lib/brevo-quota-policy";
import Link from "next/link";
import { staffPage } from "@/lib/admin-access";
import { db } from "@/lib/db";
import { settingValue } from "@/lib/settings";
import { createStreamingProvider } from "@/lib/providers";
import {
  normalizeStreamConfig,
  broadcastStates,
  parseStreamVideoSource,
} from "@/lib/streaming";
import { getLocale } from "@/lib/i18n";
import { AdminSubmitButton } from "@/components/admin-submit-button";
import {
  updateLivestreamOperations,
  restoreStreamEntitlement,
  revokeStreamEntitlement,
  endViewerSession,
} from "./actions";

const pageSize = 30;

export default async function LivestreamOperations({
  searchParams,
}: {
  searchParams: Promise<{
    saved?: string;
    error?: string;
    query?: string;
    devicePage?: string;
    page?: string;
  }>;
}) {
  const [user, locale, params] = await Promise.all([
    staffPage("stream"),
    getLocale(),
    searchParams,
  ]);
  const en = locale === "en";
  const demo = Boolean(user.is_demo);
  const query =
    typeof params.query === "string"
      ? params.query.trim().toLowerCase().slice(0, 100)
      : "";
  const requestedPage =
    typeof params.page === "string" && /^\d{1,6}$/.test(params.page)
      ? Number(params.page)
      : 1;
  const devicePage = /^[1-9]\d{0,4}$/.test(params.devicePage ?? "")
    ? Number(params.devicePage)
    : 1;
  const page = Math.max(1, requestedPage);
  const sql = db();
  const [settings, sales, buyers, sessions, history, logs] = await Promise.all([
    sql`SELECT value FROM site_settings WHERE key='stream'`,
    sql`SELECT (SELECT count(*) FROM stream_device_status WHERE is_demo=${demo} AND event_id=(SELECT id FROM events ORDER BY starts_at,id LIMIT 1)) AS devices,count(DISTINCT lower(trim(coalesce(o.buyer_email,u.email))))::integer AS buyers,(SELECT coalesce(sum(slots),0) FROM stream_slots WHERE is_demo=${demo} AND event_id=(SELECT id FROM events ORDER BY starts_at,id LIMIT 1)) AS slots,count(DISTINCT o.id)::integer AS orders,coalesce(sum(i.quantity),0)::integer AS packages
      FROM orders o JOIN order_items i ON i.order_id=o.id LEFT JOIN users u ON u.id=o.user_id
      WHERE o.is_demo=${demo} AND o.status='CONFIRMED' AND i.purchased_mode='LIVESTREAM' AND i.purchased_event=(SELECT id FROM events ORDER BY starts_at,id LIMIT 1)`,
    sql`SELECT o.id,e.id AS entitlement_id,coalesce(o.buyer_name,u.name) AS name,
        coalesce(o.buyer_email,u.email) AS email,e.active,e.revoked_at,e.withdrawn_units, (SELECT count(*) FROM stream_device_status d WHERE d.event_id=e.event_id AND d.is_demo=${demo} AND d.email=lower(trim(coalesce(o.buyer_email,u.email)))) AS devices,
        (SELECT sum(b.slots) FROM stream_slots b WHERE b.event_id=e.event_id AND b.is_demo=${demo} AND b.email=lower(trim(coalesce(o.buyer_email,u.email)))) AS quota,
        sum(i.quantity)::integer AS packages
      FROM orders o JOIN order_items i ON i.order_id=o.id JOIN ticket_classes c ON c.id=i.class_id
      LEFT JOIN stream_entitlements e ON e.order_id=o.id AND e.event_id=i.purchased_event
      LEFT JOIN users u ON u.id=o.user_id
      WHERE o.is_demo=${demo} AND o.status='CONFIRMED' AND i.purchased_mode='LIVESTREAM' AND i.purchased_event=(SELECT id FROM events ORDER BY starts_at,id LIMIT 1)
        AND (${query}='' OR strpos(lower(coalesce(o.buyer_name,u.name,'')),${query})>0
          OR strpos(lower(coalesce(o.buyer_email,u.email,'')),${query})>0 OR strpos(o.id::text,${query})>0)
      GROUP BY o.id,e.id,u.id ORDER BY o.created_at DESC,o.id DESC,e.id DESC
      LIMIT ${pageSize + 1} OFFSET ${(page - 1) * pageSize}`,
    sql`SELECT d.*,coalesce(o.buyer_name,u.name) AS name FROM stream_device_status d
      JOIN orders o ON o.id=d.order_id LEFT JOIN users u ON u.id=o.user_id
      WHERE d.is_demo=${demo} AND d.event_id=(SELECT id FROM events ORDER BY starts_at,id LIMIT 1)
      AND (${query}='' OR strpos(d.email,${query})>0 OR strpos(lower(coalesce(o.buyer_name,u.name,'')),${query})>0)
      ORDER BY d.last_heartbeat DESC,d.id LIMIT ${pageSize + 1} OFFSET ${(devicePage - 1) * pageSize}`,
    sql`SELECT s.id,s.device_label,s.last_heartbeat,coalesce(o.buyer_email,u.email) AS email
      FROM stream_viewer_sessions s JOIN stream_entitlements e ON e.id=s.entitlement_id
      JOIN orders o ON o.id=e.order_id LEFT JOIN users u ON u.id=o.user_id
      WHERE o.is_demo=${demo} AND s.event_id=(SELECT id FROM events ORDER BY starts_at,id LIMIT 1)
      AND (NOT s.active OR s.last_heartbeat<=now()-interval '90 seconds')
      AND (${query}='' OR strpos(lower(coalesce(o.buyer_email,u.email,'')),${query})>0)
      ORDER BY s.last_heartbeat DESC,s.id LIMIT 30`,
    sql`SELECT l.id,l.action,l.created_at FROM audit_logs l LEFT JOIN users u ON u.id=l.actor_id
      WHERE l.action IN ('UPDATE_LIVESTREAM_OPERATIONS','REVOKE_STREAM_ENTITLEMENT',
        'RESTORE_STREAM_ENTITLEMENT','END_STREAM_VIEWER_SESSION','STREAM_SESSION_TAKEOVER')
        AND coalesce(u.is_demo,(l.details->>'demo')::boolean,false)=${demo}
      ORDER BY l.created_at DESC LIMIT 30`,
  ]);
  const [salesReadiness, playbackReadiness] = demo
    ? [
        { ready: true, missing: [] },
        { ready: true, missing: [] },
      ]
    : await Promise.all([
        productionReadiness("LIVESTREAM"),
        productionReadiness("LIVESTREAM", "playback"),
      ]);
  const quota = brevoQuotaConfiguration();
  const config = normalizeStreamConfig(settingValue(settings[0]?.value));
  const youtubeId =
    config.provider === "youtube"
      ? config.videoId ||
        parseStreamVideoSource(
          "youtube",
          process.env.YOUTUBE_LIVE_VIDEO_ID ||
            process.env.YOUTUBE_LIVE_URL ||
            "",
        )
      : undefined;
  const connection = youtubeId
    ? "configured"
    : await createStreamingProvider(config.provider).connectionStatus();
  const enabledStates: Record<typeof config.state, [string, string]> = {
    NOT_STARTED: ["Belum mulai", "Not started"],
    WAITING: ["Ruang tunggu", "Waiting"],
    LIVE: ["Sedang tayang", "Live"],
    INTERRUPTED: ["Gangguan", "Interrupted"],
    ENDED: ["Selesai", "Ended"],
  };
  const savedMessages: Record<string, string> = {
    settings: en
      ? "Livestream settings saved."
      : "Pengaturan livestream disimpan.",
    restored: en
      ? "Viewing access restored."
      : "Akses menonton sudah dipulihkan.",
    revoked: en ? "Buyer access revoked." : "Akses pembeli dicabut.",
    session: en ? "Viewing session ended." : "Sesi penonton diakhiri.",
  };
  const errors: Record<string, string> = {
    validation: en
      ? "Check the dates and broadcast status."
      : "Cek tanggal dan status siaran.",
    video: en
      ? "Set a valid video ID before enabling playback."
      : "Isi ID video yang valid sebelum membuka tayangan.",
    schedule: en
      ? "The end must be after the start."
      : "Waktu selesai harus setelah waktu mulai.",
    readiness: en
      ? "Playback was not activated. Complete the verified playback checks below."
      : "Tayangan belum diaktifkan. Lengkapi verifikasi penayangan di bawah.",
    access: en
      ? "The session or access has already changed."
      : "Sesi atau hak akses sudah berubah.",
  };
  const label = (id: string, english: string) => (en ? english : id);
  const formatDate = (value: string) =>
    `${new Intl.DateTimeFormat(locale === "en" ? "en-GB" : "id-ID", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "Asia/Jakarta",
    }).format(new Date(value))} WIB`;
  const pageHref = (next: number) =>
    `/admin/livestream?${new URLSearchParams({ page: String(next), ...(query ? { query } : {}) })}#buyers`;

  return (
    <main className="ops-page">
      <h1>{label("Operasi livestream", "Livestream operations")}</h1>
      {params.saved && Object.hasOwn(savedMessages, params.saved) && (
        <p role="status" className="demo-result">
          {savedMessages[params.saved]}
        </p>
      )}
      {params.error && Object.hasOwn(errors, params.error) && (
        <p role="alert" className="checkout-warning">
          {errors[params.error]}
        </p>
      )}
      <div className="metric-grid">
        <div>
          <span>{label("Email pembeli", "Buyer emails")}</span>
          <strong>{sales[0].buyers}</strong>
        </div>
        <div>
          <span>
            {label("Batas perangkat aktif", "Total device allowance")}
          </span>
          <strong>{sales[0].slots}</strong>
        </div>
        <div>
          <span>{label("Pesanan terkonfirmasi", "Confirmed orders")}</span>
          <strong>{sales[0]?.orders ?? 0}</strong>
        </div>
        <div>
          <span>{label("Paket terjual", "Packages sold")}</span>
          <strong>{sales[0]?.packages ?? 0}</strong>
        </div>
        <div>
          <span>{label("Sesi aktif", "Active sessions")}</span>
          <strong>{sales[0].devices}</strong>
        </div>
        <div>
          <span>{label("Hak menonton dicabut", "Revoked tickets")}</span>
          <strong>
            {Math.max(0, Number(sales[0].packages) - Number(sales[0].slots))}
          </strong>
        </div>
        <div>
          <span>{label("Penyedia tayangan", "Playback provider")}</span>
          <strong>
            {connection === "configured"
              ? label("Dikonfigurasi", "Configured")
              : connection === "simulation"
                ? label("Simulasi", "Simulation")
                : label("Belum diatur", "Not configured")}
          </strong>
        </div>
      </div>

      <section
        className="panel"
        aria-label={
          en
            ? "Sales and playback readiness"
            : "Kesiapan penjualan dan penayangan"
        }
      >
        <h2>
          {en
            ? "Presales and broadcast activation"
            : "Prapenjualan dan aktivasi siaran"}
        </h2>
        {[
          {
            title: en ? "Common sales checks" : "Persyaratan umum penjualan",
            value: salesReadiness,
          },
          {
            title: en ? "Playback readiness" : "Kesiapan penayangan",
            value: playbackReadiness,
          },
        ].map((item) => (
          <div key={item.title}>
            <h3>
              {item.title} ·{" "}
              {item.value.ready
                ? en
                  ? "Ready"
                  : "Siap"
                : en
                  ? "Incomplete"
                  : "Belum lengkap"}
            </h3>
            <ul>
              {item.value.missing.map((key) => (
                <li key={key}>{readinessLabel(key, locale)}</li>
              ))}
            </ul>
          </div>
        ))}
        <p>
          {en
            ? `The site allows ${quota.dailyLimit} emails per day, including ${quota.otpReserve} reserved for one-time codes. Viewers can reuse their emailed code. Check the remaining quota before resending.`
            : `Batas situs ${quota.dailyLimit} email sehari, termasuk ${quota.otpReserve} untuk kode sekali pakai. Penonton bisa memakai ulang kode dari email. Cek sisa kuota sebelum mengirim ulang.`}
        </p>
        {user.role === "ADMIN" && (
          <Link href="/admin/inventory#livestream-packages">
            {en
              ? "Manage livestream packages and sales"
              : "Kelola paket dan penjualan livestream"}
          </Link>
        )}
      </section>
      <section className="dashboard-section" aria-labelledby="playback-heading">
        <h2 id="playback-heading">{label("Tayangan", "Playback")}</h2>
        <p role="status">
          {label("Status tersimpan", "Saved state")}:{" "}
          {enabledStates[config.state][en ? 1 : 0]} ·{" "}
          {config.viewerAccess
            ? label("Tayangan situs diizinkan", "Website playback allowed")
            : label("Tayangan situs ditutup", "Website playback disabled")}
        </p>
        <form
          key={JSON.stringify(config)}
          className="panel admin-form"
          action={updateLivestreamOperations}
        >
          <label>
            {label("Penyedia", "Provider")}
            <select name="provider" defaultValue={config.provider}>
              {(demo || config.provider === "simulation") && (
                <option value="simulation" disabled={!demo}>
                  {label("Simulasi", "Simulation")}
                </option>
              )}
              <option value="youtube">YouTube Live</option>
              <option value="cloudflare">Cloudflare Stream</option>
            </select>
          </label>
          <label>
            {label(
              "URL atau ID video YouTube / UID Cloudflare",
              "YouTube URL or video ID / Cloudflare UID",
            )}
            <input
              name="videoSource"
              maxLength={500}
              defaultValue={config.videoId || ""}
            />
          </label>
          <label>
            {label("Status siaran", "Broadcast state")}
            <select name="state" defaultValue={config.state}>
              {broadcastStates.map((state) => (
                <option key={state} value={state}>
                  {enabledStates[state][en ? 1 : 0]}
                </option>
              ))}
            </select>
          </label>
          <label>
            {label("Mulai (ISO, WIB)", "Start (ISO, WIB)")}
            <input
              name="scheduledStart"
              defaultValue={config.scheduledStart}
              required
            />
          </label>
          <label>
            {label("Selesai (ISO, WIB)", "End (ISO, WIB)")}
            <input
              name="scheduledEnd"
              defaultValue={config.scheduledEnd}
              required
            />
          </label>
          <p>
            {label(
              "Satu tiket berlaku untuk satu perangkat. Pembelian dengan email yang sama dijumlahkan.",
              "One device per ticket. Purchases with the same email add up.",
            )}
          </p>
          <label>
            {label("Pesan gangguan", "Maintenance message")}
            <textarea
              name="maintenanceMessage"
              maxLength={300}
              defaultValue={config.maintenanceMessage}
            />
          </label>
          <label className="check">
            <input
              type="checkbox"
              name="viewerAccess"
              defaultChecked={config.viewerAccess}
            />{" "}
            {label("Izinkan tayangan di situs", "Allow website playback")}
          </label>
          <AdminSubmitButton pendingLabel={label("Menyimpan…", "Saving…")}>
            {label("Simpan pengaturan", "Save settings")}
          </AdminSubmitButton>
        </form>
        <p className="hint">
          {label(
            "Mulai siaran di OBS atau YouTube Studio. Pengaturan ini hanya mengontrol tayangan di website.",
            "Start the broadcast in OBS or YouTube Studio. These settings only control website playback.",
          )}
        </p>
        {youtubeId && (
          <details>
            <summary>{label("Pratinjau YouTube", "YouTube preview")}</summary>
            <div className="stream-frame">
              <iframe
                loading="lazy"
                title="YouTube Live"
                src={`https://www.youtube-nocookie.com/embed/${youtubeId}?playsinline=1&rel=0`}
                allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
                referrerPolicy="strict-origin-when-cross-origin"
                allowFullScreen
              />
            </div>
          </details>
        )}
      </section>

      <section
        id="sessions"
        className="dashboard-section"
        aria-labelledby="sessions-heading"
      >
        <h2 id="sessions-heading">
          {label("Sesi penonton", "Viewing sessions")}
        </h2>
        {devicePage > 1 && (
          <Link
            href={
              "?query=" +
              encodeURIComponent(query) +
              "&devicePage=" +
              (devicePage - 1) +
              "#sessions"
            }
          >
            {label("Sebelumnya", "Previous")}
          </Link>
        )}
        {sessions.length > pageSize && (
          <Link
            href={
              "?query=" +
              encodeURIComponent(query) +
              "&devicePage=" +
              (devicePage + 1) +
              "#sessions"
            }
          >
            {label("Berikutnya", "Next")}
          </Link>
        )}
        {sessions.length ? (
          <div className="record-list">
            {sessions.slice(0, pageSize).map((session) => (
              <article className="record" key={session.id}>
                <div>
                  <strong>{session.name ?? label("Pembeli", "Buyer")}</strong>
                  <p>
                    {session.email} · {session.device_label} ·{" "}
                    {formatDate(session.last_heartbeat)}
                  </p>
                </div>
                <form action={endViewerSession}>
                  <input type="hidden" name="sessionId" value={session.id} />
                  <AdminSubmitButton
                    className="secondary-button"
                    pendingLabel={label("Mengakhiri…", "Ending…")}
                  >
                    {label("Akhiri sesi", "End session")}
                  </AdminSubmitButton>
                </form>
              </article>
            ))}
          </div>
        ) : (
          <p className="empty">
            {label("Belum ada sesi aktif.", "No active sessions.")}
          </p>
        )}
        {!!history.length && (
          <details>
            <summary>
              {label(
                "Riwayat perangkat · terakhir aktif",
                "Device history · last active",
              )}
            </summary>
            {history.map((s) => (
              <p key={s.id}>
                {s.email} · {s.device_label || "Browser"} ·{" "}
                {formatDate(s.last_heartbeat)}
              </p>
            ))}
          </details>
        )}
      </section>

      <section
        id="buyers"
        className="dashboard-section"
        aria-labelledby="buyers-heading"
      >
        <h2 id="buyers-heading">
          {label("Pembeli livestream", "Livestream buyers")}
        </h2>
        <form action="/admin/livestream#buyers" className="ops-links">
          <label>
            {label("Nama, email, atau pesanan", "Name, email, or order")}{" "}
            <input
              name="query"
              type="search"
              maxLength={100}
              defaultValue={query}
            />
          </label>
          <button className="secondary-button" type="submit">
            {label("Cari", "Search")}
          </button>
        </form>
        {buyers.length ? (
          <div
            className="table-scroll"
            tabIndex={0}
            role="region"
            aria-labelledby="buyers-heading"
          >
            <table>
              <thead>
                <tr>
                  <th scope="col">{label("Pembeli", "Buyer")}</th>
                  <th scope="col">Email</th>
                  <th scope="col">{label("Pesanan", "Order")}</th>
                  <th scope="col">{label("Paket", "Packages")}</th>
                  <th scope="col">{label("Akses", "Access")}</th>
                  <th scope="col">{label("Tindakan", "Actions")}</th>
                </tr>
              </thead>
              <tbody>
                {buyers.slice(0, pageSize).map((buyer) => (
                  <tr key={buyer.entitlement_id ?? buyer.id}>
                    <th scope="row">{buyer.name ?? "—"}</th>
                    <td>
                      {buyer.email ?? "—"}
                      <br />
                      {buyer.devices}/{buyer.quota ?? 0}{" "}
                      {label("perangkat aktif", "devices active")}
                    </td>
                    <td>{buyer.id.slice(0, 8)}</td>
                    <td>{buyer.packages}</td>
                    <td>
                      {buyer.revoked_at
                        ? label("Dicabut", "Revoked")
                        : buyer.active
                          ? label("Aktif", "Active")
                          : label("Belum aktif", "Inactive")}
                    </td>
                    <td>
                      {buyer.withdrawn_units > 0 && (
                        <form action={restoreStreamEntitlement}>
                          <input
                            type="hidden"
                            name="entitlementId"
                            value={buyer.entitlement_id}
                          />
                          <input
                            type="hidden"
                            name="expected"
                            value={buyer.withdrawn_units}
                          />
                          <label>
                            {label(
                              "Jumlah tiket yang dipulihkan",
                              "Tickets to restore",
                            )}
                            <input
                              name="units"
                              type="number"
                              min={1}
                              max={buyer.withdrawn_units}
                              required
                            />
                          </label>
                          <label>
                            {label(
                              "Alasan pemulihan",
                              "Reason for restoring access",
                            )}
                            <input
                              name="reason"
                              minLength={5}
                              maxLength={500}
                              required
                            />
                          </label>
                          <label>
                            <input type="checkbox" name="confirm" required />
                            {label(
                              "Saya sudah memeriksa hak menonton pembeli",
                              "I verified the buyer’s viewing rights",
                            )}
                          </label>
                          <AdminSubmitButton
                            pendingLabel={label("Memulihkan…", "Restoring…")}
                          >
                            {label("Pulihkan akses", "Restore access")}
                          </AdminSubmitButton>
                        </form>
                      )}
                      {buyer.active && !buyer.revoked_at && (
                        <form action={revokeStreamEntitlement}>
                          <label>
                            {label(
                              "Alasan pencabutan",
                              "Reason for revocation",
                            )}
                            <input
                              name="reason"
                              minLength={5}
                              maxLength={500}
                              required
                            />
                          </label>
                          <label>
                            {label(
                              "Jumlah tiket yang dicabut",
                              "Tickets to revoke",
                            )}
                            <input
                              name="units"
                              type="number"
                              min={1}
                              max={buyer.packages - buyer.withdrawn_units}

                              required
                            />
                          </label>
                          <input
                            type="hidden"
                            name="expected"
                            value={buyer.packages - buyer.withdrawn_units}
                          />
                          <label>
                            <input name="confirm" type="checkbox" required />
                            {label(
                              "Saya mengerti perangkat yang melebihi batas akan keluar. Dana tidak dikembalikan otomatis.",
                              "Devices over the limit will be signed out. No automatic refund.",
                            )}
                          </label>
                          <input
                            type="hidden"
                            name="entitlementId"
                            value={buyer.entitlement_id}
                          />
                          <AdminSubmitButton
                            className="secondary-button"
                            pendingLabel={label("Mencabut…", "Revoking…")}
                          >
                            {label("Cabut akses", "Revoke access")}
                          </AdminSubmitButton>
                        </form>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="empty">
            {label("Tidak ada pembeli yang cocok.", "No matching buyers.")}
          </p>
        )}
        {(page > 1 || buyers.length > pageSize) && (
          <nav
            className="ops-links"
            aria-label={label("Halaman pembeli", "Buyer pages")}
          >
            {page > 1 && (
              <Link href={pageHref(page - 1)}>
                {label("Sebelumnya", "Previous")}
              </Link>
            )}
            <span>
              {label("Halaman", "Page")} {page}
            </span>
            {buyers.length > pageSize && (
              <Link href={pageHref(page + 1)}>
                {label("Berikutnya", "Next")}
              </Link>
            )}
          </nav>
        )}
      </section>

      <section className="dashboard-section" aria-labelledby="activity-heading">
        <h2 id="activity-heading">
          {label("Aktivitas siaran", "Broadcast activity")}
        </h2>
        {logs.length ? (
          <ul className="record-list">
            {logs.map((log) => (
              <li className="record" key={log.id}>
                {
                  (
                    {
                      UPDATE_LIVESTREAM_OPERATIONS: label(
                        "Pengaturan diubah",
                        "Settings changed",
                      ),
                      REVOKE_STREAM_ENTITLEMENT: label(
                        "Akses dicabut",
                        "Access revoked",
                      ),
                      END_STREAM_VIEWER_SESSION: label(
                        "Sesi diakhiri",
                        "Session ended",
                      ),
                      STREAM_SESSION_TAKEOVER: label(
                        "Sesi berpindah perangkat",
                        "Viewer switched device",
                      ),
                    } as Record<string, string>
                  )[log.action]
                }
                <time dateTime={new Date(log.created_at).toISOString()}>
                  {formatDate(log.created_at)}
                </time>
              </li>
            ))}
          </ul>
        ) : (
          <p className="empty">
            {label("Belum ada aktivitas.", "No activity yet.")}
          </p>
        )}
      </section>
    </main>
  );
}
