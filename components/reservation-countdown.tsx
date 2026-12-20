"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

export function ReservationCountdown({
  expiresAt,
  serverNow,
  locale,
}: {
  expiresAt: string;
  serverNow?: number;
  locale: "id" | "en";
}) {
  const router = useRouter();
  const deadline = Date.parse(expiresAt);
  const [left, setLeft] = useState(() =>
    Math.max(0, deadline - (serverNow ?? Date.now())),
  );
  const [reason, stop] = useState("");
  useEffect(() => {
    let base = performance.now();
    let origin = serverNow ?? Date.now();
    let finished = false;
    let synced = serverNow !== undefined;
    const update = () => {
      if (finished) return;
      const now = !synced ? Date.now() : origin + performance.now() - base;
      const remaining = Math.max(0, deadline - now);
      setLeft(remaining);
      if (!remaining) {
        finished = true;
        window.clearInterval(timer);
        const draft =
          typeof document !== "undefined" &&
          Array.from(
            document.querySelectorAll<HTMLInputElement>('input[type="file"]'),
          ).some((f) => f.files?.length);
        if (draft) stop("draft");
        else if (navigator.onLine === false) stop("offline");
        else {
          stop("expired");
          try {
            router.refresh();
          } catch {
            stop("offline");
          }
        }
      }
    };
    const timer = window.setInterval(update, 1000);
    const controller = new AbortController();
    async function sync() {
      if (document.hidden || finished) return;
      const start = performance.now();
      try {
        const response = await fetch("/api/reservation-time", {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) return;
        const time = await response.json();
        if (!Number.isFinite(time) || controller.signal.aborted) return;
        base = (performance.now() + start) / 2;
        synced = true;
        origin = time;
        update();
      } catch {
        /* Keep counting from the server render during a network interruption. */
      }
    }
    const visible = () => {
      if (!document.hidden) {
        void sync();
      }
    };
    const reconnect = () => {
      if (!finished) void sync();
      else if (
        !Array.from(
          document.querySelectorAll<HTMLInputElement>('input[type="file"]'),
        ).some((f) => f.files?.length)
      ) {
        stop("expired");
        router.refresh();
      }
    };
    if (typeof document !== "undefined") {
      window.addEventListener("online", reconnect);
      document.addEventListener("visibilitychange", visible);
      void sync();
    }
    update();
    return () => {
      finished = true;
      controller.abort();
      window.clearInterval(timer);
      if (typeof document !== "undefined") {
        window.removeEventListener("online", reconnect);
        document.removeEventListener("visibilitychange", visible);
      }
    };
  }, [deadline, router, serverNow]);
  const en = locale === "en";
  const t = Math.ceil(left / 1000);
  const clock = [Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
  const urgent = t <= 600,
    warning = t <= 3600;
  return (
    <p
      className="reservation-countdown"
      role="timer"
      aria-live="off"
      suppressHydrationWarning
      style={{ color: urgent ? "#ac2231" : warning ? "#884900" : undefined }}
    >
      {t === 0 ? (
        <>
          {reason === "draft"
            ? en
              ? "Time is up. Refreshing may clear your selected file."
              : "Waktu habis. File yang dipilih bisa hilang saat halaman diperbarui."
            : reason === "offline"
              ? en
                ? "You are offline. Reconnect to check your payment."
                : "Koneksi terputus. Sambungkan internet untuk mengecek pembayaran."
              : en
                ? "Time is up. Check status before paying."
                : "Waktu habis. Cek status sebelum membayar."}
          <button type="button" onClick={() => router.refresh()}>
            {en ? "Check status" : "Perbarui status"}
          </button>
        </>
      ) : (
        <>
          {urgent
            ? en
              ? "Final minutes · "
              : "Menit terakhir · "
            : warning
              ? en
                ? "One hour or less · "
                : "Satu jam atau kurang · "
              : ""}
          {en ? "Payment time left" : "Sisa waktu pembayaran"}: {clock}
        </>
      )}
    </p>
  );
}
