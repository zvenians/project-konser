import { organizerSupport } from "@/lib/organizer-support";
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
  if (!link) {
    const en = request.cookies.get("sof_locale")?.value === "en";
    const title = en ? "This link is unavailable" : "Tautan tidak bisa dibuka";
    const detail = en
      ? "Use the latest email. If you have already paid, do not pay again."
      : "Buka tautan di email terbaru. Kalau sudah transfer, jangan bayar lagi.";
    return new Response(
      `<!doctype html><html lang="${en ? "en" : "id"}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><main style="max-width:34rem;margin:12vh auto;padding:1rem;font:1rem/1.6 system-ui"><h1>${title}</h1><p>${detail}</p><a href="${organizerSupport.whatsappUrl}" rel="noreferrer">${en ? "Contact the organizers" : "Hubungi panitia"}</a></main></html>`,
      { status: 404, headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } },
    );
  }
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
