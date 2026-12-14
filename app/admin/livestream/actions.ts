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
  sessionLimit: z.coerce.number().int().min(1).max(5),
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
    const next = { ...settingValue(stored?.value), ...value };
    await tx`INSERT INTO site_settings(key,value) VALUES ('stream',${tx.json(next)})
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
    await tx`UPDATE stream_access_codes SET expires_at=${new Date(fields.scheduledEnd)} WHERE expires_at IS DISTINCT FROM ${new Date(fields.scheduledEnd)}`;
    await tx`UPDATE events SET streaming_ready=${streamingReady}`;
    if (!viewerAccess || ["ENDED", "NOT_STARTED"].includes(fields.state)) {
      await tx`UPDATE stream_viewer_sessions s SET active=false,ended_at=now()
        FROM stream_entitlements e, orders o WHERE s.entitlement_id=e.id AND e.order_id=o.id
          AND o.is_demo=${operator.is_demo} AND s.active=true`;
    }
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details)
      VALUES (${operator.id},'UPDATE_LIVESTREAM_OPERATIONS','stream',
        ${tx.json({ provider: fields.provider, state: fields.state, viewerAccess, sessionLimit: fields.sessionLimit })})`;
  });
  redirect("/admin/livestream?saved=settings");
}

export async function revokeStreamEntitlement(form: FormData) {
  const operator = await requireStreamOperator();
  const id = z.uuid().parse(form.get("entitlementId"));
  const changed = await db().begin(async (tx) => {
    const units = Number(form.get("units"));
    if (
      !Number.isSafeInteger(units) ||
      units < 1 ||
      form.get("confirm") !== "on"
    )
      return false;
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
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${operator.id},'REVOKE_STREAM_ENTITLEMENT',${id},${tx.json({ units, left })})`;
    return true;
  });
  redirect(
    changed
      ? "/admin/livestream?saved=revoked#buyers"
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
