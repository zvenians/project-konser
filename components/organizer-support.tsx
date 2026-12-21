import type { Locale } from "@/lib/locale-format";
import { SocialIcon } from "@/components/social-icon";
import {
  organizerSupport,
  organizerSupportMessages,
} from "@/lib/organizer-support";

export function OrganizerSupport({ locale }: { locale: Locale }) {
  const t = organizerSupportMessages[locale];
  return (
    <div lang={locale} className="organizer-support">
      <h3>{t.title}</h3>
      <p>{t.policy}</p>
      <p>
        <a
          href={organizerSupport.whatsappUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="underline underline-offset-4"
        >
          <SocialIcon platform="whatsapp" /> {t.contact}:{" "}
          {organizerSupport.whatsappDisplay}
        </a>
      </p>
    </div>
  );
}
