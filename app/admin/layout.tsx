import type { ReactNode } from "react";
import { currentUser } from "@/lib/auth";
import { getLocale } from "@/lib/i18n";
import { AdminChrome } from "@/components/admin-chrome";
import { ReadinessAlert } from "@/components/readiness-alert";
import { isUatMode } from "@/lib/uat-policy";
import "@fontsource-variable/geist";
import "./operations.css";

export const metadata = { robots: { index: false, follow: false } };

export default async function AdminLayout({
  children,
}: {
  children: ReactNode;
}) {
  const [user, locale] = await Promise.all([currentUser(), getLocale()]);
  return (
    <AdminChrome
      uat={isUatMode()}
      role={user?.role ?? ""}
      name={user?.name ?? ""}
      locale={locale}
    >
      {isUatMode() && (
        <aside className="readiness-alert" data-uat-preview>
          <strong>UAT · TEST ONLY</strong>
          <p>
            {locale === "id"
              ? "Data dan QR pengujian terpisah dari production. Jangan melakukan pembayaran nyata."
              : "Test data and QR codes are isolated from production. Do not make real payments."}
          </p>
        </aside>
      )}
      <ReadinessAlert locale={locale} role={user?.role ?? ""} />
      {children}
    </AdminChrome>
  );
}
