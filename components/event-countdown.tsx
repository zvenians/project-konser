"use client";

import { useEffect, useState } from "react";
import { countdown, event } from "@/lib/event";

const copy = {
  id: {
    label: "Hitung mundur konser",
    units: ["Hari", "Jam", "Menit", "Detik"],
    scheduled: "Konser dijadwalkan mulai",
    live: "Konser sedang berlangsung",
    ended: "Konser telah selesai",
    invalid: "Jadwal belum tersedia",
    offline: "Perkiraan, waktu belum tersinkron",
  },
  en: {
    label: "Concert countdown",
    units: ["Days", "Hours", "Minutes", "Seconds"],
    scheduled: "The concert is scheduled to start",
    live: "The concert is in progress",
    ended: "The concert has ended",
    invalid: "Schedule unavailable",
    offline: "Estimated time, clock out of sync",
  },
};

export function EventCountdown({
  locale,
  initialNow,
}: {
  locale: "id" | "en";
  initialNow: number;
}) {
  const [clock, setClock] = useState({
    now: initialNow,
    live: false,
    offline: false,
  });
  useEffect(() => {
    let epoch = initialNow;
    let anchor = performance.now();
    let stopped = false;
    let pending: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const start = Date.parse(event.startsAt);
    const end = Date.parse(event.endsAt);
    const current = () => epoch + (performance.now() - anchor);

    function tick() {
      clearTimeout(timer);
      const now = current();
      setClock((old) => ({ ...old, now }));
      if (document.hidden || now >= end || !(end > start)) return;
      const boundary = now < start ? start : end;
      timer = setTimeout(
        () => {
          tick();
          if (boundary === start && current() >= start) void sync();
        },
        Math.min(now < start ? 1000 : 60000, boundary - now),
      );
    }

    let lastSync = -Infinity;
    let trailing: ReturnType<typeof setTimeout>;
    async function sync() {
      if (document.hidden || pending) return;
      const sent = performance.now();
      lastSync = sent;
      pending = new AbortController();
      const timeout = setTimeout(() => pending?.abort(), 8000);
      try {
        const response = await fetch("/api/event-time", {
          cache: "no-store",
          signal: pending.signal,
        });
        if (!response.ok) throw new Error("Clock unavailable");
        const sample = await response.json();
        if (!Number.isSafeInteger(sample.now) || sample.now <= 0)
          throw new Error("Invalid clock");
        if (stopped) return;
        epoch = sample.now;
        anchor = (sent + performance.now()) / 2;
        setClock({
          now: current(),
          live: sample.live === true && navigator.onLine,
          offline: !navigator.onLine,
        });
      } catch {
        if (!stopped) offline();
      } finally {
        clearTimeout(timeout);
        pending = undefined;
        if (!stopped) tick();
      }
    }
    function offline() {
      setClock((old) => ({ ...old, live: false, offline: true }));
    }
    function resume(e: Event) {
      tick();
      clearTimeout(trailing);
      const delay = 1000 - (performance.now() - lastSync);
      if (e.type === "focus" && delay > 0) {
        trailing = setTimeout(sync, delay);
      } else void sync();
    }
    tick();
    void sync();
    const refresh = setInterval(() => {
      if (current() < end) void sync();
    }, 60000);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    window.addEventListener("offline", offline);
    return () => {
      stopped = true;
      pending?.abort();
      clearTimeout(timer);
      clearTimeout(trailing);
      clearInterval(refresh);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
      window.removeEventListener("offline", offline);
    };
  }, [initialNow]);

  const t = copy[locale];
  const { phase, values } = countdown(clock.now);
  const status =
    phase === "live"
      ? clock.live
        ? t.live
        : t.scheduled
      : phase === "ended"
        ? t.ended
        : phase === "invalid"
          ? t.invalid
          : "";
  return (
    <span className="event-countdown" role="group" aria-label={t.label}>
      {phase === "upcoming" && (
        <span className="countdown-units">
          {values.map((value, i) => (
            <span key={t.units[i]}>
              <b>{String(value).padStart(2, "0")}</b> {t.units[i]}
            </span>
          ))}
        </span>
      )}
      <span role="status">{status}</span>
      {clock.offline && <span>{t.offline}</span>}
    </span>
  );
}
