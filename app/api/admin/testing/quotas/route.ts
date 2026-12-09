import { requireUatAdmin } from "@/lib/uat-refill";

export async function GET() {
  try {
    await requireUatAdmin();
  } catch {
    return Response.json({ error: "FORBIDDEN" }, { status: 403 });
  }
  try {
    if (!process.env.UAT_DELIVERY_SECRET) throw new Error("QUOTA_UNAVAILABLE");
    const response = await fetch(
      "https://symphonyoffaith.online/api/uat/delivery?quota=1",
      {
        headers: { authorization: `Bearer ${process.env.UAT_DELIVERY_SECRET}` },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) throw new Error("QUOTA_UNAVAILABLE");
    return Response.json(await response.json(), {
      headers: { "cache-control": "private, no-store" },
    });
  } catch {
    return Response.json({ error: "QUOTA_UNAVAILABLE" }, { status: 503 });
  }
}
