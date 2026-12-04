"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { ViewerStreamConfig } from "@/lib/streaming";
import type { PlaybackAccess } from "@/lib/providers";

type Payload = {
  session: string;
  config: ViewerStreamConfig;
  playback: PlaybackAccess | null;
  retainPlayback?: boolean;
  playbackError?: boolean;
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
  const load = useCallback(async (reason: "auto" | "retry" | "takeover") => {
    if (busyRef.current || (reason === "auto" && blocked.current)) return;
    busyRef.current = true;
    if (reason !== "auto") setBusy(true);
    if (reason === "retry" && blocked.current)
      sessionStorage.removeItem(storageKey);
    try {
      const session = sessionStorage.getItem(storageKey) || "";
      const previous = lastPlayback.current;
      const response = await fetch("/api/livestream/access", {
        method: "POST",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(session && /^[A-Za-z0-9_-]{43}$/.test(session)
            ? { session }
            : {}),
          takeover: reason === "takeover",
          refreshPlayback:
            previous?.provider !== "cloudflare" ||
            Date.parse(previous.expiresAt) <= Date.now() + 30_000,
        }),
      });
      const payload = await response.json();
      if (!response.ok) {
        blocked.current = blockingErrors.has(payload.error);
        lastPlayback.current = null;
        setData(null);
        setError(payload.error || "PLAYBACK_UNAVAILABLE");
        return;
      }
      sessionStorage.setItem(storageKey, payload.session);
      const playback = payload.retainPlayback
        ? lastPlayback.current
        : payload.playback;
      lastPlayback.current = playback;
      blocked.current = false;
      setData({ ...payload, playback });
      setError(payload.playbackError ? "PLAYBACK_UNAVAILABLE" : "");
    } catch {
      lastPlayback.current = null;
      setData(null);
      setError("PLAYBACK_UNAVAILABLE");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    const initial = setTimeout(() => {
      setNow(Date.now());
      void load("auto");
    }, 0);
    const poll = setInterval(() => {
      void load("auto");
    }, 15_000);
    const clock = setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      clearTimeout(initial);
      clearInterval(poll);
      clearInterval(clock);
    };
  }, [load]);

  const state = data?.config.state ?? "NOT_STARTED";
  const playback = data?.playback;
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
          "Batas sesi tercapai. Tayangan masih aktif di perangkat atau tab lain.",
          "The session limit was reached. Playback is active on another device or tab.",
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
            <span>{label("Akses terverifikasi", "Access verified")}</span>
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
                    : label(
                        "Siaran akan tampil di sini",
                        "The broadcast will appear here",
                      )}
                </h2>
                {state !== "ENDED" && timeRemaining > 0 && (
                  <strong>{countdown}</strong>
                )}
                {data.config.maintenanceMessage && (
                  <p>{data.config.maintenanceMessage}</p>
                )}
              </div>
            )}
          </div>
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
                <button type="button" onClick={() => void load("retry")}>
                  {label("Coba lagi", "Retry")}
                </button>
              )}
              {error === "SESSION_LIMIT_REACHED" && (
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => void load("takeover")}
                >
                  {label(
                    "Pindahkan sesi ke perangkat ini",
                    "Move playback to this device",
                  )}
                </button>
              )}
            </div>
          </div>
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
    </main>
  );
}
