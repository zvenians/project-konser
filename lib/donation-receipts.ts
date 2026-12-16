import "server-only";
import { eventOrganizer } from "@/lib/event-content";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { db } from "@/lib/db";
import { newGuestToken, tokenDigest } from "@/lib/guest";

export async function createDonationReceiptToken(donationId: string) {
  const token = newGuestToken();
  await db()`INSERT INTO donation_receipt_tokens(token_hash,donation_id,expires_at)
    VALUES (${tokenDigest(token)},${donationId},now()+interval '7 days')`;
  return token;
}

export type DonationReceipt = {
  id: string;
  amount: string | number;
  verified_at: Date;
  contribution_tier?: string | null;
  locale?: "en" | "id";
};

export async function renderDonationReceipt(donation: DonationReceipt) {
  // Older delivery callers only select the amount and verification date.
  const details =
    donation.contribution_tier === undefined
      ? (
          await db()`SELECT contribution_tier,locale FROM donations WHERE id=${donation.id}
        AND status='VERIFIED' AND is_demo=false`
        )[0]
      : donation;
  const en = details?.locale === "en";
  const title = en ? "Contribution receipt" : "Bukti kontribusi";
  const pdf = await PDFDocument.create();
  pdf.setTitle(title + " | Symphony of Faith");
  pdf.setCreationDate(donation.verified_at);
  pdf.setModificationDate(donation.verified_at);
  const page = pdf.addPage([595, 420]);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const ink = rgb(0.055, 0.14, 0.12);
  page.drawRectangle({ x: 0, y: 360, width: 595, height: 60, color: ink });
  page.drawText("SYMPHONY OF FAITH", {
    x: 38,
    y: 384,
    size: 16,
    font: bold,
    color: rgb(1, 1, 1),
  });
  page.drawText(title, {
    x: 38,
    y: 311,
    size: 32,
    font: bold,
    color: ink,
  });
  const rows = [
    [en ? "Donation number" : "Nomor donasi", donation.id.toUpperCase()],
    [
      "Program",
      details?.contribution_tier ||
        (en ? "General contribution" : "Kontribusi umum"),
    ],
    [
      en ? "Verified amount" : "Jumlah terverifikasi",
      `Rp${Number(donation.amount).toLocaleString("id-ID")}`,
    ],
    [
      en ? "Verified on" : "Waktu verifikasi",
      `${donation.verified_at.toLocaleString(en ? "en-GB" : "id-ID", { timeZone: "Asia/Jakarta" })} WIB`,
    ],
  ];
  for (const [index, [label, value]] of rows.entries()) {
    const y = 266 - index * 36;
    page.drawText(label, { x: 38, y, size: 11, font: regular, color: ink });
    page.drawText(value, { x: 187, y, size: 12, font: bold, color: ink });
  }
  page.drawLine({
    start: { x: 38, y: 128 },
    end: { x: 557, y: 128 },
    thickness: 1,
    color: rgb(0.77, 0.78, 0.73),
  });
  page.drawText(
    en
      ? "Verified by the committee. This receipt grants no concert or livestream access."
      : "Diverifikasi panitia. Bukti ini bukan tiket dan tidak memberikan akses livestream.",
    {
      x: 38,
      y: 104,
      size: 11,
      font: regular,
      color: ink,
    },
  );
  page.drawText(eventOrganizer, {
    x: 38,
    y: 78,
    size: 11,
    font: regular,
    color: ink,
  });
  return Buffer.from(await pdf.save());
}
