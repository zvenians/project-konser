import "server-only";
import { db } from "@/lib/db";
import { guestOrderTokenHash } from "@/lib/guest";
import { currentUser } from "@/lib/auth";
import { demoModeEnabled } from "@/lib/demo-config";
import { z } from "zod";

export async function requireGuestOrder(orderId: string) {
  if (!z.uuid().safeParse(orderId).success) return null;
  const [tokenHash, user] = await Promise.all([
    guestOrderTokenHash(),
    currentUser(),
  ]);
  if (!tokenHash && !user) return null;
  const demo = demoModeEnabled();
  const [order] =
    await db()`SELECT id,status,total,buyer_name,buyer_phone,buyer_email,payment_url
    FROM orders WHERE id=${orderId} AND is_demo=${demo}
    AND ((guest_token_hash=${tokenHash} AND guest_access_expires_at>now()
      AND guest_access_revoked_at IS NULL) OR user_id=${user?.id ?? null})`;
  return order ?? null;
}

export async function guestOwnsTicket(orderId: string, ticketId: string) {
  if (
    !z.uuid().safeParse(orderId).success ||
    !z.uuid().safeParse(ticketId).success
  )
    return false;
  const tokenHash = await guestOrderTokenHash();
  if (!tokenHash) return false;
  const demo = demoModeEnabled();
  const [row] = await db()`SELECT 1 FROM orders o
    JOIN order_items i ON i.order_id=o.id
    JOIN ticket_allocations a ON a.item_id=i.id
    JOIN ticket_inventory t ON t.id=a.ticket_id
    WHERE o.id=${orderId} AND o.guest_token_hash=${tokenHash} AND o.status='CONFIRMED'
      AND o.is_demo=${demo} AND t.is_demo=${demo} AND t.status='SOLD'
      AND o.guest_access_expires_at>now() AND o.guest_access_revoked_at IS NULL
      AND a.ticket_id=${ticketId}`;
  return Boolean(row);
}
