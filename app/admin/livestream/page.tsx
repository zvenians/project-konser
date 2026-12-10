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
  const page = Math.max(1, requestedPage);
  const sql = db();
  const [settings, sales, buyers, sessions, logs] = await Promise.all([
    sql`SELECT value FROM site_settings WHERE key='stream'`,
    sql`SELECT count(DISTINCT o.id)::integer AS orders,coalesce(sum(i.quantity),0)::integer AS packages
      FROM orders o JOIN order_items i ON i.order_id=o.id JOIN ticket_classes c ON c.id=i.class_id
      WHERE o.is_demo=${demo} AND o.status='CONFIRMED' AND c.mode='LIVESTREAM'`,
    sql`SELECT o.id,e.id AS entitlement_id,coalesce(o.buyer_name,u.name) AS name,
        coalesce(o.buyer_email,u.email) AS email,e.active,e.revoked_at,
        sum(i.quantity)::integer AS packages
      FROM orders o JOIN order_items i ON i.order_id=o.id JOIN ticket_classes c ON c.id=i.class_id
      LEFT JOIN stream_entitlements e ON e.order_id=o.id AND e.event_id=c.event_id
      LEFT JOIN users u ON u.id=o.user_id
      WHERE o.is_demo=${demo} AND o.status='CONFIRMED' AND c.mode='LIVESTREAM'
        AND (${query}='' OR strpos(lower(coalesce(o.buyer_name,u.name,'')),${query})>0
          OR strpos(lower(coalesce(o.buyer_email,u.email,'')),${query})>0 OR strpos(o.id::text,${query})>0)
      GROUP BY o.id,e.id,u.id ORDER BY o.created_at DESC,o.id DESC,e.id DESC
      LIMIT ${pageSize + 1} OFFSET ${(page - 1) * pageSize}`,
    sql`SELECT s.id,s.last_heartbeat,coalesce(o.buyer_name,u.name) AS name,
        coalesce(o.buyer_email,u.email) AS email
      FROM stream_viewer_sessions s JOIN stream_entitlements e ON e.id=s.entitlement_id
      JOIN orders o ON o.id=e.order_id LEFT JOIN users u ON u.id=o.user_id
      LEFT JOIN claim_sessions claim ON claim.id=s.claim_session_id
      WHERE o.is_demo=${demo} AND o.status='CONFIRMED' AND e.active=true AND e.revoked_at IS NULL
        AND s.active=true AND s.last_heartbeat>now()-interval '45 seconds'
        AND ((claim.scope='LIVESTREAM' AND claim.expires_at>now() AND claim.revoked_at IS NULL)
          OR (${demo}=true AND s.user_id IS NOT NULL AND s.claim_session_id IS NULL))
      ORDER BY s.last_heartbeat DESC`,
    sql`SELECT l.id,l.action,l.created_at FROM audit_logs l LEFT JOIN users u ON u.id=l.actor_id
      WHERE l.action IN ('UPDATE_LIVESTREAM_OPERATIONS','REVOKE_STREAM_ENTITLEMENT',
        'END_STREAM_VIEWER_SESSION','STREAM_SESSION_TAKEOVER')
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
    revoked: en ? "Buyer access revoked." : "Akses pembeli dicabut.",
    session: en ? "Viewing session ended." : "Sesi penonton diakhiri.",
  };
  const errors: Record<string, string> = {
    validation: en
      ? "Check the dates, status, and session limit."
      : "Periksa kembali tanggal, status, dan batas sesi.",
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
          <span>{label("Pesanan terkonfirmasi", "Confirmed orders")}</span>
          <strong>{sales[0]?.orders ?? 0}</strong>
        </div>
        <div>
          <span>{label("Paket terjual", "Packages sold")}</span>
          <strong>{sales[0]?.packages ?? 0}</strong>
        </div>
        <div>
          <span>{label("Sesi aktif", "Active sessions")}</span>
          <strong>{sessions.length}</strong>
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
            ? `Configured email allowance: ${quota.dailyLimit}/24 hours, including ${quota.otpReserve} reserved for OTP. 1,000 viewers need at least 1,000 OTP sends, before retries and other mail. Configuration does not upgrade the provider plan.`
            : `Kuota email terkonfigurasi: ${quota.dailyLimit}/24 jam, termasuk ${quota.otpReserve} cadangan OTP. 1.000 penonton memerlukan sedikitnya 1.000 pengiriman OTP, sebelum percobaan ulang dan email lain. Konfigurasi tidak menaikkan paket provider.`}
        </p>
        {user.role === "ADMIN" && (
          <Link href="/admin/inventory#livestream-packages">
            {en
              ? "Manage PDF mapping and package sales"
              : "Kelola mapping PDF dan penjualan paket"}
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
          <label>
            {label("Batas sesi per pembeli", "Session limit per buyer")}
            <input
              type="number"
              name="sessionLimit"
              min="1"
              max="5"
              defaultValue={config.sessionLimit}
              required
            />
          </label>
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
        {sessions.length ? (
          <div className="record-list">
            {sessions.map((session) => (
              <article className="record" key={session.id}>
                <div>
                  <strong>{session.name ?? label("Pembeli", "Buyer")}</strong>
                  <p>
                    {session.email} · {formatDate(session.last_heartbeat)}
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
                    <td>{buyer.email ?? "—"}</td>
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
                      {buyer.active && !buyer.revoked_at && (
                        <form action={revokeStreamEntitlement}>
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
