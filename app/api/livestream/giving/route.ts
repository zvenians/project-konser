import { after } from "next/server";
import { processDeliveryJobs } from "@/lib/delivery-worker";
import { normalizeStreamConfig, playbackAllowed } from "@/lib/streaming";
import { settingValue } from "@/lib/settings";
import { productionProviders } from "@/lib/providers";
import { demoModeEnabled } from "@/lib/demo-config";
import { z } from "zod";
import { db } from "@/lib/db";
import {
  viewer,
  donor,
  donorScope,
  historyToken,
  lockDonor,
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
function onAir(value: unknown) {
  const raw = settingValue(value);
  const cfg = normalizeStreamConfig(raw);
  return (
    raw?.scheduledStart === cfg.scheduledStart &&
    raw.scheduledEnd === cfg.scheduledEnd &&
    playbackAllowed(cfg)
  );
}
function matches(request: Request, b: Parameters<typeof donorScope>[0]) {
  const scope = request.headers.get("x-gift-scope");
  return !scope || scope === donorScope(b);
}
export async function GET(request: Request) {
  try {
    const q = new URL(request.url).searchParams;
    const personal = ["page", "detail", "receipt", "access"].some((k) =>
      q.has(k),
    );
    const b = personal ? await donor(request) : await viewer(request);
    if (!b || !matches(request, b)) return fail("ACCESS", 403);
    if (q.has("access"))
      return json({ scope: donorScope(b), uat: isUatMode() });
    if (q.has("detail")) {
      const id = z.uuid().safeParse(q.get("detail"));
      const result = id.success ? await history(b, 0, id.data) : null;
      return result?.items.length ? json(result) : fail("MISSING", 404);
    }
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
        .max(9999)
        .safeParse(q.get("page"));
      if (!page.success) return fail("INVALID");
      return json(await history(b, page.data));
    }
    const {
      live: enabled,
      leaderboard,
      appreciation,
      seconds,
      min,
      max,
    } = await givingSettings();
    const [stream] =
      await db()`SELECT value FROM site_settings WHERE key='stream'`;
    const live = enabled && onAir(stream?.value);
    const after = q.get("after");
    if (after !== null && !/^\d{1,19}$/.test(after)) return fail("INVALID");
    const gifts =
      live && (leaderboard || appreciation)
        ? await publicGifts(b.event, after ?? undefined)
        : null;
    return json({
      live,
      scope: donorScope(b),
      newCount: appreciation ? gifts?.newCount : 0,
      revision: gifts?.revision,
      cursor: appreciation ? gifts?.cursor : null,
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
      if (prev.request_hash !== hash) return { id: prev.id, conflict: true };
      return prev;
    }
    const [settings] =
      await tx`SELECT value FROM site_settings WHERE key='giving' FOR SHARE`;
    const cfg = parseGiving(settings?.value);
    const [stream] =
      await tx`SELECT value FROM site_settings WHERE key='stream' FOR SHARE`;
    if (!cfg.live || !onAir(stream?.value)) throw Error("CLOSED");
    if (!validAmount(input.amount, cfg.min, cfg.max)) throw Error("AMOUNT");
    await requireSalesReady("DONATION", tx, "LIVE_DONATION");
    const [pending] =
      await tx`SELECT count(*) FILTER(WHERE NOT EXISTS(SELECT FROM payment_submissions p WHERE p.source_type='DONATION' AND p.source_id=d.id AND p.status='SUBMITTED'))::int AS n FROM donations d WHERE source='LIVE' AND event_id=${b.event} AND donor_digest=${b.digest} AND NOT is_demo AND excluded_at IS NULL AND status IN ('PENDING','REJECTED') AND excluded_at IS NULL AND expires_at>now()`;
    if (pending.n >= 3) throw Error("LIMIT");
    const [gift] =
      await tx`INSERT INTO donations(campaign_id,event_id,donor_digest,source,donor_name,donor_email,amount,idempotency_key,request_hash,anonymous,publish,price_mode,program_slug,contribution_tier,locale)
 SELECT c.id,c.event_id,${b.digest},'LIVE',${input.name},${input.email},${Number(input.amount)},${input.key},${hash},${input.anonymous},${input.publish && !input.anonymous},'CUSTOM_AMOUNT','live','Donasi Livestream',${input.locale}
 FROM donation_campaigns c WHERE c.event_id=${b.event} ORDER BY c.id LIMIT 1 RETURNING id`;
    if (!gift) throw Error("CLOSED");
    return gift;
  });
  if ("conflict" in row)
    return Response.json(
      { error: "CONFLICT", id: row.id },
      { status: 409, headers },
    );
  dispatch(row.id);
  return json({ id: row.id });
}
async function upload(request: Request, b: Parameters<typeof lockDonor>[1]) {
  const form = await request.formData();
  const parsed = z.uuid().safeParse(form.get("id"));
  if (!parsed.success) return fail("INVALID");
  const id = parsed.data;
  const [owned] =
    await db()`SELECT id FROM donations d WHERE id=${id} AND event_id=${b.event} AND donor_digest=${b.digest}
 AND source='LIVE' AND NOT is_demo AND excluded_at IS NULL AND status IN ('PENDING','REJECTED') AND expires_at>now()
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
      await lockDonor(tx, b);
      const [d] =
        await tx`SELECT id FROM donations WHERE id=${id} AND source='LIVE' AND NOT is_demo AND event_id=${b.event} AND donor_digest=${b.digest} AND excluded_at IS NULL AND expires_at>clock_timestamp() AND status IN ('PENDING','REJECTED') FOR UPDATE`;
      if (!d) throw Error("STALE");
      const [active] =
        await tx`SELECT 1 FROM payment_submissions WHERE source_type='DONATION' AND source_id=${id} AND status='SUBMITTED'`;
      if (active) throw Error("STALE");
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
    const type = request.headers.get("content-type") ?? "";
    const limit = type.startsWith("multipart/form-data") ? 4100000 : 4096;
    const length = request.headers.get("content-length");
    if (length !== null && !/^[0-9]+$/.test(length)) return fail("INVALID");
    if (Number(length) > limit) return fail("FILE", 413);
    const reader = request.body?.getReader();
    if (!reader) return fail("INVALID");
    let size = 0;
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel();
        return fail("FILE", 413);
      }
      chunks.push(new Uint8Array(value));
    }
    if (length !== null && Number(length) !== size) return fail("INVALID");
    const bounded = new Request(request.url, {
      method: "POST",
      headers: request.headers,
      body: new Blob(chunks),
    });
    if (url.searchParams.has("reissue")) return await reissue(bounded);
    const multipart = type.startsWith("multipart/form-data");
    const b = multipart ? await donor(request) : await viewer(request);
    if (!b || !matches(request, b)) return fail("ACCESS", 403);
    if (
      !(await consumeRateLimit({
        scope: "live-gift",
        keys: [b.event, b.digest],
        limit: 25,
        windowSeconds: 300,
      }))
    )
      return fail("RATE", 429);
    if (multipart) return await upload(bounded, b);
    if (type.startsWith("application/json") && b.token)
      return await create(bounded, { ...b, token: b.token });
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

// Do the lookup after responding so delivery and account existence are indistinguishable.
async function reissue(request: Request) {
  const data = z
    .object({ email: schema.shape.email })
    .safeParse(await request.json().catch(() => null));
  if (!data.success) return fail("INVALID");
  const { email } = data.data;
  const digest = tokenDigest(email);
  if (
    !demoModeEnabled() &&
    (!isUatMode() || uatRecipientAllowed("EMAIL", email)) &&
    (await consumeRateLimit({
      scope: "gift-link",
      keys: [digest],
      limit: 3,
      windowSeconds: 900,
    })) &&
    (await consumeRateLimit({
      scope: "gift-link-global",
      keys: [],
      limit: 100,
      windowSeconds: 300,
    }))
  ) {
    after(async () => {
      try {
        const rows =
          await db()`SELECT DISTINCT ON(event_id) id,event_id FROM donations WHERE donor_digest=${digest} AND source='LIVE' AND NOT is_demo ORDER BY event_id,created_at DESC,id LIMIT 10`;
        if (!rows.length) return;
        const origin = new URL(
          process.env.NEXT_PUBLIC_APP_URL || "https://symphonyoffaith.online",
        );
        if (origin.protocol !== "https:") return;
        const links = rows.map(
          (row) =>
            origin.origin +
            "/livestream/giving#" +
            historyToken(row.id, { event: row.event_id, digest }),
        );
        const subject = "Symphony of Faith · Donasi saya / My donations";
        const note =
          "Tautan pribadi berlaku 7 hari. Jangan bagikan. Private links expire in 7 days. Do not share.";
        await productionProviders.email.send({
          recipient: email,
          subject,
          text: [note, ...links].join("\n"),
          html:
            "<p>" +
            note +
            "</p>" +
            links
              .map(
                (url, i) =>
                  `<p><a href="${url}">Donasi saya / My donations (${i + 1})</a></p>`,
              )
              .join(""),
        });
      } catch {
        console.error("Live donation history email failed");
      }
    });
  }
  return json({ ok: true });
}
