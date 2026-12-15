"use server";

import { productionReadiness } from "@/lib/production-readiness";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireStreamOperator } from "@/lib/auth";
import { db } from "@/lib/db";
import { settingValue } from "@/lib/settings";
import { broadcastStates, parseStreamVideoSource } from "@/lib/streaming";

const settingsSchema = z.object({
  provider: z.enum(["simulation", "youtube", "cloudflare"]),
  videoSource: z.string().trim().max(500),
  state: z.enum(broadcastStates),
  scheduledStart: z.iso.datetime({ offset: true }),
  scheduledEnd: z.iso.datetime({ offset: true }),

  maintenanceMessage: z.string().trim().max(300),
});

export async function updateLivestreamOperations(form: FormData) {
  const operator = await requireStreamOperator();
  const parsed = settingsSchema.safeParse(Object.fromEntries(form));
  if (!parsed.success) redirect("/admin/livestream?error=validation");
  const { videoSource, ...fields } = parsed.data;
  const videoId = parseStreamVideoSource(fields.provider, videoSource);
  if (videoSource && fields.provider !== "simulation" && !videoId)
    redirect("/admin/livestream?error=video");
  if (Date.parse(fields.scheduledEnd) <= Date.parse(fields.scheduledStart))
    redirect("/admin/livestream?error=schedule");
  const viewerAccess = form.get("viewerAccess") === "on";
  const value = { ...fields, videoId: videoId ?? null, viewerAccess };
  const migrationSafeProviderSource =
    fields.provider === "youtube"
      ? parseStreamVideoSource(
          "youtube",
          process.env.YOUTUBE_LIVE_VIDEO_ID ||
            process.env.YOUTUBE_LIVE_URL ||
            "",
        )
      : fields.provider === "cloudflare"
        ? parseStreamVideoSource(
            "cloudflare",
            process.env.CLOUDFLARE_STREAM_VIDEO_UID || "",
          )
        : null;
  const streamingReady = Boolean(
    videoId ||
    migrationSafeProviderSource ||
    (operator.is_demo && fields.provider === "simulation"),
  );
  if (viewerAccess && !streamingReady)
    redirect("/admin/livestream?error=video");
  if (
    !operator.is_demo &&
    viewerAccess &&
    fields.state === "LIVE" &&
    !(
      await productionReadiness("LIVESTREAM", "playback", db(), {
        ready: streamingReady,
        end: fields.scheduledEnd,
      })
    ).ready
  )
    redirect("/admin/livestream?error=readiness");
  await db().begin(async (tx) => {
    const [stored] =
      await tx`SELECT value FROM site_settings WHERE key='stream' FOR UPDATE`;
    const next: Record<string, unknown> = {
      ...settingValue(stored?.value),
      ...value,
    };
    delete next.sessionLimit;
    const [event] =
      await tx`SELECT id FROM events ORDER BY starts_at,id LIMIT 1 FOR UPDATE`;
    const eventId = event?.id ?? null;
    await tx`INSERT INTO site_settings(key,value) VALUES ('stream',${tx.json(next)})
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
    await tx`UPDATE stream_access_codes SET expires_at=${new Date(fields.scheduledEnd)} WHERE order_id IN (SELECT e.order_id FROM stream_entitlements e JOIN orders o ON o.id=e.order_id WHERE e.event_id=${eventId} AND o.is_demo=${operator.is_demo}) AND expires_at IS DISTINCT FROM ${new Date(fields.scheduledEnd)}`;
    await tx`UPDATE events SET streaming_ready=${streamingReady} WHERE id=${eventId}`;
    await tx`UPDATE claim_sessions SET expires_at=least(created_at+interval '6 hours',${new Date(fields.scheduledEnd)}::timestamptz)
      WHERE stream_event=${eventId} AND stream_demo=${operator.is_demo} AND revoked_at IS NULL AND expires_at>now() AND scope='LIVESTREAM'`;
    if (!viewerAccess || ["ENDED", "NOT_STARTED"].includes(fields.state)) {
      await tx`UPDATE stream_viewer_sessions s SET active=false,ended_at=now()
        FROM stream_entitlements e, orders o WHERE s.entitlement_id=e.id AND e.order_id=o.id
          AND o.is_demo=${operator.is_demo} AND e.event_id=${eventId} AND s.active=true`;
    }
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details)
      VALUES (${operator.id},'UPDATE_LIVESTREAM_OPERATIONS','stream',
        ${tx.json({ provider: fields.provider, state: fields.state, viewerAccess, eventId })})`;
  });
  redirect("/admin/livestream?saved=settings");
}

