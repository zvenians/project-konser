import { DonationPayment } from "@/components/donation-payment";
import { CUSTOM_NAME, CUSTOM_SLUG } from "@/lib/giving";
import { notFound, redirect, RedirectType } from "next/navigation";
import { StatusRefresh } from "@/components/status-refresh";
import Link from "next/link";
import { z } from "zod";
import { submitDonationProofWithFeedback } from "@/app/actions";
import { paymentProofError } from "@/lib/buyer-access";
import { QrisPayment } from "@/components/qris-payment";
import { isUatMode } from "@/lib/uat-policy";
import { reconcileUatDeliveries } from "@/lib/uat-delivery-reconciliation";
import { currentUser } from "@/lib/auth";
import {
  guestAccessMatches,
  orderAccessHash,
  orderAccessToken,
} from "@/lib/buyer-order";
import { db } from "@/lib/db";
import { guestDonationTokenHash, setGuestDonationToken } from "@/lib/guest";
import { getLocale } from "@/lib/i18n";
import { demoModeEnabled } from "@/lib/demo-config";
import { deliveryStatus } from "@/lib/delivery-labels";

export const dynamic = "force-dynamic";
export const metadata = {
  robots: { index: false, follow: false },
  referrer: "same-origin" as const,
};

export default async function DonationStatus({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    access?: string | string[];
    proofError?: string | string[];
  }>;
}) {
  const parsed = z.uuid().safeParse((await params).id);
  if (!parsed.success) notFound();
  const demo = demoModeEnabled();
  const accessToken = orderAccessToken((await searchParams).access);
  const [cookieHash, user] = await Promise.all([
    guestDonationTokenHash(),
    currentUser(),
  ]);
  const tokenHash = orderAccessHash(accessToken);
  const [donation] =
    await db()`SELECT id,user_id,excluded_at,verified_at,amount,contribution_tier,status,created_at,expires_at,clock_timestamp() server_now,(SELECT left(p.id::text,8) FROM payment_exceptions p WHERE p.source_type='DONATION' AND p.source_id=donations.id ORDER BY (status='OPEN') DESC,created_at DESC LIMIT 1) help_ref,(SELECT status FROM payment_exceptions p WHERE p.source_type='DONATION' AND p.source_id=donations.id ORDER BY (status='OPEN') DESC,created_at DESC LIMIT 1) help_status,expires_at<=now() AS expired,is_demo,anonymous,guest_token_hash,
      (guest_access_expires_at>now() AND guest_access_revoked_at IS NULL) AS guest_access_active
      FROM donations WHERE id=${parsed.data} AND is_demo=${demo}
      AND (((guest_token_hash=${tokenHash} OR guest_token_hash=${cookieHash})
        AND guest_access_expires_at>now() AND guest_access_revoked_at IS NULL)
        OR user_id=${user?.id ?? null})`;
  if (!donation) notFound();
  if (isUatMode()) await reconcileUatDeliveries().catch(() => undefined);
  const locale = await getLocale();
  const en = locale === "en";
  if ((await searchParams).access !== undefined) {
    const id = parsed.data;
    const path = "/donations/" + id;
    if (
      !accessToken ||
      !guestAccessMatches(donation, tokenHash) ||
      cookieHash === tokenHash ||
      user?.id === donation.user_id
    )
      redirect(path, RedirectType.replace);
    async function openPrivateDonation() {
      "use server";
      if (!accessToken) notFound();
      const [valid] =
        await db()`SELECT id FROM donations WHERE id=${id} AND is_demo=${demoModeEnabled()} AND guest_token_hash=${orderAccessHash(accessToken)} AND guest_access_revoked_at IS NULL AND guest_access_expires_at>clock_timestamp()`;
      if (valid) await setGuestDonationToken(accessToken);
      redirect(path, RedirectType.replace);
    }
    return (
      <main className="wrap section">
        <form action={openPrivateDonation}>
          <button>
            {en ? "Open private donation" : "Buka donasi pribadi"}
          </button>
        </form>
      </main>
    );
  }
  if (donation.excluded_at)
    return (
      <main className="wrap section">
        <h1>
          {en ? "Receipt unavailable" : "Bukti kontribusi tidak tersedia"}
        </h1>
        <p>
          {en
            ? "Contact the committee for details. Do not pay again."
            : "Hubungi panitia untuk informasi lebih lanjut. Jangan bayar lagi."}
        </p>
      </main>
    );
  const [submission] = demo
    ? []
    : await db()`SELECT status,rejection_reason,submitted_at,count(*) FILTER(WHERE status='REJECTED') OVER() AS rejections FROM payment_submissions WHERE source_type='DONATION' AND source_id=${parsed.data} ORDER BY submitted_at DESC,id DESC LIMIT 1`;
  const proofError = paymentProofError((await searchParams).proofError, en);
  const awaiting =
    donation.status !== "VERIFIED" && submission?.status === "SUBMITTED";
  const rejected =
    donation.status === "REJECTED" || submission?.status === "REJECTED";
  const deliveries =
    !demo && donation.status === "VERIFIED"
      ? await db()`SELECT DISTINCT ON (channel) channel,status FROM delivery_jobs WHERE donation_id=${donation.id} AND kind='DONATION_FULFILLMENT' ORDER BY channel,created_at DESC,id DESC`
      : [];
  const watchDelivery =
    donation.status === "VERIFIED" &&
    (deliveries.length === 0 ||
      deliveries.some((entry) =>
        ["PENDING", "PROCESSING", "SENT"].includes(entry.status),
      ));

  const amount = `Rp${Number(donation.amount).toLocaleString("id-ID")}`;
  const custom = donation.contribution_tier === CUSTOM_NAME;
  const tier = custom ? CUSTOM_SLUG : donation.contribution_tier;
  const again = tier ? `/donate?tier=${encodeURIComponent(tier)}` : "/donate";
  const repeat = (
    <Link href={again}>
      {en ? "Contribute again" : "Ikut berkontribusi lagi"}
    </Link>
  );
  const ended = donation.expired || donation.status === "EXPIRED";
  return (
    <main className="wrap section donation-payment-page">
      {!demo && (awaiting || donation.status === "VERIFIED") && (
        <StatusRefresh
          locale={locale}
          key={`${donation.id}:${donation.status}:${watchDelivery}`}
          settled={donation.status === "VERIFIED" && !watchDelivery}
        />
      )}
      <Link className="back-link" href="/">
        ← {en ? "Home" : "Beranda"}
      </Link>
      <p className="eyebrow">
        SYMPHONY OF FAITH / {en ? "DONATION" : "DONASI"}
      </p>
      <h1>
        {donation.status === "VERIFIED"
          ? custom && !demo
            ? en
              ? "Thank you for your gift!"
              : "Terima kasih atas persembahanmu!"
            : en
              ? "Donation verified"
              : "Donasi terverifikasi"
          : awaiting
            ? en
              ? "Awaiting committee verification"
              : "Menunggu Verifikasi Panitia"
            : ended
              ? en
                ? "Donation expired"
                : "Donasi kedaluwarsa"
              : rejected
                ? en
                  ? "Check your proof"
                  : "Periksa bukti pembayaran"
                : en
                  ? "Complete your donation"
                  : "Selesaikan donasi Anda"}
      </h1>
      <section className="order-sheet">
        <div>
          <span>{en ? "Donation number" : "Nomor donasi"}</span>
          <strong>{String(donation.id).slice(0, 8).toUpperCase()}</strong>
        </div>
        {donation.contribution_tier && (
          <div>
            <span>Program</span>
            <strong>{donation.contribution_tier}</strong>
          </div>
        )}
        <div className="order-total">
          <span>Total</span>
          <strong>{amount}</strong>
        </div>
      </section>
      {donation.is_demo ? (
        <div className="payment-status waiting">
          <strong>{en ? "Simulated donation" : "Donasi simulasi"}</strong>
          <p>{repeat}</p>
        </div>
      ) : donation.status === "VERIFIED" ? (
        <div className="payment-status success">
          <strong>
            {en
              ? `The committee has confirmed your contribution of ${amount}.`
              : `Kontribusi kamu sebesar ${amount} sudah dikonfirmasi oleh panitia.`}
          </strong>
          {custom && (
            <p>
              {en
                ? "Each gift brings us closer to building our church and serving our community. May it be a blessing."
                : "Setiap pemberian membawa kami selangkah lebih dekat dalam pembangunan dan pelayanan. Semoga menjadi berkat."}
            </p>
          )}
          {!demo && donation.verified_at && (
            <a href={`/api/donations/${donation.id}/receipt`}>
              {en
                ? "Download contribution receipt (PDF)"
                : "Unduh bukti kontribusi (PDF)"}
            </a>
          )}
          <p>{repeat}</p>
        </div>
      ) : awaiting ? (
        <div className="payment-status waiting" role="status">
          <strong>
            {en
              ? "Awaiting committee verification"
              : "Menunggu Verifikasi Panitia"}
          </strong>
          <p>
            {en
              ? "The proof is being matched against the merchant transaction history."
              : "Bukti sedang dicocokkan dengan riwayat transaksi merchant."}
          </p>
        </div>
      ) : (
        <>
          {rejected && (
            <div className="payment-status rejected" role="alert">
              <strong>{en ? "Proof rejected" : "Bukti ditolak"}</strong>
              <p>{submission?.rejection_reason}</p>
              <p>{en ? "Do not pay again." : "Jangan transfer lagi."}</p>
            </div>
          )}
          <DonationPayment
            id={donation.id}
            en={en}
            deadline={new Date(donation.expires_at).toISOString()}
            now={new Date(donation.server_now).toISOString()}
            closed={
              !!ended || (rejected && Number(submission?.rejections) >= 3)
            }
            help={donation.help_status}
            number={donation.help_ref}
            again={ended && !rejected ? again : undefined}
          >
            {!rejected && !donation.help_status && (
              <QrisPayment
                amount={Number(donation.amount)}
                locale={locale}
                testMode={isUatMode()}
              />
            )}
            <section className="proof-upload-panel">
              <h2>
                {rejected
                  ? en
                    ? "Upload a new proof"
                    : "Unggah ulang bukti"
                  : en
                    ? "Submit payment proof"
                    : "Ajukan bukti pembayaran"}
              </h2>
              <p>
                {en
                  ? "JPG, PNG, or WebP, maximum 4 MB. The committee also checks the merchant transaction history."
                  : "JPG, PNG, atau WebP, maksimal 4 MB. Panitia juga memeriksa riwayat transaksi merchant."}
              </p>
              {proofError && (
                <p className="payment-status rejected" role="alert">
                  {proofError}
                </p>
              )}
              <form action={submitDonationProofWithFeedback}>
                <input type="hidden" name="locale" value={locale} />
                <input type="hidden" name="donationId" value={donation.id} />
                <label>
                  {en ? "Payment proof" : "Bukti pembayaran"}
                  <input
                    type="file"
                    name="proof"
                    accept="image/jpeg,image/png,image/webp"
                    required
                  />
                </label>
                <button type="submit">
                  {en ? "Submit for verification" : "Ajukan verifikasi"}
                </button>
              </form>
            </section>
          </DonationPayment>
        </>
      )}
      {deliveries.length > 0 && (
        <dl className="delivery-state">
          {deliveries.map(({ channel, status }) => (
            <div key={channel}>
              <dt>{channel === "EMAIL" ? "Email" : "WhatsApp"}</dt>
              <dd>{deliveryStatus(String(status), locale)}</dd>
            </div>
          ))}
        </dl>
      )}
      <p className="hint">
        {en
          ? "Save this page address to check the status again."
          : "Simpan alamat halaman ini untuk memeriksa status kembali."}
      </p>
    </main>
  );
}
