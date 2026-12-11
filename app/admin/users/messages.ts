import type { AccountRole, AccountResult } from "./account-input";

export type AccountLocale = "id" | "en";

const roleNames: Record<AccountLocale, Record<AccountRole, string>> = {
  id: {
    ADMIN: "Admin",
    FINANCE: "Keuangan",
    CHECK_IN: "Check-in",
    STREAM_OPERATOR: "Operator livestream",
  },
  en: {
    ADMIN: "Admin",
    FINANCE: "Finance",
    CHECK_IN: "Check-in",
    STREAM_OPERATOR: "Stream operator",
  },
};

export function getRoleName(role: AccountRole, locale: AccountLocale) {
  return roleNames[locale][role];
}

const notices: Record<
  AccountLocale,
  Record<NonNullable<AccountResult["code"]>, string>
> = {
  id: {
    created:
      "Akun panitia dibuat. Sampaikan kata sandi langsung melalui saluran yang aman.",
    roleSaved:
      "Peran tersimpan. Jika berubah, akun tersebut perlu masuk ulang.",
    passwordReset:
      "Kata sandi sudah diganti dan semua sesi akun ini sudah berakhir.",
    forbidden: "Tindakan ini hanya dapat dilakukan oleh admin.",
    invalid:
      "Periksa isian. Kata sandi harus sama dan minimal 12 karakter (maksimal 72 byte).",
    duplicate: "Email atau username ini sudah terdaftar.",
    missing: "Akun panitia tidak ditemukan.",
    self: "Kamu tidak dapat mengubah peran akun sendiri.",
    lastAdmin: "Admin terakhir tidak dapat diturunkan.",
    unexpected: "Perubahan tidak dapat disimpan. Coba lagi.",
  },
  en: {
    created:
      "Staff account created. Share the password directly through a secure channel.",
    roleSaved: "Role saved. If it changed, the account must sign in again.",
    passwordReset:
      "The password was changed and all sessions for this account ended.",
    forbidden: "Only administrators can perform this action.",
    invalid:
      "Check the fields. Passwords must match and be at least 12 characters (up to 72 bytes).",
    duplicate: "This email address or username is already registered.",
    missing: "Staff account not found.",
    self: "You cannot change your own role.",
    lastAdmin: "The last administrator cannot be demoted.",
    unexpected: "The change could not be saved. Try again.",
  },
};

export function accountNotice(
  code: NonNullable<AccountResult["code"]>,
  locale: AccountLocale,
) {
  return notices[locale][code];
}
