import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  organizerSupport,
  organizerSupportMessages,
} from "../lib/organizer-support.ts";
import {
  event,
  contributionTiers,
  venueClasses,
  livestreamPackages,
} from "../lib/event.ts";

const require = createRequire(import.meta.url);
function load(file, imports) {
  const code = ts.transpileModule(
    readFileSync(new URL(`../${file}`, import.meta.url), "utf8"),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
      },
    },
  ).outputText;
  const exports = {};
  new Function("require", "exports", code)((name) => {
    if (name === "react/jsx-runtime") return require(name);
    assert.ok(name in imports, `Unexpected import: ${name}`);
    return imports[name];
  }, exports);
  return exports;
}
const { OrganizerSupport } = load("components/organizer-support.tsx", {
  "@/lib/organizer-support": { organizerSupport, organizerSupportMessages },
});

test("official WhatsApp contact and both refund translations render without a refund form", () => {
  assert.equal(organizerSupport.whatsappInternational, "+6282379219493");
  assert.equal(event.whatsapp, organizerSupport.whatsappUrl);
  for (const locale of ["id", "en"]) {
    const html = renderToStaticMarkup(OrganizerSupport({ locale }));
    assert.ok(html.includes('href="https://wa.me/6282379219493"'));
    assert.ok(html.includes("0823-7921-9493"));
    assert.ok(html.includes(`lang="${locale}"`));
    assert.ok(html.includes('rel="noopener noreferrer"'));
    assert.ok(html.includes(organizerSupportMessages[locale].policy));
    assert.doesNotMatch(html, /<form|<button|<input/);
  }
  assert.match(
    organizerSupportMessages.id.policy,
    /ditangani langsung oleh panitia/,
  );
  assert.match(
    organizerSupportMessages.id.policy,
    /Keputusan ada pada panitia/,
  );
  assert.match(
    organizerSupportMessages.id.policy,
    /tidak menjamin persetujuan/,
  );
  assert.match(
    organizerSupportMessages.en.policy,
    /handled directly by the organizer/,
  );
  assert.match(
    organizerSupportMessages.en.policy,
    /organizer makes the decision/,
  );
  assert.match(
    organizerSupportMessages.en.policy,
    /does not guarantee approval/,
  );
});

function nodes(node) {
  if (!node || typeof node !== "object") return [];
  return [node, ...[node.props?.children].flat(Infinity).flatMap(nodes)];
}
const TicketPicker = () => null;
async function homepage({
  locale,
  venueReady = true,
  donationReady = true,
  saleEnabled = true,
  available = 1,
  demo = false,
}) {
  const checks = [];
  const rows = [
    ...venueClasses.map((c) => ({
      ...c,
      id: c.name,
      mode: "VENUE",
      sale_enabled: saleEnabled,
      venue_available: available,
    })),
    ...livestreamPackages.map((c) => ({
      ...c,
      id: c.name,
      mode: "LIVESTREAM",
      sale_enabled: true,
      streaming_ready: true,
      purchase_limit: null,
    })),
  ];
  const page = load("app/page.tsx", {
    "next/image": { default: "img" },
    "next/link": { default: "a" },
    "lucide-react": {
      CalendarDays: "i",
      MapPin: "i",
      Clock3: "i",
      ArrowUpRight: "i",
    },
    "@/components/ticket-picker": { TicketPicker },
    "@/components/share-button": { ShareButton: "span" },
    "@/components/event-motion": { EventMotion: "span" },
    "@/components/organizer-support": { OrganizerSupport },
    "@/lib/organizer-support": { organizerSupport },
    "@/lib/event": {
      event,
      contributionTiers,
      venueClasses,
      livestreamPackages,
    },
    "@/lib/db": { db: () => async () => rows },
    "@/lib/i18n": {
      getLocale: async () => locale,
      formatEventDate: () => "date",
      translate: (l, m) => m[l],
    },
    "@/lib/demo-config": { demoModeEnabled: () => demo },
    "@/lib/orders": { expireReservations: async () => {} },
    "@/lib/production-readiness": {
      productionReadiness: async (mode) => {
        checks.push(mode);
        return {
          ready:
            mode === "VENUE"
              ? venueReady
              : mode === "DONATION"
                ? donationReady
                : true,
        };
      },
    },
  });
  return { tree: nodes(await page.default()), checks };
}

test("homepage venue CTA follows readiness, sale switch and stock while livestream stays independent", async () => {
  for (const locale of ["id", "en"]) {
    for (const state of [
      { venueReady: false },
      { saleEnabled: false },
      { available: 0 },
    ]) {
      const { tree } = await homepage({ locale, ...state });
      const actions = tree.find((n) => n.props?.className === "event-actions");
      const cta = nodes(actions).find(
        (n) => n.props?.className === "event-cta",
      );
      assert.equal(cta.type, "button");
      assert.equal(cta.props.disabled, true);
      assert.equal(cta.props.href, undefined);
      assert.match(
        cta.props.children,
        state.available === 0
          ? /habis|sold out/
          : /belum tersedia|not available yet/,
      );
      const pickers = tree.filter((n) => n.type === TicketPicker);
      assert.ok(pickers[0].props.options.every((o) => !o.active));
      assert.ok(pickers[1].props.options.every((o) => o.active));
    }
    const { tree } = await homepage({ locale });
    const actions = tree.find((n) => n.props?.className === "event-actions");
    assert.ok(
      nodes(actions).some((n) => n.type === "a" && n.props.href === "#tickets"),
    );
  }
});

test("closed donations have no purchase links; ready and demo donations retain links", async () => {
  for (const locale of ["id", "en"]) {
    const closed = await homepage({ locale, donationReady: false });
    assert.ok(closed.checks.includes("DONATION"));
    assert.equal(
      closed.tree.some((n) => n.props?.href?.startsWith("/donate")),
      false,
    );
    const tiers = closed.tree.filter(
      (n) => n.props?.className === "contribution-tier",
    );
    assert.equal(tiers.length, contributionTiers.length);
    assert.ok(tiers.every((n) => n.type === "button" && n.props.disabled));
    for (const state of [
      {},
      { demo: true, donationReady: false, venueReady: false },
    ]) {
      const open = await homepage({ locale, ...state });
      assert.ok(
        open.tree.some((n) => n.props?.href?.startsWith("/donate?tier=")),
      );
      if (state.demo) assert.deepEqual(open.checks, []);
    }
  }
});

test("home and checkout include shared support; accessibility remains a separate pending topic", async () => {
  for (const locale of ["id", "en"]) {
    const { tree } = await homepage({ locale });
    assert.ok(
      tree.some(
        (n) => n.type === OrganizerSupport && n.props.locale === locale,
      ),
    );
    assert.ok(
      tree.some(
        (n) =>
          n.type === "p" &&
          /aksesibilitas|Accessibility/.test(n.props.children),
      ),
    );
  }
  const checkout = readFileSync(
    new URL("../app/checkout/page.tsx", import.meta.url),
    "utf8",
  );
  assert.match(checkout, /<OrganizerSupport locale=\{locale\}/);
});
