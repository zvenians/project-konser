"use client";

import { useRouter } from "next/navigation";
import { useEffect, useTransition } from "react";

export function ReviewRefresh({
  locale,
  manual = false,
  maxChecks = Number.POSITIVE_INFINITY,
}: {
  locale?: "id" | "en";
  manual?: boolean;
  maxChecks?: number;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  useEffect(() => {
    let checks = 0;
    const refresh = () => {
      if (document.visibilityState !== "visible" || checks >= maxChecks) return;
      checks++;
      router.refresh();
    };
    const interval = window.setInterval(refresh, 15000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [maxChecks, router]);
  if (!manual) return null;
  const en = locale === "en";
  return (
    <button
      type="button"
      className="secondary-button"
      disabled={pending}
      onClick={() => startTransition(() => router.refresh())}
    >
      {pending
        ? en
          ? "Checking status"
          : "Memeriksa status"
        : en
          ? "Refresh status"
          : "Perbarui status"}
    </button>
  );
}
