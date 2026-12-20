import { schedule } from "@/lib/schedule";
import { requestClaim, verifyClaim } from "@/lib/claim-actions";
import { currentClaim } from "@/lib/guest";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { getLocale, translate } from "@/lib/i18n";
import { claimCopy } from "@/lib/claim-copy";

export const metadata = { robots: { index: false, follow: false } };

export default async function ClaimTicketPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const query = await searchParams;
  const locale = await getLocale();
  const en = locale === "en";
  const t = translate(locale, claimCopy);
  const otp = query.otp === "1";
  const claim = await currentClaim("TICKET");
  const tickets = claim
    ? await db()`SELECT t.id,c.name,t.barcode FROM ticket_inventory t JOIN ticket_allocations a ON a.ticket_id=t.id JOIN order_items i ON i.id=a.item_id JOIN orders o ON o.id=i.order_id JOIN ticket_classes c ON c.id=i.class_id WHERE encode(sha256(convert_to(o.buyer_phone,'UTF8')),'hex')=${claim.destination_hash} AND o.status='CONFIRMED' AND o.is_demo=${demoModeEnabled()} AND t.status='SOLD' AND t.is_demo=${demoModeEnabled()} ORDER BY c.name,t.id`
    : [];
  return (
    <main className="claim-page event-container">
      <p className="eyebrow">{t.eyebrow}</p>
      <h1>{t.title}</h1>
      <p>{t.introduction}</p>
      {query.sent && <p className="claim-notice">{t.sent}</p>}
      {query.invalid === "1" && (
        <p role="alert" className="checkout-warning">
          {t.invalid}
        </p>
      )}
      {query.cooldown && <p className="checkout-warning">{t.cooldown}</p>}
      {claim ? (
        <section className="claimed-tickets">
          <p>
            {schedule.date[en ? "en" : "id"]} · {schedule.time}.{" "}
            {en
              ? "Show your original QR at check-in, even if the PDF shows the old date."
              : "Tunjukkan QR asli saat masuk, meski PDF masih mencantumkan tanggal lama."}
          </p>
          <h2>{t.verified}</h2>
          {tickets.length ? (
            tickets.map((ticket) => (
              <a key={ticket.id} href={`/api/tickets/${ticket.id}`}>
                {ticket.name}
                <small>{ticket.barcode}</small>
                <span>{t.download}</span>
              </a>
            ))
          ) : (
            <p>{t.empty}</p>
          )}
        </section>
      ) : otp ? (
        <form action={verifyClaim} className="claim-form">
          <input type="hidden" name="channel" value="WHATSAPP" />
          <input type="hidden" name="scope" value="TICKET" />
          <label>
            {t.phone}
            <input name="destination" type="tel" autoComplete="tel" required />
          </label>
          <label>
            {t.code}
            <input
              name="code"
              inputMode="numeric"
              pattern="[0-9]{6}"
              maxLength={6}
              required
            />
          </label>
          <button>{t.verify}</button>
        </form>
      ) : (
        <div className="claim-methods">
          <form action={requestClaim} className="claim-form">
            <input type="hidden" name="channel" value="WHATSAPP" />
            <input type="hidden" name="scope" value="TICKET" />
            <label>
              {t.phone}
              <input name="destination" type="tel" required />
            </label>
            <button>{t.sendOtp}</button>
          </form>
          <form action={requestClaim} className="claim-form">
            <input type="hidden" name="channel" value="EMAIL" />
            <input type="hidden" name="scope" value="TICKET" />
            <label>
              {t.email}
              <input name="destination" type="email" required />
            </label>
            <button>{t.resend}</button>
            <small>{t.privacy}</small>
          </form>
        </div>
      )}
    </main>
  );
}
