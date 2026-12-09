"use client";

import { useActionState } from "react";
import { saveCheckinWindow } from "./actions";
import type { CheckinWindowResult } from "@/lib/checkin-window";

const notices = {
  saved: ["Jadwal check-in disimpan.", "Check-in window saved."],
  forbidden: ["Hanya admin yang dapat mengubah jadwal check-in.", "Only admins can change the check-in window."],
  invalidDate: ["Isi tanggal dan waktu buka/tutup yang valid dalam WIB.", "Enter valid opening and closing dates and times in WIB."],
  invalidOrder: ["Waktu tutup check-in harus setelah waktu buka.", "Check-in closing time must be after opening time."],
  missing: ["Acara tidak ditemukan. Muat ulang halaman.", "Event not found. Reload this page."],
  unexpected: ["Jadwal check-in gagal disimpan. Coba lagi.", "Could not save the check-in window. Try again."],
};

export function CheckinWindowForm({ eventId, opensAt, closesAt, locale }: {
  eventId: string; opensAt: string; closesAt: string; locale: "id" | "en";
}) {
  const en = locale === "en";
  const [state, action, pending] = useActionState<CheckinWindowResult, FormData>(saveCheckinWindow, {});
  return <form action={action} className="admin-form">
    <input type="hidden" name="eventId" value={eventId} />
    <label>{en ? "Check-in opens (WIB, UTC+7)" : "Check-in dibuka (WIB, UTC+7)"}
      <input type="datetime-local" name="opensAt" required step="1" defaultValue={opensAt} />
    </label>
    <label>{en ? "Check-in closes (WIB, UTC+7)" : "Check-in ditutup (WIB, UTC+7)"}
      <input type="datetime-local" name="closesAt" required step="1" defaultValue={closesAt} />
    </label>
    <button type="submit" disabled={pending}>{pending ? (en ? "Saving…" : "Menyimpan…") : (en ? "Save check-in window" : "Simpan jadwal check-in")}</button>
    {state.code && <p role={state.code === "saved" ? "status" : "alert"}>{notices[state.code][en ? 1 : 0]}</p>}
  </form>;
}
