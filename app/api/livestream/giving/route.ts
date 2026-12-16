import { after } from "next/server";
import { processDeliveryJobs } from "@/lib/delivery-worker";
import { z } from "zod";
import { db } from "@/lib/db";
import {
  viewer,
  publicGifts,
  history,
  lockBuyer,
  type Buyer,
} from "@/lib/live-giving";
import { givingSettings } from "@/lib/giving-settings";
import { validAmount, parseGiving } from "@/lib/giving";
import { consumeRateLimit } from "@/lib/security-rate-limit";
import { tokenDigest } from "@/lib/guest";
import { isUatMode, uatRecipientAllowed } from "@/lib/uat-policy";
import { requireSalesReady } from "@/lib/production-readiness";
import { renderDonationReceipt } from "@/lib/donation-receipts";
import { validatePaymentProof } from "@/lib/payment-proof";
import { cleanupUnreferencedPaymentProof } from "@/lib/payment-proof-cleanup";
import { deletePrivateObject, putPrivateObject } from "@/lib/private-storage";
import { randomUUID } from "node:crypto";
const headers = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
};
const fail = (error: string, status = 400) =>
  Response.json({ error }, { status, headers });
const json = (data: unknown) => Response.json(data, { headers });
export async function GET(request: Request) {
  try {
    const b = await viewer(request);
    if (!b) return fail("ACCESS", 403);
    const q = new URL(request.url).searchParams;
    if (q.has("receipt")) {
      const id = z.uuid().safeParse(q.get("receipt"));
      if (!id.success) return fail("ACCESS", 404);
      const [d] =
        await db()`SELECT id,amount,verified_at,locale,contribution_tier FROM donations WHERE source='LIVE' AND id=${id.data}
 AND donor_digest=${b.digest} AND event_id=${b.event} AND NOT is_demo AND status='VERIFIED' AND verified_at IS NOT NULL AND excluded_at IS NULL`;
      if (!d) return fail("ACCESS", 404);
      return new Response(
        Uint8Array.from(
          await renderDonationReceipt({
            id: d.id,
            amount: d.amount,
            verified_at: d.verified_at,
            locale: d.locale,
            contribution_tier: d.contribution_tier,
          }),
        ),
        {
          headers: {
            ...headers,
            "Content-Type": "application/pdf",
            "Content-Disposition": "attachment; filename=donasi.pdf",
          },
        },
      );
    }
    if (q.has("page")) {
      const page = z.coerce
        .number()
        .int()
        .min(0)
        .max(100000)
        .safeParse(q.get("page"));
      if (!page.success) return fail("INVALID");
      return json(await history(b, page.data));
    }
    const { live, leaderboard, appreciation, seconds, min, max } =
      await givingSettings();
    const gifts =
      live && (leaderboard || appreciation) ? await publicGifts(b.event) : null;
    return json({
      live,
      leaderboard,
      appreciation,
      seconds,
      min,
      max,
      uat: isUatMode(),
      leaders: leaderboard ? (gifts?.leaders ?? []) : [],
      recent: appreciation ? (gifts?.recent ?? []) : [],
    });
  } catch {
    return fail("RETRY", 503);
  }
}
const schema = z.object({
  key: z.uuid(),
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  name: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .regex(/^[\p{L}\p{M}\p{N} .,‘’'&()-]+$/u)
    .refine(
      (s) =>
        /\p{L}/u.test(s) &&
        !/(https?|www\.|\d[\d .-]{6,}|\.com\b|\.id\b)/i.test(s),
    ),
  amount: z.string(),
  publish: z.boolean(),
  anonymous: z.boolean(),
  locale: z.enum(["id", "en"]),
});
function dispatch(donationId: string) {
  if (process.env.REAL_TRANSACTIONS_ENABLED === "true" && !isUatMode()) {
    after(async () => {
      await processDeliveryJobs(2, { donationId }).catch(() =>
        console.error("Queued donation mail pending recovery"),
      );
    });
  }
}
async function create(request: Request, b: Buyer) {
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return fail("INVALID");
  const input = parsed.data;
  if (
    tokenDigest(input.email) !== b.digest ||
    (isUatMode() && !uatRecipientAllowed("EMAIL", input.email))
  )
    return fail("EMAIL");
  if (!validAmount(input.amount)) return fail("AMOUNT");
  const hash = tokenDigest(JSON.stringify({ ...input, locale: null }));
  const row = await db().begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${"giving:" + b.event + b.digest},0))`;
    await lockBuyer(tx, b);
    const [prev] =
      await tx`SELECT id,request_hash FROM donations WHERE source='LIVE' AND NOT is_demo AND event_id=${b.event} AND donor_digest=${b.digest} AND idempotency_key=${input.key}`;
    if (prev) {
      if (prev.request_hash !== hash) throw Error("CONFLICT");
      return prev;
    }
    const [settings] =
      await tx`SELECT value FROM site_settings WHERE key='giving' FOR SHARE`;
    const cfg = parseGiving(settings?.value);
    if (!cfg.live) throw Error("CLOSED");
    if (!validAmount(input.amount, cfg.min, cfg.max)) throw Error("AMOUNT");
    await requireSalesReady("DONATION", tx, "LIVE_DONATION");
    const [pending] =
      await tx`SELECT count(*)::int AS n FROM donations WHERE source='LIVE' AND event_id=${b.event} AND donor_digest=${b.digest} AND NOT is_demo AND status IN ('PENDING','REJECTED') AND expires_at>now()`;
    if (pending.n >= 3) throw Error("LIMIT");
    const [gift] =
      await tx`INSERT INTO donations(campaign_id,event_id,donor_digest,source,donor_name,donor_email,amount,idempotency_key,request_hash,anonymous,publish,price_mode,program_slug,contribution_tier,locale)
 SELECT c.id,c.event_id,${b.digest},'LIVE',${input.name},${input.email},${Number(input.amount)},${input.key},${hash},${input.anonymous},${input.publish && !input.anonymous},'CUSTOM_AMOUNT','live','Donasi Livestream',${input.locale}
 FROM donation_campaigns c WHERE c.event_id=${b.event} ORDER BY c.id LIMIT 1 RETURNING id`;
    if (!gift) throw Error("CLOSED");
    return gift;
  });
  dispatch(row.id);
  return json({ id: row.id });
}
async function upload(request: Request, b: Buyer) {
  const form = await request.formData();
  const parsed = z.uuid().safeParse(form.get("id"));
  if (!parsed.success) return fail("INVALID");
  const id = parsed.data;
  const [owned] =
    await db()`SELECT id FROM donations d WHERE id=${id} AND event_id=${b.event} AND donor_digest=${b.digest}
 AND source='LIVE' AND NOT is_demo AND status IN ('PENDING','REJECTED') AND expires_at>now()
 AND NOT EXISTS(SELECT FROM payment_submissions WHERE source_type='DONATION' AND source_id=d.id AND status='SUBMITTED')`;
  if (!owned) return fail("STALE", 409);
  const file = await validatePaymentProof(form.get("proof")).catch(() => null);
  if (!file) return fail("FILE");
  const key =
    "payment-proofs/donations/" +
    id +
    "/" +
    randomUUID() +
    "." +
    file.type.split("/")[1];
  const blob = await putPrivateObject(
    key,
    new Uint8Array(await file.arrayBuffer()),
    { contentType: file.type },
  );
  try {
    await db().begin(async (tx) => {
      await lockBuyer(tx, b);
      const [d] =
        await tx`SELECT id FROM donations WHERE id=${id} AND source='LIVE' AND NOT is_demo AND event_id=${b.event} AND donor_digest=${b.digest} AND expires_at>clock_timestamp() AND status IN ('PENDING','REJECTED') FOR UPDATE`;
      if (!d) throw Error("STALE");
      await tx`INSERT INTO payment_submissions(source_type,source_id,receipt_file_key,receipt_name,receipt_mime,receipt_size) VALUES ('DONATION',${id},${blob.key},${file.name.slice(0, 180)},${file.type},${file.size})`;
      await tx`UPDATE donations SET status='PENDING' WHERE id=${id}`;
    });
  } catch (error) {
    await cleanupUnreferencedPaymentProof(db, "DONATION", id, blob.key, () =>
      deletePrivateObject(blob.key),
    );
    throw error;
  }
  dispatch(id);
  return json({ id });
}
export async function POST(request: Request) {
  try {
    // Next may construct the internal URL with localhost behind a reverse proxy.
    const url = new URL(request.url);
    const host = request.headers.get("host") || url.host;
    const protocol = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)
      ? url.protocol
      : "https:";
    if (
      request.headers.get("origin") !== protocol + "//" + host ||
      request.headers.get("sec-fetch-site") === "cross-site"
    )
      return fail("ACCESS", 403);
    const b = await viewer(request);
    if (!b) return fail("ACCESS", 403);
    if (
      !(await consumeRateLimit({
        scope: "live-gift",
        keys: [b.event, b.digest],
        limit: 25,
        windowSeconds: 300,
      }))
    )
      return fail("LIMIT", 429);
    const type = request.headers.get("content-type") ?? "";
    if (
      Number(request.headers.get("content-length")) >
      (type.startsWith("multipart/") ? 4100000 : 4096)
    )
      return fail("FILE", 413);
    if (type.startsWith("multipart/form-data")) return await upload(request, b);
    if (type.startsWith("application/json")) return await create(request, b);
    return fail("INVALID", 415);
  } catch (err) {
    const key = err instanceof Error ? err.message : "";
    if (key === "ACCESS") return fail(key, 403);
    if (key === "REVIEW_REQUIRED") return fail(key, 409);
    if (key === "PAYMENT_UNAVAILABLE") return fail("STALE", 409);
    if (key === "SALES_NOT_READY") return fail("CLOSED", 409);
    if (["CONFLICT", "CLOSED", "LIMIT", "STALE", "AMOUNT"].includes(key))
      return fail(key, 409);
    if (typeof err === "object" && err && "code" in err && err.code === "23505")
      return fail("STALE", 409);
    return fail("RETRY", 503);
  }
}
