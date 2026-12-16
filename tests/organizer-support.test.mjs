import * as giving from "../lib/giving.ts";
import { ticketAvailability } from "../lib/ticket-availability.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { eventContent, eventOrganizer } from "../lib/event-content.ts";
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
const { SocialIcon } = load("components/social-icon.tsx", {});
const { OrganizerSupport } = load("components/organizer-support.tsx", {
  "@/components/social-icon": { SocialIcon },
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
  streamAvailable = 1,
  streamMapped = true,
  streamLimit = null,
  streamReserved = 0,
  streamingReady = true,
  streamSaleEnabled = true,
  demo = false,
}) {
  const checks = [];
  const rows = [
    ...venueClasses.map((c) => ({
      ...c,
      id: c.name,
      mode: "VENUE",
      sale_enabled: saleEnabled,
      pdf_class_id: c.name,
      pdf_units_per_unit: 1,
      venue_admission: true,
      inventory_available: available,
    })),
    ...livestreamPackages.map((c) => ({
      ...c,
      id: c.name,
      mode: "LIVESTREAM",
      sale_enabled: streamSaleEnabled,
      streaming_ready: streamingReady,
      pdf_class_id: streamMapped ? "REGULER" : null,
      pdf_units_per_unit: streamMapped ? 1 : null,
      venue_admission: streamMapped ? false : null,
      inventory_available: streamAvailable,
      purchase_limit: streamLimit,
      stream_reserved: streamReserved,
    })),
  ];
  const page = load("app/page.tsx", {
    "./contribution.css": {},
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
    "@/components/social-icon": { SocialIcon },
    "@/lib/event-content": { eventContent },
    "@/lib/organizer-support": { organizerSupport },
    "@/lib/event": {
      event,
      contributionTiers,
      venueClasses,
      livestreamPackages,
    },
    "@/lib/db": { db: () => async () => rows },
    "@/lib/ticket-availability": {ticketAvailability},
    "@/lib/i18n": {
      getLocale: async () => locale,
      formatEventDate: () => "date",
      translate: (l, m) => m[l],
    },
    "@/lib/giving": giving,
    "@/lib/giving-settings": { givingSettings: async () => giving.DEFAULT_GIVING },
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
      const links = open.tree.filter(n => n.props?.href?.startsWith("/donate?tier="));
      assert.deepEqual(links.map(n => n.props.href), [
        ...contributionTiers.map(t => "/donate?tier=" + encodeURIComponent(t.name)),
        "/donate?tier=persembahan-sukacita",
      ]);
      assert.ok(JSON.stringify(links.at(-1)).includes(locale === "en" ? "Any amount" : "Nominal seikhlasnya"));
      if (state.demo) assert.deepEqual(open.checks, []);
    }
  }
});

test("homepage livestream availability is bounded by shared PDF stock and optional sale limit", async () => {
  for (const locale of ["id", "en"]) {
    for (const [state, expected, active] of [
      [{ streamMapped: false, streamAvailable: 77 }, 0, false],
      [{ streamAvailable: 0 }, 0, false],
      [{ streamAvailable: 3 }, 3, true],
      [{ streamAvailable: 3, streamLimit: 10 }, 3, true],
      [{ streamAvailable: 3, streamLimit: 2 }, 2, true],
      [{ streamAvailable: 3, streamLimit: 2, streamReserved: 2 }, 0, false],
      [{ streamAvailable: 3, streamLimit: 2, streamReserved: 5 }, 0, false],
      [{ streamAvailable: 3, streamingReady: false }, 3, true],
      [{ streamAvailable: 3, streamSaleEnabled: false }, 3, false],
    ]) {
      const { tree } = await homepage({ locale, ...state });
      const streams = tree.filter((n) => n.type === TicketPicker)[1].props
        .options;
      assert.ok(streams.every((option) => option.available === expected));
      assert.ok(streams.every((option) => option.active === active));
    }
  }
  const source = readFileSync(
    new URL("../app/page.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /LEFT JOIN ticket_inventory t ON t.class_id=c.pdf_class_id/,
  );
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

test("homepage renders the official narrative in exactly three paragraphs and preserves official channel URLs", async () => {
  assert.deepEqual(eventContent.id.about, [
    "Symphony of Faith merupakan konser rohani yang diselenggarakan sebagai bentuk pelayanan dan ungkapan syukur kepada Tuhan, sekaligus menjadi sarana penggalangan dana untuk mendukung pembangunan Gereja Masehi Advent Hari Ketujuh Jemaat Firdaus Sumbul.",
    "Melalui alunan musik, pujian, dan lagu-lagu rohani, acara ini mengajak setiap orang untuk memuliakan Tuhan serta mengambil bagian dalam mewujudkan pembangunan rumah ibadah yang lebih baik.",
    "Mari menjadi bagian dari Symphony of Faith dan dukung pembangunan Gereja Firdaus Sumbul!",
  ]);
  assert.equal(
    eventContent.id.headline,
    "Bersama dalam pujian, bersatu dalam pelayanan, dan bergandengan tangan membangun rumah Tuhan.",
  );
  assert.equal(event.organizer, eventOrganizer);
  for (const locale of ["id", "en"]) {
    const { tree } = await homepage({ locale });
    const narrative = tree.find(
      (n) => n.props?.className === "event-narrative",
    );
    assert.deepEqual(
      nodes(narrative)
        .filter((n) => n.type === "p")
        .map((n) => n.props.children),
      eventContent[locale].about,
    );
    assert.equal(
      tree.find((n) => n.props?.className === "event-manifesto").props
        .children[0].props.children,
      eventContent[locale].headline,
    );
    for (const platform of ["instagram", "facebook", "tiktok", "whatsapp"]) {
      const icon = SocialIcon({ platform });
      const html = renderToStaticMarkup(icon);
      assert.match(html, /aria-hidden="true"/);
      assert.match(html, /viewBox="0 0 24 24"/);
      assert.ok(icon.props.children.props.d.length > 100);
      const links = tree.filter(
        (n) => n.type === "a" && n.props.href === event[platform],
      );
      assert.ok(
        links.length >= 2,
        `${platform} must appear in official channels and footer`,
      );
      assert.ok(links.every((n) => n.props.rel === "noopener noreferrer"));
    }
  }
});
