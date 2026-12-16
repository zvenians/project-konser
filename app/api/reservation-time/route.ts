import { db } from "@/lib/db";
export const dynamic = "force-dynamic";
export async function GET() {
  const [clock] = await db()`SELECT clock_timestamp() AS instant`;
  return Response.json(new Date(clock.instant).getTime(), {
    headers: { "Cache-Control": "no-store" },
  });
}
