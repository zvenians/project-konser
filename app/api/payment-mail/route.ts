import { NextRequest, NextResponse } from "next/server";
import { resolvePaymentLink } from "@/lib/payment-mail-links";
import { tokenDigest } from "@/lib/guest";

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams.getAll("token");
  const token = params.length === 1 ? params[0] : "";
  const link = await resolvePaymentLink(token);
  const headers = {
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
  };
  if (!link) return new Response(null, { status: 404, headers });
  const name = link.order_id ? "sof_guest_order" : "sof_guest_donation";
  const path = link.order_id
    ? "/orders/" + link.order_id
    : "/donations/" + link.donation_id;
  const response = new NextResponse(null, {
    status: 303,
    headers: { ...headers, Location: path },
  });
  if (tokenDigest(request.cookies.get(name)?.value ?? "") !== link.guest_hash)
    response.cookies.set(name, token, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: 7 * 86400,
    });
  return response;
}
