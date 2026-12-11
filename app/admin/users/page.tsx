import Link from "next/link";
import { staffPage } from "@/lib/admin-access";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { getLocale } from "@/lib/i18n";
import { accountRoles, accountSearch, type AccountRole } from "./account-input";
import { CreateStaffForm, StaffControls } from "./account-forms";
import { getRoleName } from "./messages";

const pageSize = 20;

type StaffRow = {
  id: string;
  name: string;
  email: string;
  username: string | null;
  role: AccountRole;
};
type AuditRow = {
  id: string;
  actor: string | null;
  target: string;
  action: string;
  created_at: Date;
};

export default async function UsersPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; role?: string; page?: string }>;
}) {
  const admin = await staffPage("users");
  const demo = demoModeEnabled();
  const locale = await getLocale();
  const en = locale === "en";
  const { q, pattern, role, page } = accountSearch(await searchParams);

  const [staff, history] = await Promise.all([
    db()<StaffRow[]>`
      SELECT id,name,email,username,role FROM users
      WHERE is_demo=${demo} AND role<>'CUSTOMER' AND (${role}='' OR role=${role})
        AND (${q}='' OR name ILIKE ${pattern} OR email ILIKE ${pattern} OR username ILIKE ${pattern})
      ORDER BY created_at DESC,id
      LIMIT ${pageSize + 1} OFFSET ${(page - 1) * pageSize}`,
    db()<AuditRow[]>`
      SELECT a.id,actor.name AS actor,target.name AS target,a.action,a.created_at
      FROM audit_logs a
      JOIN users target ON target.id::text=a.resource_id AND target.is_demo=${demo}
      LEFT JOIN users actor ON actor.id=a.actor_id AND actor.is_demo=${demo}
      WHERE a.action IN ('CREATE_STAFF_ACCOUNT','SET_USER_ROLE','RESET_STAFF_PASSWORD')
      ORDER BY a.created_at DESC,a.id DESC LIMIT 15`,
  ]);

  function href(next: number) {
    const params = new URLSearchParams({ page: String(next) });
    if (q) params.set("q", q);
    if (role) params.set("role", role);
    return "/admin/users?" + params.toString();
  }

  const time = new Intl.DateTimeFormat(en ? "en-GB" : "id-ID", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Jakarta",
  });
  const labels: Record<string, string> = {
    CREATE_STAFF_ACCOUNT: en ? "Account created" : "Akun dibuat",
    SET_USER_ROLE: en ? "Role changed" : "Peran diubah",
    RESET_STAFF_PASSWORD: en ? "Password reset" : "Kata sandi diganti",
  };

  return (
    <main className="dashboard wrap section admin-dashboard">
      <header className="dashboard-head">
        <h1>{en ? "Staff accounts" : "Akun panitia"}</h1>
      </header>
      <CreateStaffForm locale={locale} />
      <section
        className="dashboard-section"
        aria-labelledby="staff-directory-title"
      >
        <h2 id="staff-directory-title">
          {en ? "Staff directory" : "Daftar panitia"}
        </h2>
        <form action="/admin/users" method="get" className="order-filter">
          <label>
            {en ? "Name, username or email" : "Nama, username, atau email"}
            <input name="q" defaultValue={q} maxLength={100} />
          </label>
          <label>
            {en ? "Role" : "Peran"}
            <select name="role" defaultValue={role}>
              <option value="">{en ? "All roles" : "Semua peran"}</option>
              {accountRoles.map((value) => (
                <option key={value} value={value}>
                  {getRoleName(value, locale)}
                </option>
              ))}
            </select>
          </label>
          <button>{en ? "Search" : "Cari"}</button>
          {(q || role) && (
            <Link href="/admin/users">
              {en ? "Clear filters" : "Hapus filter"}
            </Link>
          )}
        </form>
        {!staff.length ? (
          <p className="empty">
            {en
              ? "No matching staff accounts."
              : "Tidak ada akun panitia yang cocok."}
          </p>
        ) : (
          <div className="table-scroll">
            <table aria-labelledby="staff-directory-title">
              <thead>
                <tr>
                  <th scope="col">{en ? "Name" : "Nama"}</th>
                  <th scope="col">Email</th>
                  <th scope="col">{en ? "Role" : "Peran"}</th>
                  <th scope="col">{en ? "Actions" : "Tindakan"}</th>
                </tr>
              </thead>
              <tbody>
                {staff.slice(0, pageSize).map((user) => (
                  <tr key={user.id}>
                    <th scope="row">
                      {user.name}
                      {user.username && (
                        <div>
                          <small>{user.username}</small>
                        </div>
                      )}
                    </th>
                    <td>{user.email}</td>
                    <td>{getRoleName(user.role, locale)}</td>
                    <td>
                      <StaffControls
                        id={user.id}
                        role={user.role}
                        ownAccount={user.id === admin.id}
                        locale={locale}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {(page > 1 || staff.length > pageSize) && (
          <nav
            className="pagination"
            aria-label={en ? "Staff pages" : "Halaman akun panitia"}
          >
            {page > 1 && (
              <Link href={href(page - 1)}>
                {en ? "Previous" : "Sebelumnya"}
              </Link>
            )}
            <span>
              {en ? "Page" : "Halaman"} {page}
            </span>
            {page < 10_000 && staff.length > pageSize && (
              <Link href={href(page + 1)}>{en ? "Next" : "Berikutnya"}</Link>
            )}
          </nav>
        )}
      </section>
      <section
        className="dashboard-section"
        aria-labelledby="staff-audit-title"
      >
        <h2 id="staff-audit-title">
          {en ? "Account change history" : "Riwayat perubahan akun"}
        </h2>
        {!history.length ? (
          <p className="empty">
            {en ? "No account changes recorded." : "Belum ada perubahan akun."}
          </p>
        ) : (
          <div className="table-scroll">
            <table aria-labelledby="staff-audit-title">
              <thead>
                <tr>
                  <th scope="col">{en ? "Time (WIB)" : "Waktu (WIB)"}</th>
                  <th scope="col">Admin</th>
                  <th scope="col">{en ? "Action" : "Tindakan"}</th>
                  <th scope="col">{en ? "Account" : "Akun"}</th>
                </tr>
              </thead>
              <tbody>
                {history.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <time dateTime={new Date(row.created_at).toISOString()}>
                        {time.format(new Date(row.created_at))}
                      </time>
                    </td>
                    <td>{row.actor ?? "—"}</td>
                    <td>{labels[row.action]}</td>
                    <td>{row.target}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}
