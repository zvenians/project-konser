"use client";
import { useActionState, useState, startTransition } from "react";
import { saveGiving, flagDonation } from "./actions";
import { HARD_MIN, HARD_MAX, type GivingSettings } from "@/lib/giving";

export function Controls({
  en,
  settings: s,
  donation: d,
}: {
  en: boolean;
  settings?: GivingSettings;
  donation?: { id: string; live: boolean; hidden: boolean; excluded: boolean };
}) {
  const [state, submit, busy] = useActionState(
    s ? saveGiving : flagDonation,
    "",
  );

  const [dirty, setDirty] = useState(false);
  const messages: Record<string, string> = {
    saved: en ? "Saved." : "Tersimpan.",
    invalid: en
      ? "Check the reason, amount range, duration and reminder hours."
      : "Periksa alasan, rentang nominal, durasi dan jam pengingat.",
    stale: en
      ? "Record changed. Reload this page."
      : "Data berubah. Muat ulang halaman.",
    error: en ? "Could not save. Try again." : "Gagal menyimpan. Coba lagi.",
  };
  return (
    <form
      className="giving-form"
      onChange={() => setDirty(true)}
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        setDirty(false);
        startTransition(() => submit(data));
      }}
    >
      <fieldset disabled={busy}>
        {s && (
          <>
            {(
              [
                ["custom", "Persembahan Sukacita"],
                ["live", en ? "Livestream donations" : "Donasi livestream"],
                ["leaderboard", en ? "Donor leaderboard" : "Peringkat donatur"],
                [
                  "appreciation",
                  en ? "Live thank-you alerts" : "Notifikasi apresiasi live",
                ],
                [
                  "reminders",
                  en ? "Payment reminders" : "Pengingat pembayaran",
                ],
              ] as const
            ).map(([key, label]) => (
              <label key={key}>
                <input type="checkbox" name={key} defaultChecked={s[key]} />
                {label}
              </label>
            ))}
            <p>
              {en
                ? "Limits apply to new custom and livestream donations. Fixed programs keep their prices."
                : "Batas berlaku untuk Persembahan Sukacita dan donasi livestream baru. Harga program tetap tidak berubah."}
            </p>
            {(["min", "max"] as const).map((k) => (
              <label key={k}>
                {k === "min" ? "Minimum" : en ? "Maximum" : "Maksimum"} (Rp)
                <input
                  required
                  name={k}
                  type="number"
                  min={HARD_MIN}
                  max={HARD_MAX}
                  defaultValue={s[k]}
                />
              </label>
            ))}
            <label>
              {en
                ? "Alert duration (5–8 seconds)"
                : "Durasi notifikasi (5–8 detik)"}
              <input
                required
                name="seconds"
                type="number"
                min="5"
                max="8"
                defaultValue={s.seconds}
              />
            </label>
            <label>
              {en
                ? "Hours before deadline (1–23, e.g. 6, 1)"
                : "Jam sebelum tenggat (1–23, mis. 6, 1)"}
              <input
                required
                name="reminderHours"
                maxLength={100}
                defaultValue={(s.reminderHours ?? [6, 1]).join(", ")}
              />
            </label>
            <label>
              Deskripsi (ID)
              <textarea
                name="description"
                maxLength={1000}
                defaultValue={s.description}
              />
            </label>
            <label>
              Description (EN)
              <textarea
                name="descriptionEn"
                maxLength={1000}
                defaultValue={s.descriptionEn}
              />
            </label>
          </>
        )}
        {d && (
          <>
            <input type="hidden" name="id" value={d.id} />
            <label>
              {en ? "Action" : "Tindakan"}
              <select name="operation" required defaultValue="">
                <option value="" disabled>
                  {en ? "Choose" : "Pilih"}
                </option>
                {d.live &&
                  (d.hidden ? (
                    <option value="show">
                      {en
                        ? "Remove moderation (consent still required)"
                        : "Buka moderasi (tetap perlu izin)"}
                    </option>
                  ) : (
                    <option value="hide">
                      {en ? "Hide from public view" : "Sembunyikan dari publik"}
                    </option>
                  ))}
                {d.excluded ? (
                  <option value="restore">
                    {en ? "Restore to totals" : "Masukkan kembali ke total"}
                  </option>
                ) : (
                  <option value="exclude">
                    {en
                      ? "Flag as refunded or withdrawn"
                      : "Tandai dikembalikan atau ditarik"}
                  </option>
                )}
              </select>
            </label>
            <p>
              {en
                ? "Moderation only affects public visibility. A refund flag excludes the payment from totals. No money is transferred."
                : "Moderasi hanya mengubah tampilan publik. Penandaan pengembalian mengeluarkan pembayaran dari total. Tidak ada transfer dana."}
            </p>
          </>
        )}
        <label>
          {en ? "Audit reason" : "Alasan perubahan"}
          <input required name="reason" maxLength={500} pattern=".*\S.*" />
        </label>
        <button type="submit">
          {busy ? (en ? "Saving…" : "Menyimpan…") : en ? "Save" : "Simpan"}
        </button>
      </fieldset>
      <span role="status">{!dirty && messages[state]}</span>
    </form>
  );
}
