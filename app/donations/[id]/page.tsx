import { notFound } from "next/navigation";
import { StatusRefresh } from "@/components/status-refresh";
import Link from "next/link";
import { z } from "zod";
import { submitDonationProofWithFeedback } from "@/app/actions";
import { paymentProofError } from "@/lib/buyer-access";
import { QrisPayment } from "@/components/qris-payment";
import { isUatMode } from "@/lib/uat-policy";
import { reconcileUatDeliveries } from "@/lib/uat-delivery-reconciliation";
import { currentUser } from "@/lib/auth";
import { guestAccessMatches, orderAccessHash, orderAccessToken } from "@/lib/buyer-order";
import { db } from "@/lib/db";
import { guestDonationTokenHash } from "@/lib/guest";
import { getLocale } from "@/lib/i18n";
import { demoModeEnabled } from "@/lib/demo-config";
import { deliveryStatus } from "@/lib/delivery-labels";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false }, referrer: "same-origin" as const };

export default async function DonationStatus({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ access?: string | string[]; proofError?: string | string[] }> }) {
  const parsed = z.uuid().safeParse((await params).id);
  if (!parsed.success) notFound();
  const demo = demoModeEnabled();
  const accessToken = orderAccessToken((await searchParams).access);
  const [cookieHash, user] = await Promise.all([guestDonationTokenHash(), currentUser()]);
  const tokenHash = orderAccessHash(accessToken);
  const [donation] = await db()`SELECT id,amount,status,created_at,expires_at,expires_at<=now() AS expired,is_demo,anonymous,guest_token_hash,
      (guest_access_expires_at>now() AND guest_access_revoked_at IS NULL) AS guest_access_active
      FROM donations WHERE id=${parsed.data} AND is_demo=${demo}
      AND (((guest_token_hash=${tokenHash} OR guest_token_hash=${cookieHash})
        AND guest_access_expires_at>now() AND guest_access_revoked_at IS NULL)
        OR user_id=${user?.id ?? null})`;
  if (!donation) notFound();
  if (isUatMode()) await reconcileUatDeliveries().catch(() => undefined);
  const trackedToken = guestAccessMatches(donation, tokenHash) ? accessToken : undefined;
  const [submission] = demo ? [] : await db()`SELECT status,rejection_reason,submitted_at FROM payment_submissions WHERE source_type='DONATION' AND source_id=${parsed.data} ORDER BY submitted_at DESC LIMIT 1`;
  const locale = await getLocale();
  const en = locale === "en";
  const proofError = paymentProofError((await searchParams).proofError, en);
  const awaiting = donation.status !== "VERIFIED" && submission?.status === "SUBMITTED";
  const rejected = donation.status === "REJECTED" || submission?.status === "REJECTED";
  const deliveries = !demo && donation.status === "VERIFIED"
    ? await db()`SELECT DISTINCT ON (channel) channel,status FROM delivery_jobs WHERE donation_id=${donation.id} ORDER BY channel,created_at DESC,id DESC`
    : [];
  const watchDelivery = donation.status === "VERIFIED" &&
    (deliveries.length === 0 || deliveries.some((entry) =>
      ["PENDING", "PROCESSING", "SENT"].includes(entry.status)));

  if (!awaiting && donation.status !== "VERIFIED" && donation.expired) return <main className="wrap section"><h1>{en ? "Donation expired" : "Donasi kedaluwarsa"}</h1><Link href="/donate">Donasi</Link></main>;
  return <main className="wrap section donation-payment-page">
    {!demo && (awaiting || donation.status === "VERIFIED") && <StatusRefresh
      locale={locale}
      key={`${donation.id}:${donation.status}:${watchDelivery}`}
      settled={donation.status === "VERIFIED" && !watchDelivery}
    />}
    <Link className="back-link" href="/">← {en ? "Home" : "Beranda"}</Link>
    <p className="eyebrow">SYMPHONY OF FAITH / DONATION</p>
    <h1>{donation.status === "VERIFIED" ? (en ? "Donation verified" : "Donasi terverifikasi") : awaiting ? (en ? "Awaiting committee verification" : "Menunggu Verifikasi Panitia") : (en ? "Complete your donation" : "Selesaikan donasi Anda")}</h1>
    <section className="order-sheet"><div><span>{en ? "Donation number" : "Nomor donasi"}</span><strong>{String(donation.id).slice(0, 8).toUpperCase()}</strong></div><div className="order-total"><span>Total</span><strong>Rp{Number(donation.amount).toLocaleString("id-ID")}</strong></div></section>
    {donation.is_demo ? <div className="payment-status waiting"><strong>SIMULATED DEMONSTRATION DATA</strong></div> : donation.status === "VERIFIED" ? <div className="payment-status success"><a href={`/api/donations/${donation.id}/receipt${trackedToken ? `?access=${encodeURIComponent(trackedToken)}` : ""}`}>{en ? "Download donation receipt (PDF)" : "Unduh bukti donasi (PDF)"}</a><strong>{en ? "Thank you. The committee has verified this donation." : "Terima kasih. Panitia telah memverifikasi donasi ini."}</strong></div> : awaiting ? <div className="payment-status waiting" role="status"><strong>{en ? "Awaiting committee verification" : "Menunggu Verifikasi Panitia"}</strong><p>{en ? "The proof is being matched against the merchant transaction history." : "Bukti sedang dicocokkan dengan riwayat transaksi merchant."}</p></div> : <>
      <QrisPayment amount={Number(donation.amount)} locale={locale} testMode={isUatMode()}/>
      <section className="proof-upload-panel">
        {rejected && <div className="payment-status rejected" role="alert"><strong>{en ? "Proof rejected" : "Bukti ditolak"}</strong><p>{submission?.rejection_reason}</p></div>}
        <h2>{rejected ? (en ? "Upload a new proof" : "Unggah ulang bukti") : (en ? "Submit payment proof" : "Ajukan bukti pembayaran")}</h2>
        <p>{en ? "JPG, PNG, or WebP, maximum 4 MB. The committee also checks the merchant transaction history." : "JPG, PNG, atau WebP, maksimal 4 MB. Panitia juga memeriksa riwayat transaksi merchant."}</p>
        {proofError && <p className="payment-status rejected" role="alert">{proofError}</p>}
        <form action={submitDonationProofWithFeedback}><input type="hidden" name="donationId" value={donation.id}/>{trackedToken && <input type="hidden" name="accessToken" value={trackedToken}/>}<label>{en ? "Payment proof" : "Bukti pembayaran"}<input type="file" name="proof" accept="image/jpeg,image/png,image/webp" required/></label><button type="submit">{en ? "Submit for verification" : "Ajukan verifikasi"}</button></form>
      </section>
    </>}
    {deliveries.length > 0 && <dl className="delivery-state">
      {deliveries.map(({ channel, status }) => <div key={channel}>
        <dt>{channel === "EMAIL" ? "Email" : "WhatsApp"}</dt>
        <dd>{deliveryStatus(String(status), locale)}</dd>
      </div>)}
    </dl>}
    <p className="hint">{en ? "Save this page address to check the status again." : "Simpan alamat halaman ini untuk memeriksa status kembali."}</p>
  </main>;
}
