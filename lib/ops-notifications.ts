import "server-only";
import { currentUser } from "@/lib/auth";
import { hasCapability, type StaffCapability } from "@/lib/permissions";
import { db } from "@/lib/db";

export async function notificationAccess() {
  const user = await currentUser();
  if (!user || user.is_demo || user.role === "CUSTOMER")
    throw new Error("FORBIDDEN");
  const capabilities = (
    ["finance", "checkin", "settings", "stream"] as StaffCapability[]
  ).filter((capability) => hasCapability(user.role, capability));
  return { user, capabilities };
}

export async function notificationFeed(before?: string) {
  const { user, capabilities } = await notificationAccess();
  const sql = db();
  const [count] =
    await sql`SELECT count(*)::int AS unread FROM ops_notifications n
    WHERE n.capability IN ${sql(capabilities)} AND NOT EXISTS(
      SELECT 1 FROM ops_notification_reads r WHERE r.user_id=${user.id} AND r.notification_id=n.id)`;
  const rows =
    await sql`SELECT n.id::text,n.kind,n.state,n.source_type,n.source_id,n.created_at,
    EXISTS(SELECT 1 FROM ops_notification_reads r WHERE r.user_id=${user.id} AND r.notification_id=n.id) AS read
    FROM ops_notifications n WHERE n.capability IN ${sql(capabilities)}
      AND (${before ?? null}::bigint IS NULL OR n.id<${before ?? null}::bigint)
    ORDER BY n.id DESC LIMIT 31`;
  return {
    unread: count.unread,
    hasMore: rows.length > 30,
    rows: rows
      .slice(0, 30)
      .map((row) => ({
        ...row,
        href:
          row.source_type === "ORDER" || row.source_type === "DONATION"
            ? `/admin/transactions/${row.source_id}?type=${row.source_type}`
            : row.source_type === "DELIVERY"
              ? "/admin/deliveries"
              : row.kind === "UAT" ? "/admin/testing" : row.kind === "CHECK_IN"
                ? "/admin/check-in"
                : "/admin/settings",
      })),
  };
}
