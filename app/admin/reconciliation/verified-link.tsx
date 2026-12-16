"use client";
import { useState } from "react";
import { recoverTracking } from "@/lib/recovered-link";
export function VerifiedLink({ id, en }: { id: string; en: boolean }) {
  const [value, set] = useState("");
  if (value.startsWith("https://") || value.startsWith("http://"))
    return (
      <label>
        {en
          ? "Send privately to the verified purchase contact only"
          : "Kirim secara pribadi hanya ke kontak pembelian terverifikasi"}
        <input readOnly value={value} onFocus={(e) => e.target.select()} />
      </label>
    );
  return (
    <form
      action={async (data) => {
        const path = await recoverTracking(id, String(data.get("contact")));
        set(
          path
            ? location.origin + path
            : en
              ? "Check identity, link validity and case status."
              : "Periksa identitas, masa berlaku tautan dan status kasus.",
        );
      }}
    >
      <label>
        {en
          ? "Verified purchase email or phone"
          : "Email atau nomor pembelian terverifikasi"}
        <input name="contact" required autoComplete="off" />
      </label>
      <label>
        <input type="checkbox" required />
        {en
          ? "I verified identity through the original purchase channel."
          : "Saya memverifikasi identitas melalui kontak asli pembelian."}
      </label>
      <button>
        {en ? "Replace expired link" : "Ganti tautan kedaluwarsa"}
      </button>
      <span role="status">{value}</span>
    </form>
  );
}
