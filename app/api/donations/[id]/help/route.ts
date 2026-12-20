import { z } from "zod";
import { db } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { guestDonationTokenHash } from "@/lib/guest";
import { demoModeEnabled } from "@/lib/demo-config";
import { donor, donorScope, lockDonor } from "@/lib/live-giving";
import { consumeRateLimit } from "@/lib/security-rate-limit";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const fail = (status: number) => Response.json({ ok: false }, { status });
  // Match the browser-facing host, just like the live giving endpoint.
  // Next can generate an internal localhost URL for a public HTTPS request.
  const url = new URL(request.url);
  const host = request.headers.get("host") || url.host;
  const protocol = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)
    ? url.protocol
    : "https:";
  if (
    request.headers.get("origin") !== protocol + "//" + host ||
    request.headers.get("sec-fetch-site") === "cross-site" ||
    demoModeEnabled()
  )
    return fail(403);
  const { id } = await params;
  if (
    !z.uuid().safeParse(id) ||
    !request.headers.get("content-type")?.startsWith("application/json") ||
    Number(request.headers.get("content-length")) > 1024
  )
    return fail(400);
  const reader = request.body?.getReader();
  if (!reader) return fail(400);
  const body = new Uint8Array(1024);
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (size + chunk.value.length > body.length) {
        await reader.cancel();
        return fail(413);
      }
      body.set(chunk.value, size);
      size += chunk.value.length;
    }
  } catch {
    return fail(400);
  }
  const parsed = z
    .object({
      source: z.enum(["LIVE", "PUBLIC"]),
      amount: z.string().regex(/^[1-9]\d{0,11}$/),
    })
    .strict()
    .safeParse(
      await new Response(body.subarray(0, size)).json().catch(() => null),
    );
  if (!parsed.success) return fail(400);
  try {
    const live = parsed.data.source === "LIVE";
    const b = live ? await donor(request) : null;
    if (live && (!b || request.headers.get("x-gift-scope") !== donorScope(b)))
      return fail(403);
    const user = live ? null : await currentUser(),
      token = live ? null : await guestDonationTokenHash();
    if (
      !(await consumeRateLimit({
        scope: "donation-help",
        keys: [id],
        limit: 15,
        windowSeconds: 900,
      }))
    )
      return fail(429);
    return await db().begin(async (tx) => {
      if (b) await lockDonor(tx, b);
      const [d] = b
        ? await tx`SELECT amount,status,expires_at<=clock_timestamp() AS expired FROM donations WHERE id=${id} AND source='LIVE' AND event_id=${b.event} AND donor_digest=${b.digest} AND NOT is_demo AND excluded_at IS NULL FOR UPDATE`
        : await tx`SELECT amount,status,expires_at<=clock_timestamp() AS expired FROM donations WHERE id=${id} AND source<>'LIVE' AND NOT is_demo AND excluded_at IS NULL AND (user_id=${user?.id ?? null} OR (guest_token_hash=${token} AND guest_access_revoked_at IS NULL AND guest_access_expires_at>clock_timestamp())) FOR UPDATE`;
      if (!d) return fail(404);
      const [proof] =
        await tx`SELECT count(*) FILTER(WHERE status='REJECTED') AS rejections,bool_or(status='SUBMITTED') AS submitted FROM payment_submissions WHERE source_type='DONATION' AND source_id=${id}`;
      if (
        !["PENDING", "EXPIRED", "REJECTED"].includes(d.status) ||
        proof.submitted
      )
        return fail(409);
      const [prior] =
        await tx`SELECT id,status FROM payment_exceptions WHERE source_type='DONATION' AND source_id=${id} ORDER BY (status='OPEN') DESC,created_at DESC LIMIT 1 FOR UPDATE`;
      if (prior)
        return Response.json({
          existing: true,
          ref: prior.id.slice(0, 8),
          status: prior.status,
        });
      if (
        !d.expired &&
        d.status !== "EXPIRED" &&
        !(d.status === "REJECTED" && Number(proof.rejections) >= 3)
      )
        return fail(409);
      const amount = Number(parsed.data.amount),
        delta = amount - Number(d.amount);
      const [saved] =
        await tx`INSERT INTO payment_exceptions(source_type,source_id,expected_amount,received_amount,kind,reason) VALUES('DONATION',${id},${d.amount},${amount},${delta === 0 ? "LATE" : delta < 0 ? "UNDERPAID" : "OVERPAID"},'Donatur melaporkan transfer. Periksa mutasi dan hubungi donatur sebelum mengambil keputusan.') RETURNING id`;
      await tx`INSERT INTO audit_logs(action,resource_id,details) VALUES('DONATION_HELP',${saved.id},${tx.json({ source: parsed.data.source })})`;
      return Response.json({ ref: saved.id.slice(0, 8), status: "OPEN" });
    });
  } catch {
    return fail(503);
  }
}
