"use server";

import { revalidatePath } from "next/cache";
import { resetUatData } from "@/lib/uat-reset";
import { getLocale } from "@/lib/i18n";

export async function resetUatDataAction(_previous: { message: string; ok: boolean }, form: FormData) {
  const en = await getLocale() === "en";
  let result;
  try {
    result = await resetUatData(String(form.get("confirmation") ?? ""), String(form.get("requestId") ?? ""));
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    return { ok: false, message: code.includes("UAT_RESERVE_EMPTY")
      ? (en ? "Reset unchanged: ask the administrator to refill the UAT PDF reserve, then retry." : "Data belum direset: minta administrator mengisi cadangan PDF UAT, lalu coba lagi.")
      : (en ? "Reset could not be confirmed. Refresh stock before retrying, and check ADMIN access, preview UAT configuration and confirmation." : "Reset belum dapat dikonfirmasi. Muat ulang stok sebelum mencoba lagi, lalu periksa akses ADMIN, konfigurasi UAT preview, dan konfirmasi.") };
  }
  revalidatePath("/admin", "layout");
  return { ok: true, message: en
    ? `UAT reset: ${result.available} available tickets. Old QR codes are void. Ask the administrator to refill the reserve before the next reset.`
    : `UAT direset: ${result.available} tiket tersedia. QR lama sudah dibatalkan. Minta administrator mengisi cadangan sebelum reset berikutnya.` };
}
