import Image from "next/image";
import Link from "next/link";
import { CalendarDays, MapPin, Clock3, ArrowUpRight } from "lucide-react";
import { TicketPicker, type TicketOption } from "@/components/ticket-picker";
import { ShareButton } from "@/components/share-button";
import { EventMotion } from "@/components/event-motion";
import { OrganizerSupport } from "@/components/organizer-support";
import { SocialIcon, type SocialPlatform } from "@/components/social-icon";
import { eventContent } from "@/lib/event-content";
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
    share: "Bagikan",
    about: "Tentang acara",
    details: "Informasi acara",
    ticketInfo:
      "Tiket venue akan terbit setelah pembayaran terverifikasi. Untuk livestream, akses menonton akan terbuka saat siaran diaktifkan.",
    venueInfo: "Lokasi",
    directions: "Buka peta",
    organizer: "Penyelenggara",
    social: "Kanal resmi",
    socialHint: "Ikuti kabar terbaru atau ngobrol langsung dengan panitia.",
    policies: "Kebijakan",
    policyText:
      "Informasi aksesibilitas masih menunggu konfirmasi resmi panitia.",
    donate: "Donasi",
    donateAction: "Pilih kontribusi",
    account: "Claim Ticket",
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
    share: "Share",
    about: "About the event",
    details: "Event information",
    ticketInfo:
      "Venue tickets are issued after payment verification. Livestream tickets grant access when the organizer activates the broadcast.",
    venueInfo: "Location",
    directions: "Open map",
    organizer: "Organizer",
    social: "Official channels",
    socialHint: "Follow the latest updates or contact the committee.",
    policies: "Policies",
    policyText:
      "Accessibility information is awaiting official organizer confirmation.",
    donate: "Donations",
    donateAction: "View donations",
    account: "Claim Ticket",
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
  const content = eventContent[locale];
  const socialChannels: {
    platform: SocialPlatform;
    label: string;
    href: string;
  }[] = [
    { platform: "instagram", label: "Instagram", href: event.instagram },
    { platform: "facebook", label: "Facebook", href: event.facebook },
    { platform: "tiktok", label: "TikTok", href: event.tiktok },
    {
      platform: "whatsapp",
      label: `WhatsApp ${organizerSupport.whatsappDisplay}`,
      href: organizerSupport.whatsappUrl,
    },
  ];
  const classes =
    await db()`SELECT c.id,c.name,c.mode,c.price,c.capacity,c.pdf_class_id,c.pdf_units_per_unit,c.venue_admission,c.purchase_limit,c.sale_enabled,e.streaming_ready,
      count(t.id) FILTER(WHERE t.status='AVAILABLE' AND t.is_demo=${demo})::integer AS inventory_available,
      coalesce((SELECT sum(i.quantity)::integer FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.class_id=c.id AND o.is_demo=${demo} AND o.status IN ('PENDING','PAYMENT_REVIEW','PAYMENT_REJECTED','CONFIRMED')),0) AS stream_reserved
      FROM ticket_classes c JOIN events e ON e.id=c.event_id LEFT JOIN ticket_inventory t ON t.class_id=c.pdf_class_id GROUP BY c.id,e.streaming_ready ORDER BY c.price DESC`;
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
          : row?.purchase_limit == null
            ? null
            : Number(row?.purchase_limit);
      const sharedAvailable = row?.pdf_class_id
        ? Math.floor(
            Number(row.inventory_available ?? 0) /
              Number(row.pdf_units_per_unit || 1),
          )
        : 0;
      const available =
        mode === "LIVESTREAM" && capacity !== null
          ? Math.min(
              sharedAvailable,
              Math.max(0, capacity - Number(row?.stream_reserved ?? 0)),
            )
          : sharedAvailable;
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
          (mode === "VENUE" ||
            (Boolean(row?.streaming_ready) &&
              Boolean(row?.pdf_units_per_unit) &&
              row?.venue_admission !== null)),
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
                  {content.organizer}{" "}
                  <ArrowUpRight aria-hidden="true" size={14} />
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
            <p>{content.headline}</p>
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
                  ? content.contributionDescription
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
              <div className="event-narrative">
                {content.about.map((paragraph) => (
                  <p key={paragraph}>{paragraph}</p>
                ))}
              </div>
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
                <strong>{content.organizer}</strong>
                <h2>{t.social}</h2>
                <p>{t.socialHint}</p>
                <div className="official-socials">
                  {socialChannels.map((social) => (
                    <a
                      href={social.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      key={social.platform}
                      aria-label={`${social.label} Symphony of Faith`}
                    >
                      <SocialIcon platform={social.platform} />
                      <span>{social.label}</span>
                      <ArrowUpRight aria-hidden="true" size={15} />
                    </a>
                  ))}
                </div>
              </section>
              <section>
                <h2>{t.donate}</h2>
                <p>{content.contributionDescription}</p>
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
          <div className="event-footer-identity">
            <span>© 2026 Symphony of Faith</span>
            <span>
              {t.by} {content.organizer}
            </span>
          </div>
          <a href="/claim-ticket">{t.account}</a>
          <nav className="event-footer-socials" aria-label={t.social}>
            {socialChannels.map((social) => (
              <a
                key={social.platform}
                href={social.href}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={social.label}
                title={social.label}
              >
                <SocialIcon platform={social.platform} />
              </a>
            ))}
          </nav>
        </div>
      </footer>
    </>
  );
}