export async function revokeStreamEntitlement(form: FormData) {
  const operator = await requireStreamOperator();
  const id = z.uuid().parse(form.get("entitlementId"));
  const changed = await db().begin(async (tx) => {
    const units = Number(form.get("units"));
    const reason = String(form.get("reason") || "").trim();
    if (reason.length < 5 || reason.length > 500) return false;
    if (
      !Number.isSafeInteger(units) ||
      units < 1 ||
      form.get("confirm") !== "on"
    )
      return false;
    await tx`SELECT pg_advisory_xact_lock(hashtextextended('stream:'||is_demo::text||':'||digest,0))
      FROM stream_slots WHERE id=${id} AND is_demo=${operator.is_demo}`;
    await tx`SELECT id FROM stream_entitlements WHERE id=${id} FOR UPDATE`;
    const [row] =
      await tx`SELECT slots FROM stream_slots WHERE id=${id} AND is_demo=${operator.is_demo}`;
    if (!row || Number(form.get("expected")) !== row.slots || units > row.slots)
      return false;
    const left = row.slots - units;
    await tx`UPDATE stream_entitlements SET withdrawn_units=withdrawn_units+${units},active=${left > 0},
      revoked_at=CASE WHEN ${left === 0} THEN now() ELSE NULL END,revoked_by=${operator.id} WHERE id=${id}`;
    await tx`UPDATE stream_viewer_sessions SET active=false,ended_at=now()
      WHERE id IN (SELECT id FROM stream_viewer_sessions WHERE entitlement_id=${id} AND active ORDER BY (last_heartbeat>now()-interval '90 seconds') DESC,created_at,id OFFSET ${left})`;
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${operator.id},'REVOKE_STREAM_ENTITLEMENT',${id},${tx.json({ units, left, reason })})`;
    return true;
  });
  redirect(
    changed
      ? "/admin/livestream?saved=revoked#buyers"
      : "/admin/livestream?error=access#buyers",
  );
}

export async function restoreStreamEntitlement(form: FormData) {
  const actor = await requireStreamOperator();
  const input = z
    .object({
      entitlementId: z.uuid(),
      reason: z.string().trim().min(5).max(500),
      units: z.coerce.number().int().positive(),
      expected: z.coerce.number().int().positive(),
      confirm: z.literal("on"),
    })
    .safeParse(Object.fromEntries(form));
  if (!input.success) redirect("/admin/livestream?error=access#buyers");
  const { entitlementId, reason, units, expected } = input.data;
  const ok = await db().begin(async (tx) => {
    const [right] =
      await tx`UPDATE stream_entitlements e SET withdrawn_units=withdrawn_units-${units},active=true,revoked_at=NULL,revoked_by=NULL
      FROM orders o WHERE e.id=${entitlementId} AND e.order_id=o.id AND o.status='CONFIRMED' AND o.is_demo=${actor.is_demo}
      AND e.withdrawn_units=${expected} AND e.withdrawn_units>=${units} AND e.revoked_by IS NOT NULL
      AND EXISTS(SELECT 1 FROM audit_logs WHERE action='REVOKE_STREAM_ENTITLEMENT' AND resource_id=e.id::text)
      RETURNING e.id`;
    if (!right) return false;
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES(${actor.id},'RESTORE_STREAM_ENTITLEMENT',${entitlementId},${tx.json({ reason, units })})`;
    return true;
  });
  redirect(
    ok
      ? "/admin/livestream?saved=restored#buyers"
      : "/admin/livestream?error=access#buyers",
  );
}

export async function endViewerSession(form: FormData) {
  const operator = await requireStreamOperator();
  const id = z.uuid().parse(form.get("sessionId"));
  const changed = await db().begin(async (tx) => {
    const [row] =
      await tx`UPDATE stream_viewer_sessions s SET active=false,ended_at=now()
      FROM stream_entitlements e, orders o WHERE s.id=${id} AND s.entitlement_id=e.id
        AND e.order_id=o.id AND o.is_demo=${operator.is_demo} AND s.active=true RETURNING s.id`;
    if (!row) return false;
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id) VALUES (${operator.id},'END_STREAM_VIEWER_SESSION',${id})`;
    return true;
  });
  redirect(
    changed
      ? "/admin/livestream?saved=session#sessions"
      : "/admin/livestream?error=access#sessions",
  );
}
