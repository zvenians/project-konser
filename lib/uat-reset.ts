import "server-only";
import { db } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { isUatMode } from "@/lib/uat-policy";

export const UAT_RESET_CONFIRMATION = "RESET PREVIEW UAT";

export type UatResetResult = {
  available: number;
  voided: number;
  cancelledOrders: number;
  reserveRemaining: number;
};

export async function resetUatData(confirmation: string, requestId: string): Promise<UatResetResult> {
  if (!isUatMode() || process.env.DEMO_MODE === "true") throw new Error("UAT_TARGET_REFUSED");
  if (confirmation !== UAT_RESET_CONFIRMATION || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
    throw new Error("UAT_CONFIRMATION_REQUIRED");
  }
  const admin = await requireAdmin();
  if (admin.role !== "ADMIN") throw new Error("UAT_ADMIN_REQUIRED");
  return db().begin(async (tx) => {
    await tx`SET LOCAL lock_timeout='3s'`;
    await tx`SET LOCAL statement_timeout='15s'`;
    const [row] = await tx`SELECT reset_uat_stock(${admin.id}::uuid,${requestId}::uuid) AS result`;
    return row.result as UatResetResult;
  });
}
