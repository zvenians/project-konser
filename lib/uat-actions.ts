"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { requireUatAdmin } from "@/lib/uat-refill";
import { advanceUatReset } from "@/lib/uat-reset";
import { getLocale } from "@/lib/i18n";
import type { UatRefillProgress } from "@/lib/uat-refill";

export type UatResetState = {
  message: string;
  ok: boolean;
  preparing?: boolean;
  refill?: UatRefillProgress;
};

export async function resetUatDataAction(
  _previous: UatResetState,
  form: FormData,
): Promise<UatResetState> {
  const en = (await getLocale()) === "en";
  let result;
  try {
    const step = await advanceUatReset(
      String(form.get("confirmation") ?? ""),
      String(form.get("requestId") ?? ""),
    );
    if (!step.done)
      return {
        ok: false,
        preparing: true,
        refill: step.refill,
        message: en
          ? `Preparing private PDFs: ${step.refill.verified}/${step.refill.total} verified. Transactions have not been reset.`
          : `Menyiapkan PDF privat: ${step.refill.verified}/${step.refill.total} terverifikasi. Transaksi belum direset.`,
      };
    result = step.result;
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    try {
      const actor = await requireUatAdmin();
      await db()`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${actor.id},'UAT_RESET_STOPPED','testing-center','{"result":"UNKNOWN","reason":"RESET_NOT_CONFIRMED"}'::jsonb)`;
    } catch {
      /* Failed authentication or unavailable database must not produce a false audit entry. */
    }
    return {
      ok: false,
      message: code.includes("UAT_RESERVE_EMPTY")
        ? en
          ? "Reserve changed during preparation. Resume with this same request to prepare missing PDFs."
          : "Cadangan berubah saat persiapan. Lanjutkan permintaan yang sama untuk menyiapkan PDF yang kurang."
        : en
          ? "Stopped. Reset is not confirmed. Refresh counts before retrying with this same request. Verified PDFs are saved; check ADMIN access, preview configuration and private storage."
          : "Dihentikan. Reset belum dikonfirmasi. Muat ulang jumlah sebelum mengulangi permintaan yang sama. PDF terverifikasi tersimpan; periksa akses ADMIN, konfigurasi preview dan penyimpanan privat.",
    };
  }
  revalidatePath("/admin", "layout");
  return {
    ok: true,
    message: en
      ? `UAT reset: ${result.available} available tickets. Old QR codes are void. Transaction history is retained. Missing reserve PDFs will be prepared before the next reset.`
      : `UAT direset: ${result.available} tiket tersedia. QR lama dibatalkan. Riwayat transaksi tersimpan. PDF cadangan yang kurang akan disiapkan sebelum reset berikutnya.`,
  };
}
