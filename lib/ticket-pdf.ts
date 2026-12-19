import { schedule } from "./schedule.ts";
import "server-only";
import { openPrivateObject } from "@/lib/private-storage";
import { PDFDocument, StandardFonts, degrees, rgb } from "pdf-lib";
import QRCode from "qrcode";
import { demoTicketTitle } from "@/lib/demo-ticket";

export type DownloadableTicket = {
  id: string;
  order_id: string;
  name: string;
  barcode: string;
  file_key: string | null;
  original_name: string | null;
  is_demo: boolean;
};

async function createDemoTicket(ticket: {
  id: string;
  name: string;
  barcode: string;
  order_id: string;
}) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(demoTicketTitle(ticket.name));
  const page = pdf.addPage([720, 360]);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawRectangle({
    x: 0,
    y: 0,
    width: 720,
    height: 360,
    color: rgb(0.055, 0.14, 0.12),
  });
  page.drawRectangle({
    x: 18,
    y: 18,
    width: 684,
    height: 324,
    borderColor: rgb(0.93, 0.62, 0.08),
    borderWidth: 2,
  });
  page.drawText("SYMPHONY OF FAITH", {
    x: 42,
    y: 302,
    size: 25,
    font: bold,
    color: rgb(0.96, 0.74, 0.18),
  });
  page.drawText(ticket.name.toUpperCase(), {
    x: 42,
    y: 246,
    size: 34,
    font: bold,
    color: rgb(1, 1, 1),
  });
  page.drawText(schedule.date.en + " · " + schedule.time, {
    x: 42,
    y: 210,
    size: 13,
    font: regular,
    color: rgb(0.88, 0.91, 0.89),
  });
  page.drawText("Tiara Convention Hall, Medan", {
    x: 42,
    y: 187,
    size: 13,
    font: regular,
    color: rgb(0.88, 0.91, 0.89),
  });
  page.drawText(`Ticket ID  ${ticket.id}`, {
    x: 42,
    y: 125,
    size: 10,
    font: regular,
    color: rgb(0.74, 0.8, 0.77),
  });
  page.drawText(`Order  ${ticket.order_id}`, {
    x: 42,
    y: 105,
    size: 10,
    font: regular,
    color: rgb(0.74, 0.8, 0.77),
  });
  const qrData = await QRCode.toDataURL(ticket.barcode, {
    margin: 1,
    width: 420,
  });
  const qr = await pdf.embedPng(qrData);
  page.drawImage(qr, { x: 520, y: 76, width: 145, height: 145 });
  page.drawText("DEMO TICKET — NOT VALID FOR ENTRY", {
    x: 108,
    y: 52,
    size: 22,
    font: bold,
    color: rgb(0.94, 0.24, 0.18),
    rotate: degrees(8),
    opacity: 0.88,
  });
  return pdf.save();
}

export async function openTicketPdf(
  ticket: DownloadableTicket,
  signal?: AbortSignal,
) {
  if (ticket.is_demo) {
    const bytes = await createDemoTicket(ticket);
    return new Blob([Uint8Array.from(bytes)], {
      type: "application/pdf",
    }).stream();
  }
  if (!ticket.file_key) return null;
  const object = await openPrivateObject(ticket.file_key, signal);
  return object?.stream ?? null;
}

export function downloadHeaders(type: string, filename: string) {
  return {
    "Content-Type": type,
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
}

const safeName = (name: string) => name.replace(/[^A-Za-z0-9._-]/g, "-");
export function ticketDownloadName(ticket: DownloadableTicket) {
  if (ticket.is_demo)
    return `Symphony-of-Faith-${safeName(ticket.name)}-${ticket.id}.pdf`;
  const base = safeName(ticket.original_name ?? "")
    .replace(/\.pdf$/i, "")
    .slice(0, 120);
  return `${base || ticket.id}.pdf`;
}

export function archiveTicketName(ticket: DownloadableTicket, index: number) {
  return `${String(index + 1).padStart(2, "0")}-${ticketDownloadName(ticket)}`;
}
