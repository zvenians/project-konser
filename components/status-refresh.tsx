"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useTransition } from "react";

// Key by record/status/settled so approval starts a fresh fulfillment budget.
export function StatusRefresh({ settled = false }: { settled?: boolean }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const checks = useRef(0);
  const lastCheck = useRef(0);
  const edited = useRef(new WeakSet<HTMLFormElement>());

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
      const forms = Array.from(document.forms);
      const protectedForm = forms.some(
        (form) =>
          edited.current.has(form) ||
          form.contains(document.activeElement) ||
          Array.from(
            form.querySelectorAll<HTMLInputElement>('input[type="file"]'),
          ).some((input) => input.files && input.files.length > 0),
      );
      if (
        document.visibilityState === "visible" &&
        navigator.onLine &&
        !protectedForm &&
        Date.now() - lastCheck.current >= delay
      ) {
        checks.current++;
        lastCheck.current = Date.now();
        startTransition(() => router.refresh());
      }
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
  }, [pending, router, settled]);

  return null;
}
