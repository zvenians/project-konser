import * as giving from "../lib/giving.ts";
import { ticketAvailability } from "../lib/ticket-availability.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { countdown } from "../lib/event.ts";
import { normalizeStreamConfig, playbackAllowed } from "../lib/streaming.ts";
import { settingValue } from "../lib/settings.ts";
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
function load(file, imports, globals = {}) {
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
  new Function("require", "exports", ...Object.keys(globals), code)((name) => {
    if (name === "react/jsx-runtime") return require(name);
    assert.ok(name in imports, `Unexpected import: ${name}`);
    return imports[name];
  }, exports, ...Object.values(globals));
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

test("separate ticket pickers share quantities, inventory limits and one mixed cart", async () => {
  const { tree } = await homepage({ locale: "id", streamAvailable: 2 });
  const [venue, stream] = tree.filter(n => n.type === TicketPicker);
  let cart = {};
  const picker = load("components/ticket-picker.tsx", {
    "./ticket-dialog.module.css": {default:{}},
    react: { useState: value => [value], useRef: () => ({}), useEffect() {} },
    "motion/react": { AnimatePresence: "div", motion: { output: "output", div: "div" } },
    "next/link": { default: "a" },
    "lucide-react": { Minus: "i", Plus: "i", X: "i", ArrowRight: "i", Info: "i" },
    "@/lib/cart": { useCart: () => [cart, update => { cart = update(cart); }] },
    "@/lib/locale-format": { formatRupiah: String },
  });
  const view = section => nodes(picker.TicketPicker(section.props));
  const button = (section, sign) => view(section).find(n =>
    n.props?.["aria-label"] === sign + " " + section.props.options[0].name);
  button(venue, "+").props.onClick();
  button(stream, "+").props.onClick();
  button(stream, "+").props.onClick();
  assert.equal(button(stream, "+").props.disabled, true);
  assert.equal(button(venue, "+").props.disabled, true);
  assert.equal(view(stream).some(n => n.props?.href === "/checkout"), false);
  const total = view(venue).find(n => n.props?.className === "cart-total");
  assert.equal(total.props.children[1].props.children, "6000000");
  button(stream, "−").props.onClick();
  assert.equal(cart[stream.props.options[0].id], 1);
});

test("concert clock uses server time through sleep, offline and reconnect, then cleans up", async () => {
  const start = Date.parse(event.startsAt);
  const end = Date.parse(event.endsAt);
  assert.deepEqual(countdown(start - 86400001).values, [1, 0, 0, 1]);
  assert.deepEqual(countdown(start - 1).values, [0, 0, 0, 1]);
  assert.equal(countdown(start, "bad").phase, "invalid");
  const window = new EventTarget();
  const document = new EventTarget();
  let elapsed = 0, calls = 0, state, effect;
  const { EventCountdown } = load("components/event-countdown.tsx", {
    "@/lib/event": { event, countdown },
    react: {
      useEffect: fn => { effect = fn; },
      useState: initial => [state ?? initial, next => {
        state = typeof next === "function" ? next(state) : next;
      }],
    },
  }, {
    window, document, navigator: { onLine: true },
    Date: { now: () => 0, parse: Date.parse }, performance: { now: () => elapsed },
    fetch: async () => {
      calls++;
      if (calls === 2) throw new Error("offline");
      return Response.json({ now: start - 1000 + elapsed, live: calls >= 3 });
    },
  });
  const render = (locale = "id") => renderToStaticMarkup(EventCountdown({ locale, initialNow: start - 100 * 86400000 }));
  assert.match(render(), /100/);
  assert.match(render("en"), /Seconds/);
  const cleanup = effect();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  try {
    await flush();
    assert.equal(state.now, start - 1000);
    elapsed = 1000;
    window.dispatchEvent(new Event("focus"));
    await flush();
    assert.match(render(), /Konser dijadwalkan mulai/);
    assert.match(render(), /belum tersinkron/);
    window.dispatchEvent(new Event("online"));
    await flush();
    assert.match(render(), /Konser sedang berlangsung/);
    assert.doesNotMatch(render(), /Detik/);
    elapsed += end - start;
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    assert.match(render("en"), /concert has ended/);
  } finally {
    cleanup();
  }
  window.dispatchEvent(new Event("focus"));
  assert.equal(calls, 4);
});

test("event-time returns only DB time and readiness-gated public live status", async () => {
  const instant = new Date(event.startsAt);
  const setting = { provider: "youtube", state: "LIVE", viewerAccess: true, videoId: "abcdefghijk" };
  let ready = false;
  const { GET } = load("app/api/event-time/route.ts", {
    "@/lib/db": { db: () => async () => [{ instant, setting }] },
    "@/lib/event": { event },
    "@/lib/demo-config": { demoModeEnabled: () => false },
    "@/lib/production-readiness": { productionReadiness: async (mode, purpose) => {
      assert.deepEqual([mode, purpose], ["LIVESTREAM", "playback"]);
      return { ready };
    } },
    "@/lib/settings": { settingValue },
    "@/lib/streaming": { normalizeStreamConfig, playbackAllowed },
  });
  for (const [enabled, provider, expected] of [[false,"youtube",false], [true,"youtube",true], [true,"simulation",false]]) {
    ready = enabled;
    setting.provider = provider;
    const response = await GET();
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { now: +instant, live: expected });
  }
});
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
    "@/components/event-countdown": { EventCountdown: "countdown" },
    "@/components/public-navigation": { PublicNavigation: "public-nav" },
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
                : streamingReady,
        };
      },
    },
  });
  return { tree: nodes(await page.default()), checks };
}

