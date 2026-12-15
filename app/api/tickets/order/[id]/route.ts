import { NextResponse } from "next/server";
import { z } from "zod";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { currentClaim, guestOrderTokenHash, tokenDigest } from "@/lib/guest";
import {
  guestAccessMatches,
  orderAccessHash,
  orderAccessToken,
} from "@/lib/buyer-order";
import { verifyTicketDownloadToken } from "@/lib/download-tokens";
import {
  downloadHeaders,
  openTicketPdf,
  archiveTicketName,
  type DownloadableTicket,
} from "@/lib/ticket-pdf";
import { ticketArchive } from "@/lib/ticket-archive";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const privateHeaders = {
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
  };
  const unavailable = () =>
    NextResponse.json(
      { error: "Tiket tidak tersedia." },
      { status: 404, headers: privateHeaders },
    );
  const id = z.uuid().safeParse((await params).id);
  if (!id.success) return unavailable();
  const demo = demoModeEnabled();
  const url = new URL(request.url);
  const accessHash = orderAccessHash(
    orderAccessToken(url.searchParams.get("access")),
  );
  const signedToken = orderAccessToken(url.searchParams.get("token"));
  const [order] = await db()`SELECT id,user_id,buyer_phone,guest_token_hash,
      (guest_access_expires_at>now() AND guest_access_revoked_at IS NULL) AS guest_access_active FROM orders
    WHERE id=${id.data} AND is_demo=${demo} AND status='CONFIRMED'`;
  if (!order) return unavailable();

  const [user, claim, cookieHash] = await Promise.all([
    currentUser(),
    currentClaim("TICKET"),
    guestOrderTokenHash(),
  ]);
  const tracked =
    guestAccessMatches(order, accessHash) ||
    guestAccessMatches(order, cookieHash);
  const claimed =
    claim &&
    order.buyer_phone &&
    tokenDigest(order.buyer_phone) === claim.destination_hash;
  const owned = user && order.user_id === user.id;
  const signed =
    signedToken && (await verifyTicketDownloadToken(signedToken, order.id));
  if (!tracked && !claimed && !owned && !signed) return unavailable();

  const tickets = await db()<
    DownloadableTicket[]
  >`SELECT t.id,t.file_key,t.original_name,t.barcode,t.is_demo,c.name,o.id AS order_id
    FROM ticket_inventory t
    JOIN ticket_allocations a ON a.ticket_id=t.id
    JOIN order_items i ON i.id=a.item_id
    JOIN orders o ON o.id=i.order_id
    JOIN ticket_classes c ON c.id=i.class_id
    WHERE o.id=${order.id} AND o.status='CONFIRMED' AND o.is_demo=${demo} AND t.is_demo=${demo}
      AND t.status='SOLD' AND NOT i.email_only AND (i.reserved_pool IS NULL OR i.reserved_pool=t.class_id)
    ORDER BY c.name,t.id LIMIT 101`;
  if (!tickets.length || tickets.length > 100) return unavailable();
  const transfer = new AbortController();
  const signal = AbortSignal.any([
    request.signal,
    transfer.signal,
    AbortSignal.timeout(120_000),
  ]);
  let missing = false;
  const zip = ticketArchive(
    tickets.map((ticket, index) => ({
      filename: archiveTicketName(ticket, index),
      open: async () => {
        const stream = await openTicketPdf(ticket, signal);
        if (!stream) {
          missing = true;
          throw new Error("File tiket tidak tersedia.");
        }
        return stream;
      },
    })),
  );
  const reader = zip.getReader();
  let first: ReadableStreamReadResult<Uint8Array>;
  try {
    // Open the first object before committing a successful download response.
    first = await reader.read();
  } catch {
    transfer.abort();
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    if (missing) return unavailable();
    return NextResponse.json(
      { error: "Penyimpanan tiket sementara tidak tersedia." },
      { status: 503, headers: { ...privateHeaders, "Retry-After": "5" } },
    );
  }
  let initial = true;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const result = initial ? first : await reader.read();
          initial = false;
          if (result.done) {
            reader.releaseLock();
            controller.close();
          } else controller.enqueue(result.value);
        } catch {
          transfer.abort();
          controller.error(
            new Error("Unduhan tiket terputus. Silakan coba lagi."),
          );
          await reader.cancel().catch(() => undefined);
        }
      },
      async cancel(reason) {
        // Abort a pending object read before waiting for the ZIP iterator to stop.
        transfer.abort(reason);
        await reader.cancel(reason).catch(() => undefined);
        reader.releaseLock();
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    headers: downloadHeaders(
      "application/zip",
      `Symphony-of-Faith-${order.id.slice(0, 8)}.zip`,
    ),
  });
}
