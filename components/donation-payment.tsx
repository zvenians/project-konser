"use client";
import { useState, useEffect, useRef, type ReactNode } from "react";
import { givingTime } from "@/lib/giving";

export function DonationPayment({
  id,
  en,
  deadline,
  now,
  closed,
  help,
  number,
  again,
  headers,
  children,
}: {
  id: string;
  en: boolean;
  deadline: string;
  now: string;
  closed: boolean;
  help?: string;
  number?: string;
  again?: string;
  headers?: () => Record<string, string>;
  children?: ReactNode;
}) {
  const initial = Math.max(0, Date.parse(deadline) - Date.parse(now));
  const [left, set] = useState(initial);
  const [busy, pending] = useState(false),
    [error, failed] = useState(false);
  const [report, save] = useState<{ status: string; ref: string }>();
  const lock = useRef(false);
  useEffect(() => {
    if (closed) return;
    let start = performance.now(),
      base = initial,
      stopped = false;
    const tick = () => {
      if (!stopped) set(Math.max(0, base - (performance.now() - start)));
    };
    async function resume() {
      if (document.hidden) return;
      try {
        const stamp = await (
          await fetch("/api/reservation-time", {
            cache: "no-store",
            signal: AbortSignal.timeout(5000),
          })
        ).json();
        if (!Number.isFinite(stamp) || stopped) return;
        start = performance.now();
        base = Date.parse(deadline) - stamp;
        tick();
      } catch {
        tick();
      }
    }
    const timer = setInterval(tick, 1000);
    document.addEventListener("visibilitychange", resume);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [initial, deadline, closed]);
  const status = help ?? report?.status;
  if (!closed && left > 0) {
    const s = Math.ceil(left / 1000);
    const time = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]
      .map((v) => String(v).padStart(2, "0"))
      .join(":");
    return (
      <>
        <p>
          {en ? "Upload by" : "Batas unggah"}{" "}
          {givingTime(deadline, en ? "en" : "id")} ·{" "}
          <span role="timer">{time}</span>
        </p>
        {children}
      </>
    );
  }
  return (
    <section className="proof-upload-panel">
      <p>
        {id.slice(0, 8).toUpperCase()} ·{" "}
        {en
          ? "If you paid, do not pay again."
          : "Kalau sudah transfer, jangan bayar lagi."}
      </p>
      {status ? (
        <p role="status">
          {(number ?? report?.ref)?.toUpperCase()} ·{" "}
          {status === "OPEN"
            ? en
              ? "Your report is under review."
              : "Laporanmu sedang diperiksa."
            : en
              ? "Review complete. Contact the committee if needed."
              : "Pemeriksaan selesai. Hubungi panitia bila perlu."}
        </p>
      ) : (
        <>
          <details>
            <summary>
              {en ? "Already paid? Get help" : "Sudah transfer? Minta bantuan"}
            </summary>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (lock.current) return;
                const amount = new FormData(e.currentTarget).get("amount");
                lock.current = true;
                pending(true);
                failed(false);
                try {
                  const response = await fetch(
                    "/api/donations/" + id + "/help",
                    {
                      method: "POST",
                      headers: {
                        "Content-Type": "application/json",
                        ...headers?.(),
                      },
                      body: JSON.stringify({
                        amount,
                        source: headers ? "LIVE" : "PUBLIC",
                      }),
                      signal: AbortSignal.timeout(15000),
                    },
                  );
                  if (!response.ok) throw Error();
                  save(await response.json());
                } catch {
                  failed(true);
                } finally {
                  lock.current = false;
                  pending(false);
                }
              }}
            >
              <label>
                {en ? "Amount transferred (IDR)" : "Jumlah transfer (Rp)"}
                <input
                  required
                  name="amount"
                  inputMode="numeric"
                  pattern="[1-9][0-9]{0,11}"
                />
              </label>
              <button disabled={busy}>
                {busy ? "…" : en ? "Send report" : "Kirim laporan"}
              </button>
            </form>
          </details>
          {error ? (
            <p role="alert">
              {en
                ? "Reopen this donation to check your report."
                : "Buka kembali donasi ini untuk mengecek laporan."}
            </p>
          ) : (
            again && (
              <a href={again}>
                {en
                  ? "Not paid? Start a new donation"
                  : "Belum transfer? Buat donasi baru"}
              </a>
            )
          )}
        </>
      )}
      <p>
        <a href="https://wa.me/6282379219493">WhatsApp 0823-7921-9493</a>
      </p>
    </section>
  );
}
