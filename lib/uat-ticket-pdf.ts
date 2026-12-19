import { schedule } from "./schedule.ts";
import "server-only";
import { PDFDocument, StandardFonts, rgb, degrees } from "pdf-lib";
import QRCode from "qrcode";
import { venueClasses } from "@/lib/event";

export async function createUatPdf({
  id,
  barcode,
  name,
  price,
}: {
  id: string;
  barcode: string;
  name: string;
  price: number;
}) {
  const tier = venueClasses.find(
    (item) => item.name === name && item.price === price,
  );
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      id,
    ) ||
    barcode !== `SOF-UAT:${id}` ||
    !tier
  )
    throw new Error("UAT_PDF_IDENTITY_REFUSED");
  const pdf = await PDFDocument.create();
  // Fixed metadata makes the persisted identity reproduce identical bytes after interruption.
  pdf.setCreationDate(new Date("2026-12-09T00:00:00Z"));
  pdf.setModificationDate(new Date("2026-12-09T00:00:00Z"));
  pdf.setTitle(`Symphony of Faith ${name} UAT - NOT VALID FOR ENTRY`);
  pdf.setSubject("Synthetic acceptance-test ticket. No admission value.");
  pdf.setCreator("Symphony of Faith private UAT refill");
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const page = pdf.addPage([720, 360]);
  page.drawRectangle({
    x: 0,
    y: 0,
    width: 720,
    height: 360,
    color: rgb(0.04, 0.13, 0.11),
  });
  const text = (
    value: string,
    x: number,
    y: number,
    size: number,
    weight = font,
  ) => page.drawText(value, { x, y, size, font: weight, color: rgb(1, 1, 1) });
  text("SYMPHONY OF FAITH", 32, 310, 24, bold);
  text(name, 32, 259, 30, bold);
  text(`Rp ${price.toLocaleString("id-ID")}`, 32, 228, 18);
  text(schedule.date.en+" | "+schedule.time.replace("–","-"), 32, 194, 12);
  text("Tiara Convention Hall, Medan", 32, 173, 12);
  text(`Synthetic UAT ID: ${id}`, 32, 121, 10);
  const qr = await pdf.embedPng(
    await QRCode.toBuffer(barcode, {
      type: "png",
      width: 360,
      margin: 2,
      errorCorrectionLevel: "M",
    }),
  );
  page.drawImage(qr, { x: 520, y: 126, width: 160, height: 160 });
  page.drawText("UAT - NOT VALID FOR ENTRY", {
    x: 65,
    y: 38,
    size: 31,
    font: bold,
    color: rgb(1, 0.34, 0.25),
    rotate: degrees(8),
    opacity: 0.95,
  });
  text("TEST ONLY / BUKAN TIKET MASUK", 32, 18, 11, bold);
  return Buffer.from(await pdf.save());
}