test("desktop and mobile navigation follow the hero, with one policy heading", async () => {
  const {PublicNavigation} = load("components/public-navigation.tsx", {
    "next/navigation": {usePathname:()=>"/"}, "next/link":{default:"a"}, "next/image":{default:"img"},
    react:{useState:()=>[true]}, "motion/react":{AnimatePresence:"div",motion:{nav:"nav"}},
  });
  for (const locale of ["id","en"]) {
    for(const [available,streamAvailable,target] of [[0,3,"/#livestream"],[1,1,"/#tickets"],[0,0,null]]) {
      const {tree}=await homepage({locale,available,streamAvailable});
      const nav=tree.find(n=>n.type==="public-nav");
      const links=nodes(PublicNavigation(nav?.props ?? {locale}));
      if(target) assert.equal(links.filter(n=>n.props?.href===target).length,3);
      else assert.ok(!links.some(n=>n.props?.className==="nav-buy" && n.props.href));
      assert.equal(tree.some(n=>n.type==="h3" && /^(Kebijakan|Policies)$/.test(n.props.children)),false);
      assert.ok(tree.some(n=>n.type===OrganizerSupport));
    }
  }
});

test("ticket dialog counts actual PDFs for selected tickets, keeps email access separate", () => {
  for (const locale of ["id","en"]) for(const [mode,pdfUnits] of [["VENUE",1],["LIVESTREAM",2],["LIVESTREAM",undefined]]) {
    const option={id:"sample",name:"Sample",mode,price:100000,capacity:77,available:5,active:true,pdfUnits};
    const picker=load("components/ticket-picker.tsx",{
      react:{useState:v=>[v===null?option:v],useEffect(){},useRef:()=>({})},
      "motion/react":{AnimatePresence:"div",motion:{output:"output",div:"div"}},
      "next/link":{default:"a"}, "lucide-react":{Minus:"i",Plus:"i",X:"i",ArrowRight:"i",Info:"i"},
      "@/lib/cart":{useCart:()=>[{sample:3}]}, "@/lib/locale-format":{formatRupiah:String},
      "./ticket-dialog.module.css": {default:{}},
    });
    const dialog=nodes(picker.TicketPicker({options:[option],locale})).find(n=>n.type==="dialog");
    const text=renderToStaticMarkup(dialog).replace(/<[^>]+>/g," ");
    assert.ok(dialog.props["aria-label"] || dialog.props["aria-labelledby"]);
    if(pdfUnits) {
      assert.match(text,new RegExp(pdfUnits+" PDFs? per (tiket|ticket)"));
      assert.match(text,new RegExp("3 (tiket|tickets).*"+(pdfUnits*3)+" PDFs?"));
    } else assert.doesNotMatch(text,/PDF/);
    if(mode==="VENUE") assert.match(text,/77.*5/);
    else assert.match(text,/kode yang sama|same email and code/);
  }
});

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
      assert.equal(cta.props.href, "#livestream");
      assert.equal(cta.props.children, locale === "id" ? "Beli akses livestream" : "Buy livestream access");
      for (const closed of [{ streamingReady: false }, { streamSaleEnabled: false }, { streamAvailable: 0 }]) {
        const both = await homepage({ locale, ...state, ...closed });
        const button = both.tree.find(n => n.props?.className === "event-cta");
        assert.equal(button.props.disabled, true);
        assert.equal(button.props.href, undefined);
        assert.ok(both.tree.some(n => n.props?.href?.startsWith("/donate?tier=")));
      }
      const pickers = tree.filter((n) => n.type === TicketPicker);
      assert.ok(pickers[0].props.options.every((o) => !o.active));
      assert.ok(pickers[1].props.options.every((o) => o.active));
    }
    const venueOnly = await homepage({ locale, streamingReady: false });
    assert.equal(venueOnly.tree.find(n => n.props?.className === "event-cta").props.href, "#tickets");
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
      assert.ok(JSON.stringify(links.at(-1)).includes(locale === "en" ? "Enter your own amount." : "Isi nominal sendiri."));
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
      [{ streamAvailable: 3, streamingReady: false }, 3, false],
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

test("homepage keeps one mission paragraph, date, countdown and official channels", async () => {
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
    assert.equal(eventContent[locale].about.length, 1);
    assert.match(eventContent[locale].about[0], /Firdaus Sumbul/);
    assert.ok(!tree.some(n => n.props?.className === "event-manifesto"));
    const date = tree.find(n => n.type === "time");
    assert.equal(date.props.dateTime, event.startsAt);
    assert.match(date.props.children, locale === "id" ? /Minggu, 7 Maret 2027/ : /Sunday, March 7, 2027/);
    assert.ok(eventContent[locale].seoDescription.includes(date.props.children));
    assert.equal(tree[tree.indexOf(date)+1].type, "countdown");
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
