"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { visibleAdminSections } from "@/lib/admin-routes";
import { LanguageSwitcher } from "@/components/public-navigation";
import { staffLogout } from "@/app/admin/login/actions";

export function AdminChrome({ locale, role, name, children }: { locale: "id" | "en"; role: string; name: string; children: ReactNode }) {
  const path = usePathname();
  const sections = visibleAdminSections(role);
  const active = sections.find(({ path: route }) => path === route || (route !== "/admin" && path.startsWith(route + "/")));
  if (!sections.length || path === "/admin/login") return children;
  const en = locale === "en";
  return (
    <div className="ops-shell">
      <a className="ops-skip" href="#operations-content">{en ? "Skip to content" : "Langsung ke konten"}</a>
      <aside className="ops-sidebar">
        <div className="ops-brand"><span>SYMPHONY OF FAITH</span><strong>{en ? "Event operations" : "Operasional konser"}</strong></div>
        <nav aria-label={en ? "Staff navigation" : "Navigasi panitia"}>
          {sections.map((section) => <Link key={section.path} href={section.path} aria-current={section.path === active?.path ? "page" : undefined}>{section[locale]}</Link>)}
        </nav>
        <div className="ops-user">
          <strong>{name}</strong>
          <LanguageSwitcher locale={locale} />
          <Link href="/">{en ? "Public site" : "Website publik"}</Link>
          <form action={staffLogout}><button type="submit" className="secondary-button">{en ? "Sign out" : "Keluar"}</button></form>
        </div>
      </aside>
      <div id="operations-content" className="ops-content" tabIndex={-1}>
        <nav aria-label={en ? "Breadcrumb" : "Lokasi halaman"} className="ops-crumb">
          {en ? "Operations" : "Operasional"}{active && <> / {active[locale]}</>}
        </nav>
        {children}
      </div>
    </div>
  );
}
