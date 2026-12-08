import { hasCapability, type StaffCapability } from "./permissions.ts";

export const adminSections: ReadonlyArray<{
  path: string;
  id: string;
  en: string;
  capability?: StaffCapability;
}> = [
  { path: "/admin", id: "Ringkasan", en: "Overview" },
  { path: "/admin/transactions", id: "Transaksi", en: "Transactions", capability: "finance" },
  { path: "/admin/reconciliation", id: "Rekonsiliasi", en: "Reconciliation", capability: "finance" },
  { path: "/admin/inventory", id: "Inventaris", en: "Inventory", capability: "inventory" },
  { path: "/admin/donations", id: "Donasi", en: "Donations", capability: "finance" },
  { path: "/admin/deliveries", id: "Pengiriman", en: "Deliveries", capability: "finance" },
  { path: "/admin/livestream", id: "Livestream", en: "Livestream", capability: "stream" },
  { path: "/admin/check-in", id: "Check-in", en: "Check-in", capability: "checkin" },
  { path: "/admin/reports", id: "Laporan", en: "Reports", capability: "finance" },
  { path: "/admin/users", id: "Akun panitia", en: "Staff accounts", capability: "users" },
  { path: "/admin/settings", id: "Pengaturan", en: "Settings", capability: "settings" },
];

export function staffHome(role: string) {
  switch (role) {
    case "ADMIN": return "/admin";
    case "FINANCE": return "/admin/transactions";
    case "CHECK_IN": return "/admin/check-in";
    case "STREAM_OPERATOR": return "/admin/livestream";
    default: return null;
  }
}

export function visibleAdminSections(role: string) {
  return staffHome(role) ? adminSections.filter(
    ({ capability, path }) => capability ? hasCapability(role, capability) : path === staffHome(role)
  ) : [];
}
