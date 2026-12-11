"use client";

import { useActionState } from "react";
import {
  changeStaffRole,
  createStaffAccount,
  resetStaffPassword,
} from "./actions";
import {
  accountRoles,
  type AccountRole,
  type AccountResult,
} from "./account-input";
import { accountNotice, getRoleName, type AccountLocale } from "./messages";

function Notice({ code, locale }: AccountResult & { locale: AccountLocale }) {
  if (!code) return null;
  const ok =
    code === "created" || code === "roleSaved" || code === "passwordReset";
  return <p role={ok ? "status" : "alert"}>{accountNotice(code, locale)}</p>;
}

function RoleControl({
  role,
  locale,
}: {
  role: AccountRole;
  locale: AccountLocale;
}) {
  return (
    <label>
      {locale === "en" ? "Role" : "Peran"}
      <select name="role" defaultValue={role} required>
        {accountRoles.map((value) => (
          <option key={value} value={value}>
            {getRoleName(value, locale)}
          </option>
        ))}
      </select>
    </label>
  );
}

function PasswordFields({ locale }: { locale: AccountLocale }) {
  const en = locale === "en";
  return (
    <>
      <label>
        {en ? "New password" : "Kata sandi baru"}
        <input
          name="password"
          type="password"
          autoComplete="new-password"
          required
          minLength={12}
          maxLength={72}
        />
      </label>
      <label>
        {en ? "Repeat password" : "Ulangi kata sandi"}
        <input
          name="confirmation"
          type="password"
          autoComplete="new-password"
          required
          minLength={12}
          maxLength={72}
        />
      </label>
    </>
  );
}

export function CreateStaffForm({ locale }: { locale: AccountLocale }) {
  const [result, action, pending] = useActionState(createStaffAccount, {});
  const en = locale === "en";
  return (
    <details className="panel">
      <summary>{en ? "Add staff account" : "Tambah akun panitia"}</summary>
      <form action={action} className="admin-form">
        <label>
          {en ? "Full name" : "Nama lengkap"}
          <input
            name="name"
            autoComplete="off"
            required
            minLength={2}
            maxLength={100}
          />
        </label>
        <label>
          Email
          <input
            name="email"
            type="email"
            autoComplete="off"
            required
            maxLength={254}
          />
        </label>
        <label>
          {en ? "Username (optional)" : "Username (opsional)"}
          <input
            name="username"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            minLength={3}
            maxLength={32}
            pattern="[a-zA-Z][a-zA-Z0-9._\-]{2,31}"
          />
          <small>
            {en
              ? "3–32 letters, numbers, dots, underscores or hyphens."
              : "3–32 huruf, angka, titik, garis bawah, atau tanda hubung."}
          </small>
        </label>
        <RoleControl role="CHECK_IN" locale={locale} />
        <PasswordFields locale={locale} />
        <button disabled={pending}>
          {pending
            ? en
              ? "Saving…"
              : "Menyimpan…"
            : en
              ? "Create account"
              : "Buat akun"}
        </button>
        <Notice code={result.code} locale={locale} />
      </form>
    </details>
  );
}

export function StaffControls({
  id,
  role,
  ownAccount,
  locale,
}: {
  id: string;
  role: AccountRole;
  ownAccount: boolean;
  locale: AccountLocale;
}) {
  const [roleResult, roleAction, rolePending] = useActionState(
    changeStaffRole,
    {},
  );
  const [passwordResult, passwordAction, passwordPending] = useActionState(
    resetStaffPassword,
    {},
  );
  const en = locale === "en";
  return (
    <details>
      <summary>{en ? "Manage" : "Kelola"}</summary>
      {!ownAccount && (
        <form action={roleAction} className="admin-form">
          <input type="hidden" name="userId" value={id} />
          <RoleControl key={role} role={role} locale={locale} />
          <button disabled={rolePending}>
            {rolePending
              ? en
                ? "Saving…"
                : "Menyimpan…"
              : en
                ? "Save role"
                : "Simpan peran"}
          </button>
          <Notice code={roleResult.code} locale={locale} />
        </form>
      )}
      <form action={passwordAction} className="admin-form">
        <input type="hidden" name="userId" value={id} />
        <p className="hint">
          {en
            ? "Changing the password signs this account out on all devices."
            : "Mengganti kata sandi akan mengeluarkan akun ini dari semua perangkat."}
        </p>
        <PasswordFields locale={locale} />
        <button disabled={passwordPending}>
          {passwordPending
            ? en
              ? "Saving…"
              : "Menyimpan…"
            : en
              ? "Reset password"
              : "Reset kata sandi"}
        </button>
        <Notice code={passwordResult.code} locale={locale} />
      </form>
    </details>
  );
}
