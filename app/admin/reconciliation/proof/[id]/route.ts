import { requireFinance } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { z } from "zod";
export async function GET(
  _: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  await requireFinance();
  const id = z.uuid().safeParse((await params).id);
  const [row] = id.success
    ? await db()`SELECT h.proof,h.mime FROM payment_help_requests h JOIN orders o ON o.id=h.order_id WHERE h.id=${id.data} AND o.is_demo=${demoModeEnabled()}`
    : [];
  return new Response(row ? new Uint8Array(row.proof) : null, {
    status: row ? 200 : 404,
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Type": row?.mime ?? "text/plain",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}
