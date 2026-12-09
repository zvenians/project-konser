"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";

const messages = {
  id: {
    refresh: "Perbarui Status",
    pending: "Memperbarui status…",
    offline: "Pastikan halaman terbuka dan koneksi aktif.",
    protected: "Selesaikan atau reset formulir terlebih dahulu; draf, berkas, dan pengiriman dilindungi.",
  },
  en: {
    refresh: "Refresh status",
    pending: "Refreshing status…",
    offline: "Keep this page visible and reconnect to refresh.",
    protected: "Finish or reset the form first; drafts, files and submissions are protected.",
  },
} as const;

// Key by record/status/settled so approval starts a fresh fulfillment budget.
export function StatusRefresh({ settled = false, locale = "id" }: { settled?: boolean; locale?: "id" | "en" }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const checks = useRef(0);
  const lastCheck = useRef(0);
  const edited = useRef(new WeakSet<HTMLFormElement>());
  const refreshing = useRef(false);
  const [feedback, setFeedback] = useState<"offline" | "protected" | null>(null);
  const copy = messages[locale];

  useEffect(() => {
    if (!pending) refreshing.current = false;
  }, [pending]);

  const refreshStatus = useCallback((manual = false) => {
    if (pending || refreshing.current) return;
    if (document.visibilityState !== "visible" || !navigator.onLine) {
      if (manual) setFeedback("offline");
      return;
    }
    const protectedForm = Array.from(document.forms).some(
      (form) =>
        edited.current.has(form) ||
        form.contains(document.activeElement) ||
        Array.from(form.querySelectorAll<HTMLInputElement>('input[type="file"]'))
          .some((input) => input.files && input.files.length > 0),
    );
    if (protectedForm) {
      if (manual) setFeedback("protected");
      return;
    }
    refreshing.current = true;
    lastCheck.current = Date.now();
    if (!manual) checks.current++;
    setFeedback(null);
    startTransition(() => router.refresh());
  }, [pending, router]);

  useEffect(() => {
    const protectForm = (event: Event) => {
      const target = event.target;
      const form =
        target instanceof HTMLFormElement
          ? target
          : target instanceof Element
            ? target.closest("form")
            : null;
      if (!form) return;
      if (event.type === "reset") edited.current.delete(form);
      else edited.current.add(form);
    };
    for (const event of ["input", "change", "submit", "reset"]) {
      document.addEventListener(event, protectForm, true);
    }
    return () => {
      for (const event of ["input", "change", "submit", "reset"]) {
        document.removeEventListener(event, protectForm, true);
      }
    };
  }, []);

  useEffect(() => {
    if (pending || checks.current >= (settled ? 6 : 60)) return;
    const delay =
      settled || checks.current >= 30
        ? 300_000
        : checks.current >= 8
          ? 60_000
          : 15_000;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = () => {
      clearTimeout(timer);
      if (checks.current >= (settled ? 6 : 60)) return;
      if (Date.now() - lastCheck.current >= delay) refreshStatus();
      if (checks.current < (settled ? 6 : 60))
        timer = setTimeout(refresh, delay);
    };
    timer = setTimeout(refresh, delay);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [pending, refreshStatus, settled]);

  return <div>
    <button type="button" className="secondary-button" disabled={pending} aria-busy={pending} onClick={() => refreshStatus(true)}>
      {pending ? copy.pending : copy.refresh}
    </button>
    <p className="hint" role="status">{pending ? copy.pending : feedback ? copy[feedback] : ""}</p>
  </div>;
}
