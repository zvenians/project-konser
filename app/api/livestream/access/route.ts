import { isDatabaseUnavailable } from "@/lib/database-policy";
import { productionReadiness } from "@/lib/production-readiness";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { createStreamingProvider } from "@/lib/providers";
import {
  normalizeStreamConfig,
  playbackAllowed,
  streamToken,
  streamTokenHash,
  streamPlaybackTtl,
  viewerStreamConfig,
} from "@/lib/streaming";
import { settingValue } from "@/lib/settings";
import { currentClaim } from "@/lib/guest";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };
const denied = (error: string, status = 403) =>
  NextResponse.json({ error }, { status, headers });
const bodySchema = z.object({
  session: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .optional(),
  endDevice: z.uuid().optional(),
  refreshPlayback: z.boolean().optional(),
});

export async function POST(request: NextRequest) {
  try {
    return await access(request);
  } catch (error) {
    const temporary = isDatabaseUnavailable(error);
    console.error(temporary ? "stream.db_unavailable" : "stream.access_failed");
    return denied(
      temporary ? "STREAM_TEMPORARILY_UNAVAILABLE" : "STREAM_ACCESS_ERROR",
      temporary ? 503 : 500,
    );
  }
}
async function access(request: NextRequest) {
  if (
    !request.headers
      .get("content-type")
      ?.toLowerCase()
      .startsWith("application/json")
  )
    return denied("INVALID_SESSION_REQUEST", 415);
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return denied("INVALID_SESSION_REQUEST", 400);
  const { session, endDevice, refreshPlayback } = parsed.data;
  const demo = demoModeEnabled();
  const claim = await currentClaim("LIVESTREAM");
  const user = demo && !claim ? await currentUser() : null;
  const demoUserId = user?.role === "CUSTOMER" ? String(user.id) : null;
  if (!demoUserId && !claim) return denied("AUTH_REQUIRED", 401);
  const claimId = claim?.id ?? null;
  const claimDigest = claim?.destination_hash ?? null;

  if (claim?.stream_demo != null && claim.stream_demo !== demo)
    return denied("AUTH_REQUIRED", 401);
  // The common case needs neither a new slot nor the allocation lock.
  // Fall back to the locked path when the buyer owns multiple seats.
  const pulse = async () => {
    if (!session || !claimId || endDevice || !claimDigest) return;
    const [row] = await db()`WITH eligible AS MATERIALIZED (
      SELECT s.id,s.device_label,s.last_heartbeat FROM stream_viewer_sessions s
      JOIN LATERAL (SELECT * FROM stream_slots WHERE id=s.entitlement_id OFFSET 0) b ON b.event_id=s.event_id
      JOIN claim_sessions cs ON cs.id=s.claim_session_id
      WHERE s.claim_session_id=${claimId} AND s.token_hash=${streamTokenHash(session)} AND s.active
      AND cs.revoked_at IS NULL AND cs.expires_at>now() AND s.last_heartbeat>now()-interval '90 seconds'
      AND (cs.stream_event=s.event_id OR cs.stream_event IS NULL AND s.event_id=(SELECT id FROM events ORDER BY starts_at,id LIMIT 1))
      AND b.is_demo=${demo} AND b.digest=${claimDigest} AND b.slots=1
      AND NOT EXISTS(
         SELECT 1 FROM orders sibling
         JOIN stream_entitlements other ON other.order_id=sibling.id
         WHERE sibling.is_demo=b.is_demo AND sibling.status='CONFIRMED'
           AND (lower(trim(sibling.buyer_email))=b.email OR (sibling.buyer_email IS NULL AND EXISTS (
             SELECT 1 FROM users u WHERE u.id=sibling.user_id AND lower(trim(u.email))=b.email)))
           AND other.active AND other.revoked_at IS NULL AND other.event_id=b.event_id AND other.id<>b.id
      )
      FOR UPDATE OF s
    ), renew AS (UPDATE stream_viewer_sessions SET last_heartbeat=now() WHERE id IN (SELECT id FROM eligible)
      AND active AND last_heartbeat<=now()-interval '15 seconds' RETURNING id)
      SELECT *, (SELECT value FROM site_settings WHERE key='stream') AS setting FROM eligible`;
    if (!row) return;
    const config = normalizeStreamConfig(settingValue(row.setting));
    if (!demo && Date.now() >= Date.parse(config.scheduledEnd)) return;
    return {
      session,
      config,
      isNew: false,
      devices: [
        {
          id: row.id,
          label: row.device_label || "Browser",
          last: row.last_heartbeat,
          own: true,
        },
      ],
      limit: 1,
    };
  };
  const result =
    (await pulse()) ??
    (await db().begin(async (tx) => {
      // A claim is an HttpOnly browser cookie shared by tabs. Serialize only this buyer.
      const [setting] = await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`stream:${demo}:${claimDigest ?? demoUserId}`},0)),
        (SELECT value FROM site_settings WHERE key='stream') AS value`;
      const config = normalizeStreamConfig(settingValue(setting?.value));
      // Keep the indexed digest lookup separate from legacy account-only orders.
      // Otherwise PostgreSQL can hash the entire order history for each join.
      const rights = await tx`WITH candidates AS MATERIALIZED (
        SELECT o.id,o.created_at FROM orders o
        WHERE o.status='CONFIRMED' AND o.is_demo=${demo} AND ${demoUserId}::uuid IS NULL
          AND stream_email_digest(buyer_email)=${claimDigest}
        UNION ALL
        SELECT o.id,o.created_at FROM orders o
        WHERE o.status='CONFIRMED' AND o.is_demo=${demo}
          AND (buyer_email IS NULL OR ${demoUserId}::uuid IS NOT NULL)
      )
      SELECT b.id,b.event_id,b.slots FROM candidates o
      JOIN stream_entitlements e ON o.id=e.order_id
      JOIN LATERAL (SELECT * FROM stream_slots WHERE order_id=o.id AND id=e.id OFFSET 0) b ON true
      WHERE b.is_demo=${demo} AND b.event_id=coalesce(${claim?.stream_event ?? null}::uuid,(SELECT id FROM events ORDER BY starts_at,id LIMIT 1)) AND e.active=true AND e.revoked_at IS NULL
      AND (b.digest=${claimDigest} OR b.user_id=${demoUserId} OR (${demo} AND b.email=${user?.email ?? null}))
      ORDER BY o.created_at,e.id FOR SHARE OF e`;
      if (!rights.length)
        return {
          error: "LIVESTREAM_ENTITLEMENT_REQUIRED",
          status: 403,
        } as const;
      const event = rights[0].event_id;
      const eligible = rights.filter((r) => r.event_id === event);
      const ids = eligible.map((r) => r.id);
      const limit = eligible.reduce((n, r) => n + Number(r.slots), 0);
      if (!demo && Date.now() >= Date.parse(config.scheduledEnd))
        return { error: "SESSION_ENDED", status: 409 } as const;
      const rows =
        await tx`SELECT s.id,s.entitlement_id,s.device_label,s.token_hash,s.last_heartbeat,
       (s.claim_session_id=${claimId} OR (s.user_id=${demoUserId} AND s.token_hash=${session ? streamTokenHash(session) : null})) AS own,
       (s.last_heartbeat>now()-interval '90 seconds' AND (s.user_id IS NOT NULL OR (c.expires_at>now() AND c.revoked_at IS NULL))) AS fresh
       FROM stream_viewer_sessions s LEFT JOIN claim_sessions c ON c.id=s.claim_session_id
       WHERE s.entitlement_id=ANY(${ids}::uuid[]) AND s.active ORDER BY s.created_at,s.id FOR UPDATE OF s`;
      const remaining = new Map(eligible.map((r) => [r.id, Number(r.slots)]));
      const devices: {
        id: string;
        label: string;
        last: string;
        own: boolean;
      }[] = [];
      const ended: string[] = [];
      let own = "";
      for (const row of rows) {
        const left = remaining.get(row.entitlement_id) ?? 0;
        if (!row.fresh || !left || row.id === endDevice || (row.own && own)) {
          ended.push(row.id);
          continue;
        }
        if (row.own) own = row.id;
        remaining.set(row.entitlement_id, left - 1);
        devices.push({
          id: row.id,
          label: row.device_label || "Browser",
          last: row.last_heartbeat,
          own: !!row.own,
        });
      }
      if (ended.length)
        await tx`UPDATE stream_viewer_sessions SET active=false,ended_at=now() WHERE id=ANY(${ended}::uuid[])`;
      if (endDevice) {
        const target = rows.find((r) => r.id === endDevice);
        if (!target || !ended.includes(endDevice))
          return { error: "SESSION_ENDED", status: 409 } as const;
        await tx`INSERT INTO audit_logs(action,resource_id,details) VALUES('VIEWER_SIGN_OUT',${endDevice},${tx.json({ demo })})`;
        if (target.own && claimId)
          await tx`UPDATE claim_sessions SET revoked_at=now() WHERE id=${claimId} AND scope='LIVESTREAM' AND revoked_at IS NULL`;
        if (target.own || own || session)
          return {
            error: "DEVICE_ENDED",
            status: 200,
            devices,
            limit,
          } as const;
      }
      if (session && !own)
        return { error: "SESSION_ENDED", status: 409 } as const;
      // Never expose claim ids. Bind the tab token to the verified cookie and the current session id.
      const tokenFor = (id: string) =>
        streamTokenHash("device:" + claimId + ":" + id).slice(0, 43);
      if (own) {
        const current = rows.find((r) => r.id === own)!;
        const token = claimId ? tokenFor(own) : session!;
        if (session && current.token_hash !== streamTokenHash(session))
          return { error: "SESSION_ENDED", status: 409 } as const;
        await tx`UPDATE stream_viewer_sessions SET token_hash=${streamTokenHash(token)},last_heartbeat=now()
        WHERE id=${own} AND (token_hash<>${streamTokenHash(token)} OR last_heartbeat<=now()-interval '15 seconds')`;
        return { session: token, config, isNew: !session, devices, limit };
      }
      const free = eligible.find((r) => remaining.get(r.id));
      if (!free)
        return {
          error: "SESSION_LIMIT_REACHED",
          status: 409,
          devices,
          limit,
        } as const;
      const ua = request.headers.get("user-agent") ?? "";
      const device =
        /Android|iPhone|iPad|Windows|Macintosh|Linux/i.exec(ua)?.[0] ?? "";
      const browser = /Edg\//.test(ua)
        ? "Edge"
        : (/Chrome|Firefox|Safari/i.exec(ua)?.[0] ?? "Browser");
      const label = [browser, device].filter(Boolean).join(" · ");
      const id = crypto.randomUUID();
      const token = claimId ? tokenFor(id) : streamToken();
      await tx`INSERT INTO stream_viewer_sessions(id,entitlement_id,user_id,event_id,token_hash,claim_session_id,device_label)
      VALUES (${id},${free.id},${demoUserId},${event},${streamTokenHash(token)},${claimId},${label})`;
      devices.push({ id, label, last: new Date().toISOString(), own: true });
      return { session: token, config, isNew: true, devices, limit };
    }));
  if ("error" in result)
    return NextResponse.json(
      { error: result.error, devices: result.devices, limit: result.limit },
      { status: result.status, headers },
    );
  const { config } = result;
  const now = Date.now();
  const playbackRequested =
    playbackAllowed(config, now, demo) &&
    (demo || config.provider !== "simulation");
  const canPlay =
    playbackRequested &&
    (demo || (await productionReadiness("LIVESTREAM", "playback")).ready);
  const viewerConfig = viewerStreamConfig(config, now, demo);
  let playback;
  let playbackError = playbackRequested && !canPlay;
  const retainPlayback =
    canPlay &&
    config.provider === "cloudflare" &&
    !result.isNew &&
    refreshPlayback === false;
  if (canPlay && !retainPlayback) {
    try {
      playback = await createStreamingProvider(
        config.provider,
        config.provider === "simulation"
          ? {
              ...process.env,
              STREAM_SIMULATION_URL:
                process.env.STREAM_SIMULATION_URL || config.sampleUrl,
            }
          : process.env,
      ).createViewerAccess({
        videoId: config.videoId,
        expiresInSeconds: streamPlaybackTtl(config, now, demo),
      });
    } catch {
      console.warn("stream.playback_provider_failed", config.provider);
      playbackError = true;
    }
  }
  return NextResponse.json(
    {
      session: result.session,
      devices: result.devices,
      limit: result.limit,
      config: viewerConfig,
      playback: playback ?? null,
      retainPlayback,
      playbackError,
      accessExpiresAt: Math.min(
        now + (viewerConfig.state === "LIVE" ? 30_000 : 60_000),
        demo ? Infinity : Date.parse(config.scheduledEnd),
      ),
    },
    { headers },
  );
}
