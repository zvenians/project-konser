"use client";
import { useEffect, useRef } from "react";
import { useFormStatus } from "react-dom";
import {
  requestClaim,
  requestRecovery,
  verifyClaim,
} from "@/lib/claim-actions";

function Buttons({ en, recovery }: { en: boolean; recovery: boolean }) {
  const { pending } = useFormStatus();
  return (
    <>
      <button type="submit" disabled={pending}>
        {pending
          ? en
            ? "Please wait…"
            : "Tunggu sebentar…"
          : en
            ? "Open viewing room"
            : "Buka ruang tayang"}
      </button>
      <button
        type="submit"
        disabled={pending}
        formAction={requestClaim}
        formNoValidate
      >
        {recovery
          ? en
            ? "Email another one-time code"
            : "Kirim ulang kode sekali pakai"
          : en
            ? "Resend code to email"
            : "Kirim ulang kode ke email"}
      </button>
      {!recovery && (
        <button
          type="submit"
          disabled={pending}
          formAction={requestRecovery}
          formNoValidate
        >
          {en
            ? "Request a one-time recovery code"
            : "Minta kode pemulihan sekali pakai"}
        </button>
      )}
    </>
  );
}
export function StreamSignIn({
  en,
  recovery,
  remember,
}: {
  en: boolean;
  recovery: boolean;
  remember: boolean;
}) {
  const email = useRef<HTMLInputElement>(null);
  useEffect(() => {
    try {
      const saved = JSON.parse(
        sessionStorage.getItem("sof-recovery-email") || "null",
      );
      if (remember && saved?.until > Date.now() && email.current)
        email.current.value = saved.email;
      sessionStorage.removeItem("sof-recovery-email");
    } catch {}
  }, [remember]);
  return (
    <form
      action={verifyClaim}
      className="claim-form"
      onSubmit={(event) => {
        const input = email.current;
        if (!input?.reportValidity()) {
          event.preventDefault();
          return;
        }
        try {
          sessionStorage.setItem(
            "sof-recovery-email",
            JSON.stringify({ email: input.value, until: Date.now() + 300000 }),
          );
        } catch {}
      }}
    >
      <input type="hidden" name="channel" value="EMAIL" />
      <input type="hidden" name="scope" value="LIVESTREAM" />
      {recovery && (
        <>
          <input type="hidden" name="recovery" value="1" />
          <p>
            {en
              ? "Use the one-time code within 5 minutes. Your regular access code stays valid."
              : "Kode pemulihan hanya bisa dipakai sekali dalam 5 menit. Kode akses biasa tetap berlaku."}
          </p>
          <a href="/livestream">
            {en ? "Use regular access code" : "Pakai kode akses biasa"}
          </a>
        </>
      )}
      <label>
        {en ? "Purchase email" : "Email pembelian"}
        <input
          ref={email}
          type="email"
          name="destination"
          autoComplete="email"
          maxLength={254}
          required
        />
      </label>
      <label>
        {recovery
          ? en
            ? "One-time code"
            : "Kode pemulihan"
          : en
            ? "6-digit access code"
            : "Kode akses 6 digit"}
        <input
          name="code"
          required
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]{6}"
          maxLength={6}
        />
      </label>
      <Buttons en={en} recovery={recovery} />
    </form>
  );
}
