import type { ReactNode } from "react";
import { currentUser } from "@/lib/auth";
import { getLocale } from "@/lib/i18n";
import { AdminChrome } from "@/components/admin-chrome";
import "./operations.css";

export const metadata = { robots: { index: false, follow: false } };

export default async function AdminLayout({ children }: { children: ReactNode }) {
  const [user, locale] = await Promise.all([currentUser(), getLocale()]);
  return <AdminChrome role={user?.role ?? ""} name={user?.name ?? ""} locale={locale}>{children}</AdminChrome>;
}
