import assert from "node:assert/strict";
import test from "node:test";
import { isolatedModule } from "./helpers/isolated-module.mjs";
import * as catalog from "../lib/event.ts";
import * as content from "../lib/event-content.ts";
import * as availability from "../lib/ticket-availability.ts";
import * as jsx from "react/jsx-runtime";

function find(node, css) {
  if (Array.isArray(node)) return node.map((n) => find(n, css)).find(Boolean);
  if (!node?.props) return;
  if (node.props.className?.split(" ").includes(css)) return node.props;
  return find(node.props.children, css);
}
for (const locale of ["id", "en"])
  test("Sold-out venue still links to open stream, " + locale, async () => {
    const venue = {
      ...catalog.venueClasses[0],
      mode: "VENUE",
      sale_enabled: true,
      pdf_class_id: "pool",
      pdf_units_per_unit: 1,
      venue_admission: true,
      inventory_available: 0,
    };
    const online = {
      ...catalog.livestreamPackages[0],
      mode: "LIVESTREAM",
      sale_enabled: true,
      email_only: true,
    };
    const page = isolatedModule("../app/page.tsx", {
      "react/jsx-runtime": jsx,
      "next/image": {},
      "next/link": {},
      "lucide-react": {},
      "./contribution.css": {},
      "@/components/public-navigation": {},
      ...Object.fromEntries(
        [
          "event-countdown",
          "ticket-picker",
          "share-button",
          "event-motion",
          "organizer-support",
          "social-icon",
        ].map((k) => ["@/components/" + k, {}]),
      ),
      "@/lib/giving-settings": {},
      "@/lib/giving": {},
      "@/lib/event": catalog,
      "@/lib/event-content": content,
      "@/lib/organizer-support": { organizerSupport: {} },
      "@/lib/ticket-availability": availability,
      "@/lib/demo-config": { demoModeEnabled: () => false },
      "@/lib/orders": { expireReservations: async () => {} },
      "@/lib/i18n": {
        getLocale: async () => locale,
        translate: (k, m) => m[k],
      },
      "@/lib/db": { db: () => async () => [venue, online] },
      "@/lib/production-readiness": {
        productionReadiness: async (k) => ({ ready: k !== "DONATION" }),
      },
    });
    const cta = async () => find(await page.default(), "event-cta");
    assert.equal((await cta()).href, "#livestream");
    online.sale_enabled = false;
    assert.equal((await cta()).disabled, true);
    venue.inventory_available = 1;
    assert.equal((await cta()).href, "#tickets");
  });
