import { NextResponse } from "next/server";
import { z } from "zod";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { currentClaim, tokenDigest } from "@/lib/guest";
import { guestOwnsTicket } from "@/lib/order-access";
import {
  guestAccessMatches,
  orderAccessHash,
  orderAccessToken,
} from "@/lib/buyer-order";
import { verifyTicketDownloadToken } from "@/lib/download-tokens";
import {
  downloadHeaders,
  openTicketPdf,
  ticketDownloadName,
  type DownloadableTicket,
} from "@/lib/ticket-pdf";

export const runtime = "nodejs";

type Ticket = DownloadableTicket & {
  user_id: string | null;
  buyer_phone: string | null;
  guest_token_hash: string | null;
  guest_access_active: boolean;
};

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const unavailable = () =>
    NextResponse.json(
      { error: "Tiket tidak tersedia." },
      {
        status: 404,
        headers: {
          "Cache-Control": "private, no-store",
          "Referrer-Policy": "no-referrer",
        },
      },
    );
  const parsed = z.uuid().safeParse((await params).id);
  if (!parsed.success) return unavailable();
  const id = parsed.data;
  const demo = demoModeEnabled();
  const [ticket] = await db()<
    Ticket[]
  >`SELECT t.id,t.file_key,t.original_name,t.barcode,t.is_demo,c.name,o.id AS order_id,o.user_id,o.buyer_phone,o.guest_token_hash,
    (o.guest_access_expires_at>now() AND o.guest_access_revoked_at IS NULL) AS guest_access_active
    FROM ticket_inventory t JOIN ticket_allocations a ON a.ticket_id=t.id
    JOIN order_items i ON i.id=a.item_id JOIN orders o ON o.id=i.order_id
    JOIN ticket_classes c ON c.id=i.class_id
    WHERE t.id=${id} AND o.status='CONFIRMED' AND t.status='SOLD' AND t.is_demo=${demo} AND o.is_demo=${demo} AND NOT i.email_only AND (i.reserved_pool IS NULL OR i.reserved_pool=t.class_id)`;
  if (!ticket) return unavailable();

  const url = new URL(request.url);
  const accessHash = orderAccessHash(
    orderAccessToken(url.searchParams.get("access")),
  );
  const signedToken = orderAccessToken(url.searchParams.get("token"));
  const [user, claim, guest, signed] = await Promise.all([
    currentUser(),
    currentClaim("TICKET"),
    guestOwnsTicket(ticket.order_id, id),
    signedToken
      ? verifyTicketDownloadToken(signedToken, ticket.order_id, id)
      : false,
  ]);
  const tracked = guestAccessMatches(ticket, accessHash);
  const claimed =
    claim &&
    ticket.buyer_phone &&
    tokenDigest(ticket.buyer_phone) === claim.destination_hash;
  const owned = user && ticket.user_id === user.id;
  if (!signed && !tracked && !guest && !claimed && !owned) return unavailable();
  let stream;
  try {
    stream = await openTicketPdf(ticket, request.signal);
  } catch {
    return NextResponse.json(
      { error: "Penyimpanan tiket sementara tidak tersedia." },
      {
        status: 503,
        headers: {
          "Cache-Control": "private, no-store",
          "Referrer-Policy": "no-referrer",
          "Retry-After": "5",
        },
      },
    );
  }
  if (!stream) return unavailable();
  return new Response(stream, {
    headers: downloadHeaders("application/pdf", ticketDownloadName(ticket)),
  });
}
