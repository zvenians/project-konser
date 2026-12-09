"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";
import {
  LayoutDashboard,
  ReceiptText,
  ArrowLeftRight,
  Boxes,
  HeartHandshake,
  Send,
  Radio,
  ScanLine,
  ChartNoAxesCombined,
  Users,
  Settings,
  PanelLeftClose,
  PanelLeftOpen,
  Menu,
  X,
  LogOut,
  ExternalLink,
} from "lucide-react";
import { visibleAdminSections } from "@/lib/admin-routes";
import { LanguageSwitcher } from "@/components/public-navigation";
import { staffLogout } from "@/app/admin/login/actions";
import { OpsNotificationCenter } from "@/components/ops-notification-center";

const routeIcons: Record<string, typeof LayoutDashboard> = {
  "/admin": LayoutDashboard,
  "/admin/transactions": ReceiptText,
  "/admin/reconciliation": ArrowLeftRight,
  "/admin/inventory": Boxes,
  "/admin/donations": HeartHandshake,
  "/admin/deliveries": Send,
  "/admin/livestream": Radio,
  "/admin/check-in": ScanLine,
  "/admin/reports": ChartNoAxesCombined,
  "/admin/users": Users,
  "/admin/settings": Settings,
};

export function AdminChrome({
  locale,
  role,
  name,
  children,
  uat = false,
}: {
  uat?: boolean;
  locale: "id" | "en";
  role: string;
  name: string;
  children: ReactNode;
}) {
  const path = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const sections = [
    ...visibleAdminSections(role),
    ...(uat && role === "ADMIN"
      ? [
          {
            path: "/admin/testing",
            id: "Pusat Pengujian",
            en: "Testing Center",
          },
        ]
      : []),
  ];
  const active = sections.find(
    ({ path: route }) =>
      path === route || (route !== "/admin" && path.startsWith(route + "/")),
  );
  const en = locale === "en";
  if (path === "/admin/login")
    return <div className="ops-shell ops-auth-shell">{children}</div>;
  if (!sections.length) return children;
  return (
    <div className="ops-shell" data-collapsed={collapsed}>
      <a className="ops-skip" href="#operations-content">
        {en ? "Skip to content" : "Langsung ke konten"}
      </a>
      <aside className="ops-sidebar" data-mobile-open={mobileOpen}>
        <Link
          className="ops-brand"
          href={sections[0].path}
          aria-label="Symphony of Faith"
        >
          <span className="ops-monogram" aria-hidden="true">
            sf.
          </span>
          <span className="ops-nav-label">
            <strong>Symphony of Faith</strong>
            <small>{en ? "Operations workspace" : "Ruang operasional"}</small>
          </span>
        </Link>
        <button
          type="button"
          className="ops-mobile-close ops-icon-button"
          onClick={() => setMobileOpen(false)}
          aria-label={en ? "Close navigation" : "Tutup navigasi"}
        >
          <X size={20} />
        </button>
        <nav
          id="ops-navigation"
          aria-label={en ? "Staff navigation" : "Navigasi panitia"}
        >
          {sections.map((section) => {
            const Icon = routeIcons[section.path] ?? LayoutDashboard;
            return (
              <Link
                key={section.path}
                href={section.path}
                aria-current={
                  section.path === active?.path ? "page" : undefined
                }
                title={section[locale]}
                onClick={() => setMobileOpen(false)}
              >
                <Icon size={19} aria-hidden="true" />
                <span className="ops-nav-label">{section[locale]}</span>
                <span className="ops-collapsed-label">{section[locale]}</span>
              </Link>
            );
          })}
        </nav>
        <div className="ops-sidebar-footer">
          <Link href="/" title={en ? "Public site" : "Website publik"}>
            <ExternalLink size={18} aria-hidden="true" />
            <span className="ops-nav-label">
              {en ? "Public site" : "Website publik"}
            </span>
            <span className="ops-collapsed-label">
              {en ? "Public site" : "Website publik"}
            </span>
          </Link>
          <button
            type="button"
            className="ops-collapse"
            onClick={() => setCollapsed(!collapsed)}
            aria-expanded={!collapsed}
            aria-controls="ops-navigation"
            aria-label={
              collapsed
                ? en
                  ? "Expand sidebar"
                  : "Perluas navigasi"
                : en
                  ? "Collapse sidebar"
                  : "Ciutkan navigasi"
            }
          >
            {collapsed ? (
              <PanelLeftOpen size={19} />
            ) : (
              <PanelLeftClose size={19} />
            )}
            <span className="ops-nav-label">
              {en ? "Collapse sidebar" : "Ciutkan navigasi"}
            </span>
          </button>
        </div>
      </aside>
      <div className="ops-workspace">
        <header className="ops-header">
          <button
            type="button"
            className="ops-mobile-toggle ops-icon-button"
            aria-expanded={mobileOpen}
            aria-controls="ops-navigation"
            onClick={() => setMobileOpen(!mobileOpen)}
          >
            <Menu size={20} aria-hidden="true" />
            <span>Menu</span>
          </button>
          <nav
            aria-label={en ? "Breadcrumb" : "Lokasi halaman"}
            className="ops-crumb"
          >
            <span>{en ? "Workspace" : "Ruang kerja"}</span>
            <span aria-hidden="true">/</span>
            <strong>
              {active?.[locale] ?? (en ? "Operations" : "Operasional")}
            </strong>
          </nav>
          <div className="ops-header-actions">
            <div className="ops-notification-slot">
              <OpsNotificationCenter locale={locale} />
            </div>
            <LanguageSwitcher locale={locale} />
            <details className="ops-profile">
              <summary>
                <span className="ops-avatar" aria-hidden="true">
                  {name.trim().slice(0, 1).toUpperCase()}
                </span>
                <span className="ops-profile-name">{name}</span>
              </summary>
              <div className="ops-profile-menu">
                <strong>{name}</strong>
                <small>{({ADMIN:en?"Administrator":"Administrator",FINANCE:"Finance",CHECK_IN:en?"Check-in Operator":"Petugas Check-in",STREAM_OPERATOR:en?"Stream Operator":"Operator Siaran"} as Record<string,string>)[role] ?? role}</small>
                <form action={staffLogout}>
                  <button type="submit">
                    <LogOut size={16} aria-hidden="true" />
                    {en ? "Sign out" : "Keluar"}
                  </button>
                </form>
              </div>
            </details>
          </div>
        </header>
        <div id="operations-content" className="ops-content" tabIndex={-1}>
          {children}
        </div>
      </div>
    </div>
  );
}
