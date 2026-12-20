import { schedule } from "@/lib/schedule";
import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { verifyTicketDownloadToken } from "@/lib/download-tokens";
import { getLocale } from "@/lib/i18n";

export const dynamic = "force-dynamic";
export const metadata = {
  robots: { index: false, follow: false },
  referrer: "no-referrer" as const,
};

export default async function TicketDelivery({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ token?: string }>;
}) {
  const id = z.uuid().safeParse((await params).id);
  const token = z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .safeParse((await searchParams).token);
  if (!id.success || !token.success || demoModeEnabled()) notFound();
  if (!(await verifyTicketDownloadToken(token.data, id.data))) notFound();
  const [order] =
    await db()`SELECT id FROM orders WHERE id=${id.data} AND status='CONFIRMED' AND is_demo=false`;
  if (!order) notFound();
  const tickets =
    await db()`SELECT t.id,c.name FROM ticket_inventory t JOIN ticket_allocations a ON a.ticket_id=t.id
    JOIN order_items i ON i.id=a.item_id JOIN ticket_classes c ON c.id=i.class_id
    WHERE i.order_id=${id.data} AND t.status='SOLD' AND t.is_demo=false ORDER BY c.name,t.id`;
  if (!tickets.length) notFound();
  const en = (await getLocale()) === "en";
  return (
    <main className="order-confirmation event-container">
      <p className="eyebrow">SYMPHONY OF FAITH</p>
      <h1>{en ? "Your concert tickets" : "Tiket konser Anda"}</h1>
      <p>
        {en
          ? "This link is private and expires. Keep your PDFs for check-in."
          : "Tautan ini bersifat pribadi dan akan kedaluwarsa. Simpan PDF untuk check-in."}
      </p>
      <p>
        {schedule.date[en ? "en" : "id"]} · {schedule.time}.{" "}
        {en
          ? "Show your original QR at check-in, even if the PDF shows the old date."
          : "Tunjukkan QR asli saat masuk, meski PDF masih mencantumkan tanggal lama."}
      </p>
      <div className="order-actions">
        {tickets.length > 1 && (
          <a
            href={`/api/tickets/order/${id.data}?token=${encodeURIComponent(token.data)}`}
          >
            {en ? "Download all (ZIP)" : "Unduh semua (ZIP)"}
          </a>
        )}
        {tickets.map((ticket, index) => (
          <a
            key={ticket.id}
            href={`/api/tickets/${ticket.id}?token=${encodeURIComponent(token.data)}`}
          >
            {en ? "Download" : "Unduh"} {ticket.name} {index + 1}
          </a>
        ))}
      </div>
      <Link href="/claim-ticket">
        {en ? "Request a fresh link" : "Minta tautan baru"}
      </Link>
    </main>
  );
}
