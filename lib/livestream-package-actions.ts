"use server";
import { venueClasses, livestreamPackages } from "@/lib/event";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth";
import { db } from "@/lib/db";
import { productionReadiness } from "@/lib/production-readiness";
import { ticketAvailability } from "@/lib/ticket-availability";

export type PackageConfigurationState = { code?: string; missing?: string[] };
const input = z.object({
  classId: z.uuid(),
  pdfClassId: z.uuid().nullable(),
  pdfUnits: z.number().int().min(1).max(100).nullable(),
  venueAdmission: z.boolean().nullable(),
  purchaseLimit: z.number().int().min(1).max(1000000).nullable(),
  enabled: z.boolean(),
  evidence: z.string().trim().min(20).max(1000),
  confirmed: z.literal(true),
});
export async function configureLivestreamPackage(
  _previous: PackageConfigurationState,
  form: FormData,
): Promise<PackageConfigurationState> {
  try {
    const actor = await requireAdmin();
    if (actor.is_demo) return { code: "FORBIDDEN" };
    if (
      !["", "true", "false"].includes(String(form.get("venueAdmission") ?? ""))
    )
      return { code: "INVALID" };
    const parsed = input.safeParse({
      classId: form.get("classId"),
      pdfClassId: form.get("pdfClassId") || null,
      pdfUnits: form.get("pdfUnits") ? Number(form.get("pdfUnits")) : null,
      venueAdmission:
        form.get("venueAdmission") === "true"
          ? true
          : form.get("venueAdmission") === "false"
            ? false
            : null,
      purchaseLimit: form.get("purchaseLimit")
        ? Number(form.get("purchaseLimit"))
        : null,
      enabled: form.get("enabled") === "on",
      evidence: form.get("evidence"),
      confirmed: form.get("confirmed") === "on",
    });
    if (!parsed.success) return { code: "INVALID" };
    const value = parsed.data;
    const result = await db().begin(async (tx) => {
      const [staff] =
        await tx`SELECT id FROM users WHERE id=${actor.id} AND role='ADMIN' AND is_demo=${actor.is_demo} FOR SHARE`;
      if (!staff) return { code: "FORBIDDEN" };
      // Match checkout's class-lock order, including the target PDF pool.
      await tx`SELECT id FROM ticket_classes WHERE id IN ${tx([value.classId, ...(value.pdfClassId ? [value.pdfClassId] : [])])} ORDER BY id FOR UPDATE`;
      const [before] =
        await tx`SELECT * FROM ticket_classes WHERE id=${value.classId} AND mode='LIVESTREAM' FOR UPDATE`;
      if (
        !before ||
        !livestreamPackages.some(
          (pack) =>
            pack.name === before.name && pack.price === Number(before.price),
        )
      )
        return { code: "INVALID" };
      if (before.email_only) {
        value.pdfClassId = before.pdf_class_id;
        value.pdfUnits = before.pdf_units_per_unit;
        value.venueAdmission = before.venue_admission;
      }
      if (value.pdfClassId) {
        const [pool] =
          await tx`SELECT id,name,price,capacity FROM ticket_classes WHERE id=${value.pdfClassId} AND event_id=${before.event_id} AND mode='VENUE'`;
        if (
          !pool ||
          !venueClasses.some(
            (tier) =>
              tier.name === pool.name &&
              tier.price === Number(pool.price) &&
              tier.capacity === pool.capacity,
          )
        )
          return { code: "POOL_INVALID" };
      }
      const mappingChanged =
        before.pdf_class_id !== value.pdfClassId ||
        before.pdf_units_per_unit !== value.pdfUnits ||
        before.venue_admission !== value.venueAdmission;
      const [usage] =
        await tx`SELECT coalesce(sum(i.quantity),0)::int AS total FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.class_id=${value.classId} AND NOT o.is_demo AND o.status IN ('PENDING','PAYMENT_REVIEW','PAYMENT_REJECTED','CONFIRMED')`;
      if (mappingChanged && usage.total > 0) return { code: "ACTIVE_ORDERS" };
      if (value.purchaseLimit !== null && value.purchaseLimit < usage.total)
        return { code: "LIMIT_BELOW_USAGE" };
      if (value.enabled) {
        const ready = actor.is_demo
          ? { ready: true, missing: [] }
          : await productionReadiness("LIVESTREAM", "sales", tx);
        if (!ready.ready) return { code: "NOT_READY", missing: ready.missing };
        const [stock] =
          await tx`SELECT count(*)::int AS total FROM ticket_inventory WHERE class_id=${value.pdfClassId} AND status='AVAILABLE' AND is_demo=${actor.is_demo}`;
        const availability = ticketAvailability(
          {
            mode: "LIVESTREAM",
            email_only: before.email_only === true,
            sale_enabled: true,
            pdf_class_id: value.pdfClassId,
            pdf_units_per_unit: value.pdfUnits,
            venue_admission: value.venueAdmission,
            purchase_limit: value.purchaseLimit,
            inventory_available: stock.total,
            stream_reserved: usage.total,
          },
          true,
        );
        if (!availability.active)
          return { code: "NOT_READY", missing: availability.blockers };
      }
      await tx`UPDATE ticket_classes SET pdf_class_id=${value.pdfClassId},pdf_units_per_unit=${value.pdfUnits},venue_admission=${value.venueAdmission},purchase_limit=${value.purchaseLimit},sale_enabled=${value.enabled} WHERE id=${value.classId}`;
      await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${actor.id},'CONFIGURE_LIVESTREAM_PACKAGE',${value.classId},${tx.json({ before: { pdfClassId: before.pdf_class_id, pdfUnits: before.pdf_units_per_unit, venueAdmission: before.venue_admission, purchaseLimit: before.purchase_limit, enabled: before.sale_enabled }, after: value })})`;
      return { code: "SAVED" };
    });
    if (result.code === "SAVED") {
      revalidatePath("/");
      revalidatePath("/checkout");
      revalidatePath("/admin/inventory");
      revalidatePath("/admin/livestream");
    }
    return result;
  } catch {
    return { code: "FAILED" };
  }
}
