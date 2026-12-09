import Image from "next/image";
import Link from "next/link";
import { CalendarDays, MapPin, Clock3, ArrowUpRight } from "lucide-react";
import { TicketPicker, type TicketOption } from "@/components/ticket-picker";
import { ShareButton } from "@/components/share-button";
import { EventMotion } from "@/components/event-motion";
import { OrganizerSupport } from "@/components/organizer-support";
import { organizerSupport } from "@/lib/organizer-support";
import { db } from "@/lib/db";
import {
  contributionTiers,
  event,
  livestreamPackages,
  venueClasses,
} from "@/lib/event";
import { getLocale, formatEventDate, translate } from "@/lib/i18n";
import { demoModeEnabled } from "@/lib/demo-config";
import { expireReservations } from "@/lib/orders";
import { productionReadiness } from "@/lib/production-readiness";

export const dynamic = "force-dynamic";
export const metadata = {
  alternates: { canonical: "/" },
};

const messages = {
  id: {
    by: "Oleh",
    date: "Tanggal",
    time: "Waktu",
    venue: "Lokasi",
    tickets: "Lihat tiket",
    ticketsUnavailable: "Tiket venue belum tersedia",
    ticketsSoldOut: "Tiket venue habis",
    donationsUnavailable: "Kontribusi belum dibuka",
    venueTickets: "Tiket venue",
    venueTicketsText:
      "Pilih kategori tiket dan nikmati konsernya langsung di Tiara Convention Hall.",
    livestreamPackages: "Paket livestream",
    livestreamPackagesText:
      "Nonton dari mana saja lewat akses digital yang disiapkan khusus untuk konser ini.",
    contributionProgram: "Program kontribusi",
    contributionProgramText:
      "Kalau ingin ikut mendukung lebih jauh, pilih kontribusi yang paling sesuai untukmu.",
    share: "Bagikan",
    about: "Tentang acara",
    aboutText:
      "Symphony of Faith adalah konser amal di Medan yang mempertemukan musik, iman, dan kepedulian dalam satu malam yang bermakna.",
    details: "Informasi acara",
    ticketInfo:
      "Tiket venue akan terbit setelah pembayaran terverifikasi. Untuk livestream, akses menonton akan terbuka saat siaran diaktifkan.",
    venueInfo: "Lokasi",
    directions: "Buka peta",
    organizer: "Penyelenggara",
    contact: "Instagram resmi",
    social: "Kanal resmi",
    socialHint: "Ikuti kabar terbaru atau ngobrol langsung dengan panitia.",
    policies: "Kebijakan",
    policyText:
      "Informasi aksesibilitas masih menunggu konfirmasi resmi panitia.",
    donate: "Donasi",
    donateText:
      "Kontribusi diproses terpisah dari tiket agar semuanya tetap jelas dan mudah dilacak.",
    donateAction: "Pilih kontribusi",
    account: "Claim Ticket",
    manifesto: "Satu panggung untuk musik, iman, dan kepedulian.",
    discover: "Jelajahi acara",
  },
  en: {
    by: "By",
    date: "Date",
    time: "Time",
    venue: "Venue",
    tickets: "View tickets",
    ticketsUnavailable: "Venue tickets not available yet",
    ticketsSoldOut: "Venue tickets sold out",
    donationsUnavailable: "Contributions are not open yet",
    venueTickets: "Venue tickets",
    venueTicketsText:
      "Choose your seat for an in-person experience at Tiara Convention Hall.",
    livestreamPackages: "Livestream packages",
    livestreamPackagesText:
      "Join the concert from anywhere with separate digital access.",
    contributionProgram: "Contribution program",
    contributionProgramText:
      "Support the work and ministry through a contribution separate from ticket purchases.",
    share: "Share",
    about: "About the event",
    aboutText:
      "Symphony of Faith is a charity concert in Medan bringing together music, faith, and care. The organizer will publish official information about the charitable program.",
    details: "Event information",
    ticketInfo:
      "Venue tickets are issued after payment verification. Livestream tickets grant access when the organizer activates the broadcast.",
    venueInfo: "Location",
    directions: "Open map",
    organizer: "Organizer",
    contact: "Official Instagram",
    social: "Official channels",
    socialHint: "Follow the latest updates or contact the committee.",
    policies: "Policies",
    policyText:
      "Accessibility information is awaiting official organizer confirmation.",
    donate: "Donations",
    donateText:
      "Donations are recorded separately from ticket purchases and verified before recognition.",
    donateAction: "View donations",
    account: "Claim Ticket",
    manifesto: "One stage for music, faith, and care.",
    discover: "Explore the event",
  },
};

