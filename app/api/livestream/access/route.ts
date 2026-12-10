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
  takeover: z.boolean().optional(),
  refreshPlayback: z.boolean().optional(),
});

export async function POST(request: NextRequest) {
  if (
    !request.headers
      .get("content-type")
      ?.toLowerCase()
      .startsWith("application/json")
  )
    return denied("INVALID_SESSION_REQUEST", 415);
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return denied("INVALID_SESSION_REQUEST", 400);
  const { session, takeover, refreshPlayback } = parsed.data;
  const demo = demoModeEnabled();
  const claim = await currentClaim("LIVESTREAM");
  const user = demo && !claim ? await currentUser() : null;
  const demoUserId = user?.role === "CUSTOMER" ? String(user.id) : null;
  if (!demoUserId && !claim) return denied("AUTH_REQUIRED", 401);
  const claimId = claim?.id ?? null;
  const claimDigest = claim?.destination_hash ?? null;

  const result = await db().begin(async (tx) => {
    // Heartbeats lock only their session; creation/takeover still serialize by buyer.
    if (!session || takeover)
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`stream:${demo}:${claimDigest ?? demoUserId}`},0))`;
    const [setting] =
      await tx`SELECT value FROM site_settings WHERE key='stream'`;
    const config = normalizeStreamConfig(settingValue(setting?.value));
    const eligible = tx`SELECT e.id,e.event_id FROM stream_entitlements e JOIN orders o ON o.id=e.order_id
      WHERE e.active=true AND e.revoked_at IS NULL AND o.is_demo=${demo} AND o.status='CONFIRMED'
        AND ((${demoUserId}::uuid IS NOT NULL AND (o.user_id=${demoUserId} OR
            (o.user_id IS NULL AND lower(o.buyer_email)=${user?.email ?? null})))
          OR (${claimDigest}::text IS NOT NULL AND encode(sha256(convert_to(lower(o.buyer_email),'UTF8')),'hex')=${claimDigest}))
        AND EXISTS (SELECT 1 FROM order_items i JOIN ticket_classes c ON c.id=i.class_id
          WHERE i.order_id=o.id AND c.mode='LIVESTREAM' AND c.event_id=e.event_id)
      ORDER BY o.created_at ASC,e.id ASC ${session && !takeover ? tx`` : tx`FOR UPDATE OF e`}`;

    const entitlements = await eligible;
    if (!entitlements.length)
      return { error: "LIVESTREAM_ENTITLEMENT_REQUIRED", status: 403 } as const;
    const current = entitlements[0];
    const ids = entitlements
      .filter((entry) => entry.event_id === current.event_id)
      .map((entry) => entry.id);
    if (session && !takeover) {
      const [renewed] = await tx`WITH candidate AS MATERIALIZED (
        SELECT s.id,s.last_heartbeat FROM stream_viewer_sessions s
        WHERE s.entitlement_id=ANY(${ids}::uuid[]) AND s.event_id=${current.event_id}
          AND s.token_hash=${streamTokenHash(session)} AND s.active=true
          AND s.last_heartbeat>now()-interval '45 seconds'
          AND ((${claimId}::uuid IS NOT NULL AND s.claim_session_id=${claimId})
            OR (${demoUserId}::uuid IS NOT NULL AND s.user_id=${demoUserId}))
        FOR UPDATE OF s
        ), renewed AS (
          UPDATE stream_viewer_sessions s SET last_heartbeat=now()
          FROM candidate c WHERE s.id=c.id
            AND c.last_heartbeat<=now()-interval '15 seconds'
          RETURNING s.id
        ) SELECT id FROM candidate`;
      return renewed
        ? { session, config, isNew: false }
        : ({ error: "SESSION_ENDED", status: 409 } as const);
    }

    await tx`UPDATE stream_viewer_sessions SET active=false,ended_at=now()
      WHERE entitlement_id=ANY(${ids}::uuid[]) AND active=true AND last_heartbeat<=now()-interval '45 seconds'`;
    const [count] =
      await tx`SELECT count(*)::integer AS total FROM stream_viewer_sessions
      WHERE entitlement_id=ANY(${ids}::uuid[]) AND event_id=${current.event_id} AND active=true`;
    if (count.total >= config.sessionLimit && !takeover)
      return { error: "SESSION_LIMIT_REACHED", status: 409 } as const;
    if (takeover && count.total > 0) {
      await tx`UPDATE stream_viewer_sessions SET active=false,ended_at=now()
        WHERE entitlement_id=ANY(${ids}::uuid[]) AND event_id=${current.event_id} AND active=true`;
      await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details)
        VALUES (${demoUserId},'STREAM_SESSION_TAKEOVER',${current.event_id},
          ${tx.json({ demo, guest: !!claim, entitlementId: current.id })})`;
    }
    const token = streamToken();
    await tx`INSERT INTO stream_viewer_sessions(entitlement_id,user_id,event_id,token_hash,claim_session_id)
      VALUES (${current.id},${demoUserId},${current.event_id},${streamTokenHash(token)},${claimId})`;
    return { session: token, config, isNew: true };
  });

  if ("error" in result) return denied(result.error!, result.status);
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
      playbackError = true;
    }
  }
  return NextResponse.json(
    {
      session: result.session,
      config: viewerConfig,
      playback: playback ?? null,
      retainPlayback,
      playbackError,
      accessExpiresAt: Math.min(
        now + 30_000,
        demo ? Infinity : Date.parse(config.scheduledEnd),
      ),
    },
    { headers },
  );
}
