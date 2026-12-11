"use client";
import { useActionState, useEffect } from "react";
import { toast } from "sonner";
import { configureLivestreamPackage } from "@/lib/livestream-package-actions";
import { readinessLabel } from "@/lib/readiness-labels";
import type { Locale } from "@/lib/i18n";
export function LivestreamPackageForm({
  row,
  pools,
  locale,
}: {
  row: {
    id: string;
    name: string;
    pdf_class_id: string | null;
    pdf_units_per_unit: number | null;
    venue_admission: boolean | null;
    purchase_limit: number | null;
    sale_enabled: boolean;
    email_only?: boolean;
  };
  pools: { id: string; name: string }[];
  locale: Locale;
}) {
  const [state, action, pending] = useActionState(
    configureLivestreamPackage,
    {},
  );
  const en = locale === "en";
  const messages: Record<string, string> = {
    SAVED: en ? "Package configuration saved." : "Konfigurasi paket disimpan.",
    INVALID: en
      ? "Check every field and confirm the organizer terms."
      : "Periksa isian dan konfirmasi ketentuan panitia.",
    POOL_INVALID: en
      ? "Select an official PDF category from the same event."
      : "Pilih kategori PDF resmi untuk acara yang sama.",
    ACTIVE_ORDERS: en
      ? "Mapping is locked because this package has active or confirmed orders. Close sales and resolve the orders first."
      : "Mapping terkunci karena paket memiliki pesanan aktif atau terkonfirmasi. Tutup penjualan dan selesaikan pesanan terlebih dahulu.",
    LIMIT_BELOW_USAGE: en
      ? "The limit cannot be lower than existing purchases and reservations."
      : "Batas tidak boleh lebih kecil dari pembelian dan reservasi yang sudah ada.",
    NOT_READY: en
      ? "Sales remain closed. Complete the checks below."
      : "Penjualan belum dibuka. Lengkapi pemeriksaan di bawah.",
    FORBIDDEN: en
      ? "Administrator access required."
      : "Memerlukan akses Administrator.",
    FAILED: en
      ? "Save was not confirmed. Refresh before retrying."
      : "Penyimpanan belum dikonfirmasi. Muat ulang sebelum mencoba lagi.",
  };
  const feedback = state.code ? (messages[state.code] ?? messages.FAILED) : "";
  useEffect(() => {
    if (state.code === "SAVED")
      toast.success(feedback, { id: "package-" + row.id });
    else if (state.code) toast.error(feedback, { id: "package-" + row.id });
  }, [state.code, row.id, feedback]);
  return (
    <details className="panel" data-package-config={row.name}>
      <summary>
        {row.name} · {en ? "Configure package" : "Atur paket"}
      </summary>
      <form action={action} className="admin-form">
        <input type="hidden" name="classId" value={row.id} />
        {row.email_only && (
          <p>
            {en
              ? "New purchases use email and a 6-digit livestream code, without PDFs or venue entry. Previously issued tickets retain their rights."
              : "Pembelian baru memakai email dan kode livestream 6 digit, tanpa PDF atau akses venue. Hak tiket yang sudah terbit tetap berlaku."}
          </p>
        )}
        {!row.email_only && (
          <>
            <label>
              {en ? "PDF category" : "Kategori PDF"}
              <select name="pdfClassId" defaultValue={row.pdf_class_id ?? ""}>
                <option value="">
                  {en ? "Not confirmed" : "Belum dikonfirmasi"}
                </option>
                {pools.map((pool) => (
                  <option key={pool.id} value={pool.id}>
                    {pool.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {en ? "PDFs per purchase" : "PDF per pembelian"}
              <input
                name="pdfUnits"
                type="number"
                min="1"
                max="100"
                defaultValue={row.pdf_units_per_unit ?? ""}
              />
            </label>
            <label>
              {en ? "Venue entry" : "Hak masuk venue"}
              <select
                name="venueAdmission"
                defaultValue={
                  row.venue_admission === null
                    ? ""
                    : String(row.venue_admission)
                }
              >
                <option value="">
                  {en ? "Not confirmed" : "Belum dikonfirmasi"}
                </option>
                <option value="true">{en ? "Included" : "Termasuk"}</option>
                <option value="false">
                  {en ? "Not included" : "Tidak termasuk"}
                </option>
              </select>
            </label>
          </>
        )}
        <label>
          {en
            ? "Package sales limit (blank: no package limit)"
            : "Batas penjualan paket (kosong: tanpa batas paket)"}
          <input
            name="purchaseLimit"
            type="number"
            min="1"
            max="1000000"
            defaultValue={row.purchase_limit ?? ""}
          />
        </label>
        <label className="check">
          <input
            name="enabled"
            type="checkbox"
            defaultChecked={row.sale_enabled}
          />
          {en
            ? "Open package sales when server checks pass"
            : "Buka penjualan paket jika pemeriksaan server lulus"}
        </label>
        <label>
          {en
            ? "Organizer decision reference (no secrets)"
            : "Referensi keputusan panitia (tanpa secret)"}
          <textarea name="evidence" required minLength={20} maxLength={1000} />
        </label>
        <label className="check">
          <input name="confirmed" type="checkbox" required />
          {en
            ? "The package settings match the approved organizer terms."
            : "Pengaturan paket sesuai ketentuan yang disetujui panitia."}
        </label>
        {state.code && (
          <p role="status">{messages[state.code] ?? messages.FAILED}</p>
        )}
        {state.missing && (
          <ul>
            {state.missing.map((key) => (
              <li key={key}>{readinessLabel(key, locale)}</li>
            ))}
          </ul>
        )}
        <button disabled={pending} type="submit">
          {pending
            ? en
              ? "Saving…"
              : "Menyimpan…"
            : en
              ? "Save package"
              : "Simpan paket"}
        </button>
      </form>
    </details>
  );
}