export default async function EventPage() {
  const demo = demoModeEnabled();
  await expireReservations();
  const ready = demo
    ? { VENUE: true, LIVESTREAM: true, DONATION: true }
    : {
        VENUE: (await productionReadiness("VENUE")).ready,
        LIVESTREAM: (await productionReadiness("LIVESTREAM")).ready,
        DONATION: (await productionReadiness("DONATION")).ready,
      };
  const locale = await getLocale();
  const t = translate(locale, messages);
  const classes =
    await db()`SELECT c.id,c.name,c.mode,c.price,c.capacity,c.purchase_limit,c.sale_enabled,e.streaming_ready,
      count(t.id) FILTER(WHERE t.status='AVAILABLE' AND t.is_demo=${demo})::integer AS venue_available,
      coalesce((SELECT sum(i.quantity)::integer FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.class_id=c.id AND o.is_demo=${demo} AND o.status IN ('PENDING','PAYMENT_REVIEW','PAYMENT_REJECTED','CONFIRMED')),0) AS stream_reserved
      FROM ticket_classes c JOIN events e ON e.id=c.event_id LEFT JOIN ticket_inventory t ON t.class_id=c.id GROUP BY c.id,e.streaming_ready ORDER BY c.price DESC`;
  const optionsFor = (
    mode: "VENUE" | "LIVESTREAM",
    catalogue: ReadonlyArray<{
      name: string;
      price: number;
      capacity?: number;
    }>,
  ): TicketOption[] =>
    catalogue.map((item) => {
      const row = classes.find((c) => c.name === item.name && c.mode === mode);
      const capacity =
        mode === "VENUE"
          ? (item.capacity ?? 0)
          : row?.purchase_limit === null
            ? null
            : Number(row?.purchase_limit);
      const available =
        mode === "VENUE"
          ? Number(row?.venue_available ?? 0)
          : capacity === null
            ? 2147483647
            : Math.max(0, capacity - Number(row?.stream_reserved ?? 0));
      return {
        id: String(row?.id ?? ""),
        name: item.name,
        mode,
        price: Number(row?.price ?? item.price),
        capacity,
        available,
        active:
          ready[mode] &&
          Boolean(row?.sale_enabled) &&
          available > 0 &&
          (mode === "VENUE" || Boolean(row?.streaming_ready)),
        soldOut: Boolean(row?.sale_enabled) && available === 0,
      };
    });
  const venueOptions = optionsFor("VENUE", venueClasses);
  const streamOptions = optionsFor("LIVESTREAM", livestreamPackages);
  const venueOpen = venueOptions.some((option) => option.active);
  const venueClosedLabel = venueOptions.every((option) => option.soldOut)
    ? t.ticketsSoldOut
    : t.ticketsUnavailable;
  return (
    <>
      <EventMotion />
      <main className="event-page">
        <div className="event-backdrop" />
        <div className="event-container">
          <div className="event-breadcrumb">
            <Link href="/">Symphony of Faith</Link>
            <span>/</span>
            <span>Medan 2027</span>
          </div>
          <section className="event-hero" aria-labelledby="event-title">
            <div className="event-cover">
              <picture>
                <source
                  media="(max-width: 700px)"
                  srcSet="/brand/church-hero-mobile.webp"
                />
                <Image
                  src="/brand/church-hero-desktop.webp"
                  alt="Perspektif eksterior Gereja Advent Karo"
                  fill
                  priority
                  sizes="(max-width: 700px) calc(100vw - 32px), min(1232px, calc(100vw - 48px))"
                />
              </picture>
            </div>
            <div className="event-identity">
              <span className="event-type">CHARITY CONCERT · MEDAN</span>
              <h1 id="event-title">
                Symphony
                <br />
                of Faith
              </h1>
              <p className="event-byline">
                {t.by}{" "}
                <a
                  href={event.instagram}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Symphony of Faith <ArrowUpRight size={14} />
                </a>
              </p>
              <div className="event-actions">
                {venueOpen ? (
                  <a className="event-cta" href="#tickets">
                    {t.tickets}
                  </a>
                ) : (
                  <button className="event-cta" type="button" disabled>
                    {venueClosedLabel}
                  </button>
                )}
                <ShareButton locale={locale} />
              </div>
            </div>
            <aside className="event-facts" aria-label={t.discover}>
              <div>
                <CalendarDays size={19} />
                <span>
                  <small>{t.date}</small>
                  <strong>{formatEventDate(locale)}</strong>
                </span>
              </div>
              <div>
                <Clock3 size={19} />
                <span>
                  <small>{t.time}</small>
                  <strong>19:00–22:00 WIB</strong>
                </span>
              </div>
              <div>
                <MapPin size={19} />
                <span>
                  <small>{t.venue}</small>
                  <strong>Tiara Convention Hall, Medan</strong>
                </span>
              </div>
            </aside>
          </section>
          <section className="event-manifesto" aria-label={t.discover}>
            <p>{t.manifesto}</p>
            <a href="#tickets">
              <span>{t.discover}</span>
              <ArrowUpRight aria-hidden="true" size={18} />
            </a>
          </section>
          <section id="tickets" className="event-tickets product-section">
            <div className="product-section-intro">
              <p className="eyebrow">01 / {t.venueTickets}</p>
              <h2>{t.venueTickets}</h2>
              <p>{t.venueTicketsText}</p>
            </div>
            <TicketPicker
              options={venueOptions}
              cartOptions={[...venueOptions, ...streamOptions]}
              locale={locale}
            />
          </section>
          <section id="livestream" className="event-tickets product-section">
            <div className="product-section-intro">
              <p className="eyebrow">02 / LIVESTREAM</p>
              <h2>{t.livestreamPackages}</h2>
              <p>{t.livestreamPackagesText}</p>
            </div>
            <TicketPicker
              options={streamOptions}
              cartOptions={[...venueOptions, ...streamOptions]}
              showCart={false}
              locale={locale}
            />
          </section>
          <section id="contributions" className="contribution-section">
            <div className="product-section-intro">
              <p className="eyebrow">03 / {t.donate}</p>
              <h2>{t.contributionProgram}</h2>
              <p>
                {ready.DONATION
                  ? t.contributionProgramText
                  : t.donationsUnavailable}
              </p>
            </div>
            <div className="contribution-tier-grid">
              {contributionTiers.map((tier, index) => {
                const content = (
                  <>
                    <small>{String(index + 1).padStart(2, "0")}</small>
                    <span>
                      <b>{tier.name}</b>
                      <strong>Rp{tier.price.toLocaleString("id-ID")}</strong>
                    </span>
                    {ready.DONATION && (
                      <ArrowUpRight aria-hidden="true" size={20} />
                    )}
                  </>
                );
                return ready.DONATION ? (
                  <Link
                    href={`/donate?tier=${encodeURIComponent(tier.name)}`}
                    className="contribution-tier"
                    key={tier.name}
                  >
                    {content}
                  </Link>
                ) : (
                  <button
                    className="contribution-tier"
                    type="button"
                    disabled
                    key={tier.name}
                  >
                    {content}
                  </button>
                );
              })}
            </div>
            {ready.DONATION ? (
              <Link href="/donate" className="event-cta">
                {t.donateAction}
              </Link>
            ) : (
              <button className="event-cta" type="button" disabled>
                {t.donationsUnavailable}
              </button>
            )}
          </section>
          <div className="event-lower">
            <section id="information" className="event-info">
              <h2>{t.about}</h2>
              <p>{t.aboutText}</p>
              <h3>{t.details}</h3>
              <p>{t.ticketInfo}</p>
              <h3>{t.policies}</h3>
              <OrganizerSupport locale={locale} />
              <p>{t.policyText}</p>
            </section>
            <aside className="event-side-info">
              <section id="venue">
                <h2>{t.venueInfo}</h2>
                <strong>Tiara Convention Hall</strong>
                <p>Medan, Indonesia</p>
                <a
                  href="https://www.google.com/maps/search/?api=1&query=Tiara+Convention+Hall+Medan"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {t.directions} <ArrowUpRight size={15} />
                </a>
              </section>
              <section>
                <p className="eyebrow">{t.organizer}</p>
                <h2>{t.social}</h2>
                <p>{t.socialHint}</p>
                <div className="official-socials">
                  {[
                    { code: "IG", label: "Instagram", href: event.instagram },
                    { code: "FB", label: "Facebook", href: event.facebook },
                    { code: "TT", label: "TikTok", href: event.tiktok },
                    {
                      code: "WA",
                      label: organizerSupport.whatsappDisplay,
                      href: organizerSupport.whatsappUrl,
                    },
                  ].map((social) => (
                    <a
                      href={social.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      key={social.code}
                      aria-label={`${social.label} Symphony of Faith`}
                    >
                      <small>{social.code}</small>
                      <span>{social.label}</span>
                      <ArrowUpRight aria-hidden="true" size={15} />
                    </a>
                  ))}
                </div>
              </section>
              <section>
                <h2>{t.donate}</h2>
                <p>{t.donateText}</p>
                {ready.DONATION ? (
                  <a href="/donate">
                    {t.donateAction} <ArrowUpRight size={15} />
                  </a>
                ) : (
                  <p>{t.donationsUnavailable}</p>
                )}
              </section>
            </aside>
          </div>
        </div>
      </main>
      <footer className="event-footer">
        <div className="event-container">
          <span>© 2026 Symphony of Faith</span>
          <a href="/claim-ticket">{t.account}</a>
          <a href={event.instagram} target="_blank" rel="noopener noreferrer">
            Instagram <ArrowUpRight size={14} />
          </a>
        </div>
      </footer>
    </>
  );
}
