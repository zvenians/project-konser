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
        router.refresh();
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
        router.refresh();
        if (serverNow === undefined) void sync();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", visible);
      void sync();
    }
    update();
    return () => {
      finished = true;
      controller.abort();
      window.clearInterval(timer);
      if (typeof document !== "undefined")
        document.removeEventListener("visibilitychange", visible);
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
        en ? (
          "Checking reservation…"
        ) : (
          "Memeriksa reservasi…"
        )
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
