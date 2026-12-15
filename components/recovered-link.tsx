"use client";
import { useState, useTransition } from "react";
import { recoverTracking } from "@/lib/recovered-link";
export function RecoveredLink({ id, en }: { id: string; en: boolean }) {
  const [pending, start] = useTransition();
  const [link, setLink] = useState("");
  const [message, setMessage] = useState("");
  return (
    <div>
      {link ? (
        <label>
          {en
            ? "Share only with the verified buyer"
            : "Kirim hanya ke pembeli yang sudah diperiksa identitasnya"}
          <input
            readOnly
            value={link}
            onFocus={(e) => e.currentTarget.select()}
          />
        </label>
      ) : (
        <button
          disabled={pending}
          onClick={() => {
            if (
              confirm(
                en
                  ? "Have you verified the buyer’s identity?"
                  : "Sudah memastikan identitas pembeli?",
              )
            )
              start(async () => {
                try {
                  const value = await recoverTracking(id);
                  if (value) setLink(location.origin + value);
                  else
                    setMessage(
                      en
                        ? "The link is still valid or the case has changed."
                        : "Tautan masih berlaku atau kasus sudah berubah.",
                    );
                } catch {
                  setMessage(
                    en
                      ? "Check the case before retrying."
                      : "Cek kembali kasus ini sebelum mencoba lagi.",
                  );
                }
              });
          }}
        >
          {pending
            ? "…"
            : en
              ? "Replace expired link"
              : "Ganti tautan yang kedaluwarsa"}
        </button>
      )}
      <p role="status">{message}</p>
    </div>
  );
}
