"use server";

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { db } from "@/lib/db";
import { assertUatDatabase, requireUatAdmin } from "@/lib/uat-refill";
import { reservePdfPool } from "@/lib/shared-inventory";

export async function simulateUatAllocation(
  form: FormData,
): Promise<{ ok: boolean; code: string; available: number }> {
  const actor = await requireUatAdmin();
  const input = z
    .object({
      sourcePackageId: z.uuid(),
      pdfClassId: z.uuid(),
      quantity: z.coerce.number().int().min(1).max(10),
    })
    .parse(Object.fromEntries(form));
  return db().begin(async (tx) => {
    await assertUatDatabase(tx, actor.id);
    const [source] =
      await tx`SELECT mode,event_id FROM ticket_classes WHERE id=${input.sourcePackageId} FOR SHARE`;
    const [pool] =
      await tx`SELECT id,event_id FROM ticket_classes WHERE id=${input.pdfClassId} AND mode='VENUE' FOR SHARE`;
    if (
      source?.mode !== "LIVESTREAM" ||
      !pool ||
      source.event_id !== pool.event_id
    )
      throw new Error("INVALID_MAPPING_TEST");
    let code = "FAIL";
    try {
      await tx.savepoint(async (sp) => {
        const ids = await reservePdfPool(
          sp,
          {
            pdf_class_id: pool.id,
            pdf_units_per_unit: 1,
            venue_admission: false,
          },
          input.quantity,
        );
        const [observed] =
          await sp`SELECT count(*)::int AS total FROM ticket_inventory WHERE id IN ${sp(ids)} AND status='RESERVED'`;
        if (
          observed.total !== input.quantity ||
          new Set(ids).size !== input.quantity
        )
          throw new Error("ALLOCATION_FAILED");
        throw new Error("VERIFIED_AND_RELEASE");
      });
    } catch (error) {
      code =
        error instanceof Error && error.message === "VERIFIED_AND_RELEASE"
          ? "PASS"
          : "FAIL";
    }
    const [stock] =
      await tx`SELECT count(*)::int AS available FROM ticket_inventory WHERE class_id=${pool.id} AND status='AVAILABLE' AND NOT is_demo`;
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${actor.id},${code === "PASS" ? "UAT_TEST_PASS" : "UAT_TEST_FAIL"},${randomUUID()},${tx.json({ result: code, test: "shared-pdf-allocation", sourcePackageId: input.sourcePackageId, pdfClassId: input.pdfClassId, quantity: input.quantity, released: true, officialMapping: false })})`;
    return { ok: code === "PASS", code, available: stock.available };
  });
}
