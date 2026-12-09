import type { ReactNode } from "react";
import type { Metadata } from "next";
import "./globals.css";
import "./concert.css";
import { getLocale } from "@/lib/i18n";
import { PublicNavigation } from "@/components/public-navigation";
import { demoModeEnabled } from "@/lib/demo-config";
import { PublicChrome } from "@/components/public-chrome";
import { SmoothScroll } from "@/components/smooth-scroll";
import { InterfaceFeedback } from "@/components/interface-feedback";
import { isUatMode } from "@/lib/uat-policy";

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getLocale();
  const title =
    locale === "id"
      ? "Symphony of Faith — Konser Amal Medan 2027"
      : "Symphony of Faith — Charity Concert Medan 2027";
  const description =
    locale === "id"
      ? "7 Februari 2027, 19:00–22:00 WIB di Tiara Convention Hall, Medan. Tiket venue dan livestream resmi."
      : "February 7, 2027, 19:00–22:00 WIB at Tiara Convention Hall, Medan. Official venue and livestream tickets.";
  return {
    metadataBase: new URL(process.env.NEXT_PUBLIC_APP_URL || "https://symphonyoffaith.online"),
    title,
    description,
    openGraph: {
      title,
      description,
      type: "website",
      images: ["/brand/sof-gold-logo.png"],
    },
  };
}

export default async function Layout({ children }: { children: ReactNode }) {
  const locale = await getLocale();
  const demo = demoModeEnabled();
  return (
    <html lang={locale} data-scroll-behavior="smooth">
      <body>
        <PublicChrome>
        <SmoothScroll />
        <InterfaceFeedback locale={locale} />
        {isUatMode() && <aside className="demo-preview-bar" data-uat-preview><strong>UAT · TEST ONLY</strong><span>{locale === "id" ? "Database, PDF, dan QR pengujian terpisah. Jangan melakukan pembayaran nyata. Pesan hanya ke kontak uji resmi." : "Isolated test database, PDFs and QR codes. Do not make real payments. Messages go only to authorized test contacts."}</span></aside>}
        {demo && (
          <div className="demo-preview-bar" data-demo-preview>
            <strong>Demo Preview</strong>
            <span>
              {locale === "id"
                ? "Semua pembayaran, tiket, dan pesan di situs ini adalah simulasi."
                : "All payments, tickets, and messages on this site are simulated."}
            </span>
          </div>
        )}
        <PublicNavigation locale={locale} />
        </PublicChrome>
        {children}
      </body>
    </html>
  );
}
