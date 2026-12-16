"use server";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import {
  HARD_MIN,
  HARD_MAX,
  DEFAULT_GIVING,
  type GivingSettings,
} from "@/lib/giving";

const reason = z.string().trim().min(1).max(500);
const integer = z.string().regex(/^\d+$/).transform(Number);
const money = integer.pipe(z.int().min(HARD_MIN).max(HARD_MAX));
const description = z.string().trim().max(1000);
const schema = z
  .object({
    min: money,
    max: money,
    seconds: integer.pipe(z.int().min(5).max(8)),
    description,
    descriptionEn: description,
    reminderHours: z
      .string()
      .max(100)
      .transform((s) => s.split(",").map((x) => x.trim()))
      .pipe(z.array(integer.pipe(z.int().min(1).max(23))).min(1))
      .refine((hours) => new Set(hours).size === hours.length)
      .transform((hours) => hours.sort((a, b) => b - a)),
    reason,
  })
  .refine((v) => v.max >= v.min);

export async function saveGiving(_: string, form: FormData) {
  const actor = await requireAdmin();
  const parsed = schema.safeParse(Object.fromEntries(form));
  if (!parsed.success) return "invalid";
  const { reason, ...values } = parsed.data;
  const after: GivingSettings = {
    ...values,
    custom: form.has("custom"),
    live: form.has("live"),
    leaderboard: form.has("leaderboard"),
    appreciation: form.has("appreciation"),
    reminders: form.has("reminders"),
  };
  try {
    await db().begin(async (tx) => {
      await tx`INSERT INTO site_settings(key,value) VALUES('giving',${tx.json({ ...DEFAULT_GIVING })}) ON CONFLICT(key) DO NOTHING`;
      const [previous] =
        await tx`SELECT value FROM site_settings WHERE key='giving' FOR UPDATE`;
      await tx`UPDATE site_settings SET value=${tx.json({ ...after })} WHERE key='giving'`;
      await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES(${actor.id},'UPDATE_GIVING','giving',${tx.json({ reason, before: previous.value, after: { ...after } })})`;
    });
  } catch {
    return "error";
  }
  revalidatePath("/admin/donations");
  return "saved";
}

export async function flagDonation(_: string, form: FormData) {
  const actor = await requireAdmin();
  const input = z
    .object({
      id: z.uuid(),
      operation: z.enum(["hide", "show", "exclude", "restore"]),
      reason,
    })
    .safeParse(Object.fromEntries(form));
  if (!input.success) return "invalid";
  const { id, operation, reason: note } = input.data;
  const moderation = operation === "hide" || operation === "show";
  const enabled = operation === "hide" || operation === "exclude";
  const demo = demoModeEnabled();
  try {
    const changed = await db().begin(async (tx) => {
      const rows = moderation
        ? await tx`UPDATE donations SET moderated=${enabled} WHERE id=${id} AND is_demo=${demo} AND source='LIVE' AND status='VERIFIED' AND moderated IS DISTINCT FROM ${enabled} RETURNING id`
        : await tx`UPDATE donations SET excluded_at=CASE WHEN ${enabled} THEN now() ELSE NULL END WHERE id=${id} AND is_demo=${demo} AND status='VERIFIED' AND (excluded_at IS NULL)=${enabled} RETURNING id`;
      if (!rows.length) return false;
      await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES(${actor.id},${"DONATION_" + operation.toUpperCase()},${id},${tx.json({ reason: note, before: !enabled, after: enabled })})`;
      return true;
    });
    if (!changed) return "stale";
  } catch {
    return "error";
  }
  revalidatePath("/admin/donations");
  revalidatePath("/admin/reports");
  return "saved";
}
