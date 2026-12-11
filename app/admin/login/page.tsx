import Link from "next/link";
import { redirect } from "next/navigation";
import { currentUser } from "@/lib/auth";
import { getLocale } from "@/lib/i18n";
import { staffHome } from "@/lib/admin-routes";
import { demoModeEnabled } from "@/lib/demo-config";
import { demoLogin } from "@/app/actions";
import { staffLogin } from "./actions";

export default async function StaffLoginPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>;
}) {
  const [user, locale, params] = await Promise.all([
    currentUser(),
    getLocale(),
    searchParams,
  ]);
  const home = user && staffHome(user.role);
  if (home) redirect(home);
  const en = locale === "en";
  const demo = demoModeEnabled();
  return (
    <main className="ops-login">
      <Link href="/" className="back-link">
        {en ? "Back to website" : "Kembali ke website"}
      </Link>
      <p className="eyebrow">SYMPHONY OF FAITH</p>
      <h1>{en ? "Staff sign-in" : "Masuk panitia"}</h1>
      {params.status === "invalid" && (
        <p role="alert">
          {en
            ? "Sign-in failed. Check your credentials or try again in 15 minutes."
            : "Gagal masuk. Periksa username/email dan kata sandi atau coba lagi dalam 15 menit."}
        </p>
      )}
      {!demo && (
        <form action={staffLogin} className="panel admin-form">
          <label>
            {en ? "Username or email" : "Username atau email"}
            <input
              name="email"
              type="text"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              required
              maxLength={254}
            />
          </label>
          <label>
            {en ? "Password" : "Kata sandi"}
            <input
              name="password"
              type="password"
              autoComplete="current-password"
              required
              maxLength={72}
            />
          </label>
          <button type="submit">{en ? "Sign in" : "Masuk"}</button>
        </form>
      )}
      {demo && (
        <form action={demoLogin} className="panel admin-form">
          <label>
            {en ? "Demo role" : "Peran demo"}
            <select name="role">
              <option value="admin">Admin</option>
              <option value="finance">Finance</option>
            </select>
          </label>
          <label>
            {en ? "Demo access code" : "Kode akses demo"}
            <input name="accessCode" type="password" required />
          </label>
          <button type="submit" className="secondary-button">
            {en ? "Open demo" : "Buka demo"}
          </button>
        </form>
      )}
    </main>
  );
}
