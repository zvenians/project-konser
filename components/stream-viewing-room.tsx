"use client";
import { LiveGiving } from "./live-giving";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { ViewerStreamConfig } from "@/lib/streaming";
import type { PlaybackAccess } from "@/lib/providers";
import "./stream-viewing-room.css";

type Payload = {
  session: string;
  config: ViewerStreamConfig;
  playback: PlaybackAccess | null;
  retainPlayback?: boolean;
  playbackError?: boolean;
  accessExpiresAt: number;
};

const storageKey = "sof_stream_session";
const blockingErrors = new Set([
  "AUTH_REQUIRED",
  "LIVESTREAM_ENTITLEMENT_REQUIRED",
  "SESSION_ENDED",
  "SESSION_LIMIT_REACHED",
]);

export function StreamViewingRoom({ locale }: { locale: "id" | "en" }) {
  const label = (id: string, en: string) => (locale === "en" ? en : id);
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [now, setNow] = useState(0);
  const busyRef = useRef(false);
  const lastPlayback = useRef<PlaybackAccess | null>(null);
  const blocked = useRef(false);
  const activeRequest = useRef<AbortController | null>(null);
  const interval = useRef(12000);
  const failures = useRef(0);
  const lastAttempt = useRef(0);
  const [panel, setPanel] = useState<{
    limit: number;
    devices: { id: string; label: string; own: boolean; last: string }[];
  } | null>(null);
  const load = useCallback(
    async (reason: "auto" | "retry", endDevice?: string) => {
      if (!navigator.onLine) {
        setError("OFFLINE");
        setBusy(false);
        return;
      }
      if (
        busyRef.current ||
        (reason === "auto" && blocked.current) ||
        (reason === "auto" && Date.now() - lastAttempt.current < 1_000)
      )
        return;
      busyRef.current = true;
      lastAttempt.current = Date.now();
      const controller = new AbortController();
      activeRequest.current = controller;
      const timeout = setTimeout(() => controller.abort(), 10_000);
      if (reason !== "auto") setBusy(true);
      try {
        if (reason === "retry" && blocked.current)
          sessionStorage.removeItem(storageKey);
        const session = sessionStorage.getItem(storageKey) || "";
        const previous = lastPlayback.current;
        const response = await fetch("/api/livestream/access", {
          method: "POST",
          cache: "no-store",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(session && /^[A-Za-z0-9_-]{43}$/.test(session)
              ? { session }
              : {}),
            endDevice,
            refreshPlayback:
              reason !== "auto" ||
              previous?.provider !== "cloudflare" ||
              Date.parse(previous.expiresAt) <= Date.now() + 30_000,
          }),
        });
        const payload = await response.json();
        if (activeRequest.current !== controller) return;
        if (payload.devices)
          setPanel({ devices: payload.devices, limit: payload.limit });
        else setPanel(null);
        if (payload.error === "DEVICE_ENDED") {
          if (payload.devices.some((d: { own: boolean }) => d.own)) {
            setBusy(false);
            return;
          }
          sessionStorage.removeItem(storageKey);
          setData(null);
          lastPlayback.current = null;
          blocked.current = true;
          setError("SESSION_ENDED");
          setBusy(false);
          return;
        }
        if (!response.ok) {
          if (response.status >= 500 || response.status === 429)
            throw new Error("Transient access failure");
          blocked.current = blockingErrors.has(payload.error);
          lastPlayback.current = null;
          setData(null);
          setError(payload.error || "PLAYBACK_UNAVAILABLE");
          return;
        }
        sessionStorage.setItem(storageKey, payload.session);
        interval.current =
          payload.config?.state === "LIVE"
            ? 20000
            : payload.config?.state === "INTERRUPTED"
              ? 12000
              : Date.parse(payload.config?.scheduledStart) - Date.now() > 60000
                ? 40000
                : 16000;
        failures.current = 0;
        const retainOnProviderFailure =
          payload.playbackError &&
          previous?.provider === "cloudflare" &&
          Date.parse(previous.expiresAt) > Date.now();
        const playback =
          payload.retainPlayback || retainOnProviderFailure
            ? lastPlayback.current
            : payload.playback;
        lastPlayback.current = playback;
        blocked.current = false;
        setNow(Date.now());
        setData({ ...payload, playback });
        setError(payload.playbackError ? "PLAYBACK_UNAVAILABLE" : "");
      } catch {
        if (activeRequest.current !== controller) return;
        failures.current = Math.min(failures.current + 1, 4);
        setError("PLAYBACK_UNAVAILABLE");
      } finally {
        clearTimeout(timeout);
        if (activeRequest.current === controller) {
          activeRequest.current = null;
          busyRef.current = false;
          setBusy(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    let disposed = false;
    let poll: ReturnType<typeof setTimeout>;
    const tick = async () => {
      setNow(Date.now());
      // Avoid renewing a second hidden tab when a visible tab owns the same session.
      if (document.hidden && navigator.locks && lastPlayback.current) {
        await navigator.locks.request(
          "sof-viewer-visible",
          { ifAvailable: true },
          async (lock) => {
            if (lock) await load("auto");
          },
        );
      } else await load("auto");
      if (!disposed) {
        const delay = failures.current
          ? Math.min(12_000, 1_000 * 2 ** (failures.current - 1))
          : interval.current;
        poll = setTimeout(tick, delay + Math.random() * 3_000);
      }
    };
    let release: (() => void) | undefined;
    const visibility = () => {
      release?.();
      release = undefined;
      if (!document.hidden && navigator.locks) {
        const visible = new Promise<void>((resolve) => {
          release = resolve;
        });
        void navigator.locks.request(
          "sof-viewer-visible",
          { mode: "shared" },
          () => visible,
        );
      }
    };
    visibility();
    document.addEventListener("visibilitychange", visibility);
    poll = setTimeout(tick, 0);
    const reconnect = () => {
      if (document.visibilityState === "visible") void load("auto");
    };
    window.addEventListener("online", reconnect);
    window.addEventListener("offline", reconnect);
    document.addEventListener("visibilitychange", reconnect);
    const clock = setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", visibility);
      release?.();
      clearTimeout(poll);
      clearInterval(clock);
      window.removeEventListener("online", reconnect);
      window.removeEventListener("offline", reconnect);
      document.removeEventListener("visibilitychange", reconnect);
      activeRequest.current?.abort();
      activeRequest.current = null;
      busyRef.current = false;
    };
  }, [load]);

  const state = data?.config.state ?? "NOT_STARTED";
  const playback =
    data &&
    now < data.accessExpiresAt &&
    data.config.state === "LIVE" &&
    (data?.playback?.provider !== "cloudflare" ||
      Date.parse(data.playback.expiresAt) > now)
      ? data?.playback
      : null;
  const timeRemaining =
    data && now
      ? Math.max(
          0,
          Math.floor((Date.parse(data.config.scheduledStart) - now) / 1000),
        )
      : 0;
  const countdown = [
    [Math.floor(timeRemaining / 86400), label("h", "d")],
    [Math.floor((timeRemaining % 86400) / 3600), label("j", "h")],
    [Math.floor((timeRemaining % 3600) / 60), "m"],
    [timeRemaining % 60, "s"],
  ]
    .map(([value, unit]) => `${String(value).padStart(2, "0")}${unit}`)
    .join(" ");
  const stateLabel = {
    NOT_STARTED: label("Belum mulai", "Not started"),
    WAITING: label("Ruang tunggu", "Waiting room"),
    LIVE: label("Sedang tayang", "Live"),
    INTERRUPTED: label("Siaran terputus", "Broadcast interrupted"),
    ENDED: label("Siaran selesai", "Broadcast ended"),
  }[state];
  const errorLabel =
    (
      {
        OFFLINE: label(
          "Koneksi internet terputus. Tayangan akan diperiksa kembali saat tersambung.",
          "You are offline. Playback will be checked when you reconnect.",
        ),
        AUTH_REQUIRED: label(
          "Sesi verifikasi email telah berakhir. Masuk kembali.",
          "Your email verification expired. Sign in again.",
        ),
        LIVESTREAM_ENTITLEMENT_REQUIRED: label(
          "Tidak ada akses livestream aktif untuk email ini.",
          "There is no active livestream access for this email.",
        ),
        SESSION_ENDED: label(
          "Sesi tayangan telah berakhir.",
          "The viewing session ended.",
        ),
        SESSION_LIMIT_REACHED: label(
          "Semua perangkat sedang dipakai. Pilih satu perangkat untuk keluar, lalu coba lagi.",
          "All devices are in use. Sign out one device and try again.",
        ),
      } as Record<string, string>
    )[error] ??
    label(
      "Tayangan sementara tidak tersedia.",
      "Playback is temporarily unavailable.",
    );

  return (
    <main className="stream-room">
      <header className="stream-room-head">
        <div>
          <p className="eyebrow">SYMPHONY OF FAITH</p>
          <h1>{label("Ruang tayang langsung", "Live viewing room")}</h1>
          {data && (
            <p>
              {new Intl.DateTimeFormat(locale, {
                dateStyle: "full",
                timeStyle: "short",
                timeZone: "Asia/Jakarta",
              }).format(new Date(data.config.scheduledStart))}{" "}
              WIB
            </p>
          )}
        </div>
        <Link href="/claim-ticket">
          {label("Klaim tiket", "Claim tickets")}
        </Link>
      </header>
      <section className="stream-stage">
        {data && (
          <div className="stream-status-line" role="status">
            <span className={`broadcast-dot state-${state.toLowerCase()}`} />
            {stateLabel}
            <span>
              {state === "ENDED"
                ? label("Sesi selesai", "Session complete")
                : now < data.accessExpiresAt
                  ? label("Akses terverifikasi", "Access verified")
                  : label("Menghubungkan kembali", "Reconnecting")}
            </span>
          </div>
        )}
        {data && (
          <div className="stream-frame">
            {playback?.provider === "youtube" && (
              <iframe
                title="Symphony of Faith YouTube Live"
                src={`https://www.youtube-nocookie.com/embed/${playback.videoId}?playsinline=1&rel=0`}
                allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
                allowFullScreen
                referrerPolicy="strict-origin-when-cross-origin"
              />
            )}
            {playback?.provider === "cloudflare" && (
              <iframe
                title={label(
                  "Livestream Symphony of Faith",
                  "Symphony of Faith private livestream",
                )}
                src={playback.iframeUrl}
                allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
                allowFullScreen
              />
            )}
            {playback?.provider === "simulation" && playback.sampleUrl && (
              <video
                controls
                playsInline
                poster="/brand/church-hero-desktop.webp"
              >
                <source src={playback.sampleUrl} />
              </video>
            )}
            {!playback && (
              <div
                className="stream-waiting"
                style={{
                  backgroundImage:
                    "linear-gradient(180deg,rgba(6,8,12,.18),rgba(6,8,12,.86)),url('/brand/church-hero-desktop.webp')",
                }}
              >
                <h2>
                  {state === "ENDED" || state === "INTERRUPTED"
                    ? stateLabel
                    : state === "LIVE"
                      ? label("Menunggu tayangan", "Waiting for playback")
                      : label(
                          "Siaran akan tampil di sini",
                          "The broadcast will appear here",
                        )}
                </h2>
                {(state === "NOT_STARTED" || state === "WAITING") &&
                  timeRemaining > 0 && <strong>{countdown}</strong>}
              </div>
            )}
          </div>
        )}
        {data &&
          (data.config.maintenanceMessage || state === "INTERRUPTED") && (
            <p className="stream-operator-message" role="status">
              {data.config.maintenanceMessage ||
                label(
                  "Siaran sedang terganggu. Halaman ini akan memeriksa pembaruan secara otomatis.",
                  "The broadcast is interrupted. This page will check for updates automatically.",
                )}
            </p>
          )}
        {busy && (
          <p role="status" className="stream-feedback">
            {label("Memeriksa siaran.", "Checking broadcast.")}
          </p>
        )}
        {error && (
          <div className="stream-feedback error" role="status">
            <strong>{errorLabel}</strong>
            <div>
              {error === "AUTH_REQUIRED" ? (
                <a href="/livestream">
                  {label("Verifikasi ulang", "Verify again")}
                </a>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void load("retry")}
                >
                  {label("Coba lagi", "Retry")}
                </button>
              )}
            </div>
          </div>
        )}
        {panel && (
          <details
            className="stream-devices"
            open={error === "SESSION_LIMIT_REACHED" || undefined}
          >
            <summary>
              {label("Perangkat aktif", "Active devices")} (
              {panel.devices.length}/{panel.limit})
            </summary>
            <p>
              {panel.limit} {label("tiket", "tickets")} ·{" "}
              {panel.limit - panel.devices.length}{" "}
              {label("perangkat masih bisa masuk", "devices available")}
            </p>
            <p>
              {label(
                "Jika koneksi terputus, tunggu hingga 90 detik atau keluarkan perangkat lama. Browser lain dihitung sebagai perangkat berbeda.",
                "If disconnected, wait up to 90 seconds or sign out the old device. Each browser counts separately.",
              )}
            </p>
            {panel.devices.map((d) => (
              <div key={d.id}>
                <span>
                  {d.label}{" "}
                  {d.own ? label("(perangkat ini)", "(this device)") : ""} ·{" "}
                  {new Date(d.last).toLocaleTimeString(
                    locale === "id" ? "id-ID" : "en-GB",
                    { timeZone: "Asia/Jakarta" },
                  )}{" "}
                  WIB
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (
                      confirm(
                        label(
                          "Keluarkan perangkat ini?",
                          "Sign out this device?",
                        ) +
                          " " +
                          d.label,
                      )
                    )
                      void load("retry", d.id);
                  }}
                >
                  {d.own
                    ? label(
                        "Keluar dari perangkat ini",
                        "Sign out on this device",
                      )
                    : label("Keluarkan perangkat", "Sign out device")}
                </button>
              </div>
            ))}
          </details>
        )}
        {playback?.provider === "youtube" && (
          <p className="stream-notice">
            {label(
              "Akses situs dibatasi, tetapi tautan YouTube unlisted tetap bisa dibagikan di luar situs.",
              "Website access is restricted, but an unlisted YouTube link can still be shared outside the website.",
            )}
          </p>
        )}
      </section>
      {data && <LiveGiving locale={locale} session={data.session} />}
    </main>
  );
}
