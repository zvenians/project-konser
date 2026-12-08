"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

function remaining(expiresAt: string) {
  return Math.max(0, new Date(expiresAt).getTime() - Date.now());
}

export function ReservationCountdown({
  expiresAt,
  locale,
}: {
  expiresAt: string;
  locale: "id" | "en";
}) {
  const [milliseconds, setMilliseconds] = useState(() => remaining(expiresAt));
  const router = useRouter();

  useEffect(() => {
    let active = remaining(expiresAt) > 0;
    const update = () => {
      const next = remaining(expiresAt);
      setMilliseconds(next);
      if (next === 0) {
        if (active) router.refresh();
        active = false;
        window.clearInterval(timer);
      }
    };
    const timer = window.setInterval(update, 1000);
    update();
    return () => window.clearInterval(timer);
  }, [expiresAt, router]);

  const totalSeconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const value = [hours, minutes, seconds]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");

  return (
    <p className="reservation-countdown" role="timer" aria-live="off">
      {milliseconds > 0
        ? `${locale === "id" ? "Sisa waktu reservasi" : "Reservation time left"}: ${value}`
        : locale === "id"
          ? "Reservasi kedaluwarsa. Muat ulang untuk memulihkan stok."
          : "Reservation expired. Refresh to restore stock."}
    </p>
  );
}
