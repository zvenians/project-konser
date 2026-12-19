import { z } from "zod";
import { currentUser } from "@/lib/auth";
import { orderAccessHash, orderAccessToken } from "@/lib/buyer-order";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { renderDonationReceipt, type DonationReceipt } from "@/lib/donation-receipts";
import { guestDonationTokenHash, tokenDigest } from "@/lib/guest";

const noStore = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = z.uuid().safeParse((await params).id);
  if (!id.success || demoModeEnabled()) return new Response(null, { status: 404, headers: noStore });
  const query = new URL(request.url).searchParams;
  const access = query.get("access");
  const delivery = query.get("token");
  const valid = (value: string | null): value is string => Boolean(value && /^[A-Za-z0-9_-]{43}$/.test(value));
  const guestHash = orderAccessHash(orderAccessToken(access));
  const [cookieHash, user] = await Promise.all([
    delivery ? null : guestDonationTokenHash(), currentUser(),
  ]);
  const deliveryHash = valid(delivery) ? tokenDigest(delivery) : null;
  const eligible = () => db()<DonationReceipt[]>`SELECT d.id,d.amount,d.verified_at,d.contribution_tier,d.locale FROM donations d
    WHERE d.id=${id.data} AND d.status='VERIFIED' AND d.excluded_at IS NULL AND d.verified_at IS NOT NULL AND d.is_demo=false
    AND (((d.guest_token_hash=${guestHash} OR d.guest_token_hash=${cookieHash})
      AND d.guest_access_expires_at>now() AND d.guest_access_revoked_at IS NULL)
      OR d.user_id=${user?.id ?? null} OR EXISTS (
      SELECT 1 FROM donation_receipt_tokens t WHERE t.donation_id=d.id
      AND t.token_hash=${deliveryHash} AND t.expires_at>now()
    ))`;
  const [donation]=await eligible();
  if (!donation) return new Response(null, { status: 404, headers: noStore });
  const bytes = await renderDonationReceipt(donation);
  // Rendering can overlap a correction, guest revocation or token expiry.
  if (!(await eligible()).length) return new Response(null, { status: 404, headers: noStore });
  return new Response(Uint8Array.from(bytes), { headers: {
    ...noStore,
    "Content-Type": "application/pdf",
    "Content-Disposition": `attachment; filename="SOF-Donasi-${id.data.slice(0,8).toUpperCase()}.pdf"`,
  } });
}
