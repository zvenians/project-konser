import { db } from "@/lib/db";
import { event } from "@/lib/event";
import { demoModeEnabled } from "@/lib/demo-config";
import { productionReadiness } from "@/lib/production-readiness";
import { settingValue } from "@/lib/settings";
import { normalizeStreamConfig, playbackAllowed } from "@/lib/streaming";

export const dynamic = "force-dynamic";

export async function GET() {
  const [row] = await db()`SELECT clock_timestamp() AS instant,
    (SELECT value FROM site_settings WHERE key='stream') AS setting`;
  const now = new Date(row.instant).getTime();
  const demo = demoModeEnabled();
  const config = normalizeStreamConfig(settingValue(row.setting));
  const live =
    now >= Date.parse(event.startsAt) &&
    now < Date.parse(event.endsAt) &&
    playbackAllowed(config, now, demo) &&
    (demo ||
      (config.provider !== "simulation" &&
        (await productionReadiness("LIVESTREAM", "playback")).ready));
  return Response.json(
    { now, live },
    { headers: { "Cache-Control": "no-store" } },
  );
}
