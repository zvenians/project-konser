"use client";

import { motion } from "motion/react";
import { useEffect, useRef } from "react";
import { CheckCircle2, Download, Radio, X } from "lucide-react";
import { deliveryStatus } from "@/lib/delivery-labels";

export type BuyerTicket = { id: string; name: string; url: string };
export type BuyerDelivery = { channel: string; status: string };

export function PaymentSuccess({
  locale,
  orderId,
  buyer,
  reference,
  total,
  tickets,
  deliveries,
  livestream,
  archiveUrl,
}: {
  locale: "id" | "en";
  orderId: string;
  buyer: string;
  reference: string;
  total: string;
  tickets: BuyerTicket[];
  deliveries: BuyerDelivery[];
  livestream: boolean;
  archiveUrl?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const en = locale === "en";
  useEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    const key = `sof_success_${orderId}`;
    try {
      if (sessionStorage.getItem(key)) return;
      sessionStorage.setItem(key, "1");
    } catch {
      // The order actions remain available with storage disabled.
    }
    if (!modal.open) modal.showModal();
  }, [orderId]);

  return (
    <dialog
      ref={dialog}
      aria-labelledby="payment-success-title"
      className="payment-complete-dialog"
      onClick={(event) => {
        if (event.target === event.currentTarget) event.currentTarget.close();
      }}
    >
      <motion.section
        className="success-modal"
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2 }}
      >
        <form method="dialog">
          <button
            className="success-modal-close"
            aria-label={en ? "Close" : "Tutup"}
          >
            <X aria-hidden size={18} />
          </button>
        </form>
        <CheckCircle2 aria-hidden size={34} />
        <h2 id="payment-success-title">
          {en ? "Payment verified" : "Pembayaran berhasil"}
        </h2>
        <p>
          {en ? "Order confirmed for" : "Pesanan terkonfirmasi atas nama"}{" "}
          <strong>{buyer}</strong>.
        </p>
        <dl>
          <div>
            <dt>{en ? "Reference" : "Referensi"}</dt>
            <dd>{reference}</dd>
          </div>
          <div>
            <dt>Total</dt>
            <dd>{total}</dd>
          </div>
        </dl>
        {tickets.length > 0 && (
          <div className="success-ticket-actions">
            <h3>{en ? "PDF tickets" : "Tiket PDF"}</h3>
            {tickets.map((ticket, index) => (
              <a key={ticket.id} href={ticket.url}>
                <Download aria-hidden size={16} />
                {ticket.name} · {en ? "Ticket" : "Tiket"} {index + 1}
              </a>
            ))}
            {archiveUrl && (
              <a href={archiveUrl}>
                <Download aria-hidden size={16} />
                {en ? "Download all (ZIP)" : "Unduh semua (ZIP)"}
              </a>
            )}
          </div>
        )}
        {livestream && (
          <a className="success-stream-link" href="/livestream">
            <Radio aria-hidden size={16} />
            {en ? "Open livestream" : "Buka livestream"}
          </a>
        )}
        {deliveries.length > 0 && (
          <div className="delivery-state">
            <h3>{en ? "Delivery status" : "Status pengiriman"}</h3>
            {deliveries.map((item) => (
              <p key={item.channel}>
                <span>{item.channel === "EMAIL" ? "Email" : "WhatsApp"}</span>
                <strong>{deliveryStatus(item.status, locale)}</strong>
              </p>
            ))}
          </div>
        )}
        <form method="dialog">
          <button>{en ? "View order details" : "Lihat detail pesanan"}</button>
        </form>
      </motion.section>
    </dialog>
  );
}
