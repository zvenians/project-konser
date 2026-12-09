"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import Link from "next/link";
import { Bell, CheckCheck, RefreshCw, X } from "lucide-react";
import { Toaster, toast } from "sonner";
import type { Locale } from "@/lib/locale-format";
import "./ops-notifications.css";

type Notice = {
  id: string;
  kind: string;
  state: string;
  created_at: string;
  read: boolean;
  href: string;
};
const labels: Record<string, [string, string]> = {
  "ORDER:PENDING": ["Pesanan baru", "New order"],
  "ORDER:PAYMENT_REVIEW": [
    "Pembayaran menunggu verifikasi",
    "Payment awaiting review",
  ],
  "ORDER:PAYMENT_REJECTED": ["Pembayaran ditolak", "Payment rejected"],
  "ORDER:CONFIRMED": ["Pembayaran disetujui", "Payment approved"],
  "ORDER:EXPIRED": ["Reservasi kedaluwarsa", "Reservation expired"],
  "ORDER:CANCELLED": ["Pesanan dibatalkan", "Order cancelled"],
  "PROOF:SUBMITTED": ["Bukti pembayaran masuk", "Payment proof received"],
  "PROOF:VERIFIED": ["Bukti pembayaran diverifikasi", "Payment proof verified"],
  "PROOF:REJECTED": ["Bukti pembayaran ditolak", "Payment proof rejected"],
  "TICKET:ISSUED": ["Tiket berhasil diterbitkan", "Ticket issued"],
  "DONATION:PENDING": [
    "Donasi menunggu pembayaran",
    "Donation awaiting payment",
  ],
  "DONATION:VERIFIED": ["Donasi berhasil diverifikasi", "Donation verified"],
  "DONATION:REJECTED": ["Bukti donasi ditolak", "Donation proof rejected"],
  "DONATION:EXPIRED": [
    "Pembayaran donasi kedaluwarsa",
    "Donation payment expired",
  ],
  "CHECK_IN:CHECK_IN": ["Check-in berhasil", "Check-in successful"],
  "CHECK_IN:CHECK_IN_INVALID": ["QR tidak dikenal", "QR code not recognized"],
  "CHECK_IN:CHECK_IN_ALREADY_USED": [
    "Tiket sudah digunakan",
    "Ticket already used",
  ],
  "CHECK_IN:CHECK_IN_DENIED": [
    "Tiket tidak memiliki hak masuk",
    "Ticket has no admission access",
  ],
  "CHECK_IN:CHECK_IN_CLOSED": [
    "Check-in di luar jadwal",
    "Check-in outside opening hours",
  ],
  "SETTINGS:UPDATED": ["Pengaturan diperbarui", "Settings updated"],
  "UAT:UAT_RESET": ["Reset UAT berhasil", "UAT reset completed"],
  "UAT:UAT_RESET_STOPPED": [
    "Hasil reset UAT belum dikonfirmasi",
    "UAT reset outcome unconfirmed",
  ],
  "UAT:UAT_TEST_PASS": ["Pengujian UAT lulus", "UAT test passed"],
  "UAT:UAT_TEST_FAIL": ["Pengujian UAT gagal", "UAT test failed"],
};
const delivery: Record<string, [string, string]> = {
  PENDING: ["dalam antrean", "queued"],
  PROCESSING: ["sedang diproses", "processing"],
  SENT: ["diterima provider", "accepted by provider"],
  DELIVERED: ["terkirim ke penerima", "delivered"],
  READ: ["dibaca penerima", "read"],
  FAILED: ["gagal — perlu diperiksa", "failed — review needed"],
  UNKNOWN: [
    "status belum pasti — rekonsiliasi diperlukan",
    "status unknown — reconciliation needed",
  ],
};
export function notificationLabel(
  notice: Pick<Notice, "kind" | "state">,
  locale: Locale,
) {
  const index = locale === "en" ? 1 : 0;
  if (["WHATSAPP", "EMAIL"].includes(notice.kind))
    return `${notice.kind === "EMAIL" ? "Email" : "WhatsApp"} ${delivery[notice.state]?.[index] ?? (index ? "updated" : "diperbarui")}`;
  return (
    labels[`${notice.kind}:${notice.state}`]?.[index] ??
    (index ? "Activity updated" : "Aktivitas diperbarui")
  );
}
export function OpsNotificationCenter({ locale }: { locale: Locale }) {
  const en = locale === "en";
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Notice[]>([]);
  const [unread, setUnread] = useState(0);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const latest = useRef<bigint | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const fetching = useRef(false);
  const load = useCallback(
    async (before?: string) => {
      if (fetching.current) return;
      fetching.current = true;
      setBusy(true);
      try {
        const response = await fetch(
          `/api/admin/notifications${before ? `?before=${before}` : ""}`,
          { cache: "no-store", signal: AbortSignal.timeout(10_000) },
        );
        if (!response.ok) throw new Error();
        const data = (await response.json()) as {
          rows: Notice[];
          unread: number;
          hasMore: boolean;
        };
        if (!before) {
          if (latest.current !== null) {
            for (const notice of data.rows
              .filter((item) => BigInt(item.id) > latest.current!)
              .reverse()
              .slice(-3))
              toast(notificationLabel(notice, locale), {
                id: `ops-${notice.id}`,
                action: {
                  label: en ? "Open" : "Buka",
                  onClick: () => {
                    window.location.href = notice.href;
                  },
                },
              });
          }
          if (data.rows.length) latest.current = BigInt(data.rows[0].id);
          setRows(data.rows);
        } else
          setRows((current) => [
            ...current,
            ...data.rows.filter(
              (item) => !current.some((row) => row.id === item.id),
            ),
          ]);
        setUnread(data.unread);
        setHasMore(data.hasMore);
        setError(false);
      } catch {
        setError(true);
      } finally {
        fetching.current = false;
        setBusy(false);
      }
    },
    [locale, en],
  );
  useEffect(() => {
    const initial = setTimeout(() => void load(), 0);
    const timer = setInterval(() => {
      if (!document.hidden && navigator.onLine) void load();
    }, 30_000);
    const visibility = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      clearTimeout(initial);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [load]);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!panel.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  async function markRead(ids: string[]) {
    if (!ids.length) return;
    try {
      const response = await fetch("/api/admin/notifications", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: ids.slice(0, 30) }),
      });
      if (!response.ok) throw new Error();
      setRows((current) =>
        current.map((row) =>
          ids.includes(row.id) ? { ...row, read: true } : row,
        ),
      );
      setUnread((current) =>
        Math.max(
          0,
          current -
            rows.filter((row) => ids.includes(row.id) && !row.read).length,
        ),
      );
    } catch {
      toast.error(
        en
          ? "Could not mark as read. Try again."
          : "Belum dapat menandai sudah dibaca. Coba lagi.",
      );
    }
  }
  return (
    <div className="ops-notifications" ref={panel}>
      <Toaster position="top-right" closeButton theme="light" />
      <button
        className="ops-icon-button ops-notification-trigger"
        type="button"
        aria-label={`${en ? "Notifications" : "Notifikasi"}: ${unread}`}
        aria-expanded={open}
        aria-controls="ops-inbox"
        onClick={() => {
          setOpen(!open);
          if (!open) void load();
        }}
      >
        <Bell size={19} />
        {unread > 0 && <span>{unread > 99 ? "99+" : unread}</span>}
      </button>
      <AnimatePresence>
        {open && (
          <motion.section
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.18 }}
            className="ops-inbox"
            id="ops-inbox"
            aria-label={en ? "Notification history" : "Riwayat notifikasi"}
          >
            <header>
              <strong>{en ? "Notifications" : "Notifikasi"}</strong>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label={en ? "Close notifications" : "Tutup notifikasi"}
              >
                <X size={18} />
              </button>
            </header>
            <div className="ops-inbox-tools">
              <button type="button" onClick={() => void load()} disabled={busy}>
                <RefreshCw size={14} />
                {en ? "Refresh" : "Perbarui"}
              </button>
              <button
                type="button"
                onClick={() =>
                  void markRead(
                    rows.filter((row) => !row.read).map((row) => row.id),
                  )
                }
                disabled={!rows.some((row) => !row.read)}
              >
                <CheckCheck size={14} />
                {en ? "Mark visible as read" : "Tandai yang tampil dibaca"}
              </button>
            </div>
            {error && (
              <p role="alert">
                {en
                  ? "Updates unavailable. Refresh to try again."
                  : "Pembaruan belum tersedia. Tekan Perbarui untuk mencoba lagi."}
              </p>
            )}
            {!rows.length && (
              <p>
                {busy
                  ? en
                    ? "Loading…"
                    : "Memuat…"
                  : en
                    ? "New activity will appear here."
                    : "Aktivitas baru akan muncul di sini."}
              </p>
            )}
            <ul>
              {rows.map((notice) => (
                <li key={notice.id} data-unread={!notice.read}>
                  <Link
                    href={notice.href}
                    onClick={() => {
                      void markRead([notice.id]);
                      setOpen(false);
                    }}
                  >
                    <span>{notificationLabel(notice, locale)}</span>
                    <time dateTime={notice.created_at}>
                      {new Intl.DateTimeFormat(en ? "en-GB" : "id-ID", {
                        day: "numeric",
                        month: "short",
                        hour: "2-digit",
                        minute: "2-digit",
                        timeZone: "Asia/Jakarta",
                      }).format(new Date(notice.created_at))}{" "}
                      WIB
                    </time>
                  </Link>
                </li>
              ))}
            </ul>
            {hasMore && (
              <button
                type="button"
                className="ops-inbox-more"
                disabled={busy}
                onClick={() => void load(rows.at(-1)?.id)}
              >
                {en ? "Earlier activity" : "Aktivitas sebelumnya"}
              </button>
            )}
          </motion.section>
        )}
      </AnimatePresence>
    </div>
  );
}
