import "server-only";
import { db } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { isUatMode } from "@/lib/uat-policy";
import {
  assertUatDatabase,
  refillUatReserveChunk,
  requireUatAdmin,
  type UatRefillProgress,
} from "@/lib/uat-refill";

export const UAT_RESET_CONFIRMATION = "RESET PREVIEW UAT";

export type UatResetResult = {
  available: number;
  voided: number;
  cancelledOrders: number;
  reserveRemaining: number;
};

function validateReset(confirmation: string, requestId: string) {
  if (!isUatMode() || process.env.DEMO_MODE === "true")
    throw new Error("UAT_TARGET_REFUSED");
  if (
    confirmation !== UAT_RESET_CONFIRMATION ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      requestId,
    )
  ) {
    throw new Error("UAT_CONFIRMATION_REQUIRED");
  }
}

export async function advanceUatReset(
  confirmation: string,
  requestId: string,
): Promise<
  | { done: true; result: UatResetResult }
  | { done: false; refill: UatRefillProgress }
> {
  validateReset(confirmation, requestId);
  const actor = await requireUatAdmin();
  const previous = await db().begin(async (tx) => {
    await assertUatDatabase(tx, actor.id);
    const [row] =
      await tx`SELECT details FROM audit_logs WHERE action='UAT_RESET' AND resource_id=${requestId}`;
    return row?.details as UatResetResult | undefined;
  });
  if (previous) return { done: true, result: previous };
  const refill = await refillUatReserveChunk();
  if (!refill.ready) return { done: false, refill };
  return { done: true, result: await resetUatData(confirmation, requestId) };
}

export async function resetUatData(
  confirmation: string,
  requestId: string,
): Promise<UatResetResult> {
  validateReset(confirmation, requestId);
  const admin = await requireAdmin();
  if (admin.role !== "ADMIN" || admin.is_demo)
    throw new Error("UAT_ADMIN_REQUIRED");
  return db().begin(async (tx) => {
    await tx`SET LOCAL lock_timeout='3s'`;
    await tx`SET LOCAL statement_timeout='15s'`;
    const [row] =
      await tx`SELECT reset_uat_stock(${admin.id}::uuid,${requestId}::uuid) AS result`;
    return row.result as UatResetResult;
  });
}
