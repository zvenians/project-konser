"use server";

import { hash } from "bcryptjs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { del, put } from "@vercel/blob";
import { redirect } from "next/navigation";
import { z } from "zod";
import { db } from "@/lib/db";
import { expireReservations } from "@/lib/orders";
import {
  createSession,
  endSession,
  requireAdmin,
  requireFinance,

  requireUser,
  currentUser,
} from "@/lib/auth";
import { demoModeEnabled, requireDemoMode } from "@/lib/demo-config";
import { DEMO_ACCOUNTS, resetDemoData } from "@/lib/demo-data";
import { contributionTiers, livestreamPackages, venueClasses } from "@/lib/event";
import { cartTotal, reservationIsActive } from "@/lib/transactions";
import { demoCustomerEmail } from "@/lib/demo-identity";
import { guestDonationTokenHash, guestOrderTokenHash, newGuestToken, normalizePhone, setGuestDonationToken, setGuestOrderToken, tokenDigest } from "@/lib/guest";
import { enqueueDonationDelivery, processDeliveryJobs } from "@/lib/delivery-worker";
import { after } from "next/server";
import { parseMerchantPayment, parseTransactionFilters, QrisReviewError, transactionFilterQuery } from "@/lib/qris-review";
import { validatePaymentProof } from "@/lib/payment-proof";

const officialCatalog = new Map(
  [...venueClasses.map((item) => ({ ...item, mode: "VENUE" as const })),
   ...livestreamPackages.map((item) => ({ ...item, mode: "LIVESTREAM" as const }))]
    .map((item) => [`${item.mode}:${item.name}`, item]),
);

export async function demoLogin(form: FormData) {
  requireDemoMode();
  const role = z.enum(["customer", "admin", "finance"]).parse(form.get("role"));
  if (role !== "customer") {
    const expected = Buffer.from(process.env.DEMO_ADMIN_CODE ?? "");
    const supplied = Buffer.from(String(form.get("accessCode") ?? ""));
    const valid = expected.length > 0 && supplied.length === expected.length && timingSafeEqual(supplied, expected);
    if (!valid) throw new Error("Kode akses demo tidak valid.");
  }
  const [user] = role === "customer"
    ? await db()`INSERT INTO users(email,name,password_hash,role,is_demo)
        VALUES (${demoCustomerEmail()},'Demo Customer',${await hash(randomBytes(48).toString("base64url"), 12)},'CUSTOMER',true)
        RETURNING id`
    : await db()`SELECT id FROM users WHERE email=${DEMO_ACCOUNTS[role]} AND is_demo=true`;
  if (!user) throw new Error("Akun demo tidak tersedia.");
  await createSession(user.id);
  const next = form.get("next");
  redirect(role === "customer" && next === "/checkout" ? "/checkout" : role === "customer" ? "/account" : role === "finance" ? "/admin/transactions" : "/admin");
}

export async function logout() {
  await endSession();
  redirect("/");
}

export async function reserve(form: FormData) {
  const demo = demoModeEnabled();
  const buyer = z.object({
    name: z.string().trim().min(2).max(100),
    phone: z.string().trim().min(8).max(30),
    email: z.preprocess((value) => value === "" ? undefined : value, z.email().max(254).optional()),
  }).parse({ name: form.get("name"), phone: form.get("phone"), email: form.get("email") });
  const phone = normalizePhone(buyer.phone);
  const email = buyer.email?.toLowerCase() ?? null;
  const guestToken = newGuestToken();
  await expireReservations();
  const items = z
    .array(
      z.object({
        classId: z.uuid(),
        quantity: z.number().int().min(1).max(10),
      }),
    )
    .min(1)
    .max(10)
    .parse(JSON.parse(String(form.get("items") ?? "[]")));
  if (new Set(items.map((x) => x.classId)).size !== items.length)
    throw new Error("Kelas tiket duplikat.");
  const key = z.uuid().parse(form.get("idempotencyKey"));
  const sql = db();
  let createdOrderId = "";
  await sql.begin(async (tx) => {
    const [previous] =
      await tx`SELECT id,guest_token_hash FROM orders WHERE idempotency_key=${key}`;
    if (previous) {
      throw new Error("Permintaan checkout ini sudah pernah digunakan. Muat ulang halaman sebelum mencoba lagi.");
    }
    const allocations: { itemId: string; ticketId: string }[] = [];
    const prepared: {
      classId: string;
      quantity: number;
      price: number;
      ticketIds: string[];
      eventId: string;
      mode: string;
    }[] = [];
    for (const item of [...items].sort((a, b) =>
      a.classId.localeCompare(b.classId),
    )) {
      const [ticketClass] =
        await tx`SELECT c.*, e.streaming_ready FROM ticket_classes c JOIN events e ON e.id=c.event_id WHERE c.id=${item.classId} FOR UPDATE OF c`;
      if (
        !ticketClass?.sale_enabled ||
        item.quantity > ticketClass.max_per_order
      )
        throw new Error("Kelas tiket belum tersedia.");
      const official = officialCatalog.get(`${ticketClass.mode}:${ticketClass.name}`);
      if (!official || Number(ticketClass.price) !== official.price)
        throw new Error("Katalog tiket tidak sesuai konfigurasi resmi.");
      if (
        ticketClass.mode === "VENUE" &&
        Number(ticketClass.capacity) !== Number("capacity" in official ? official.capacity : 0)
      )
        throw new Error("Kapasitas tiket tidak sesuai konfigurasi resmi.");
      if (ticketClass.mode === "LIVESTREAM" && !ticketClass.streaming_ready)
        throw new Error("Akses livestream belum tersedia.");
      if (ticketClass.mode === "LIVESTREAM") {
        if (ticketClass.purchase_limit !== null) {
          const [usage] = await tx`SELECT coalesce(sum(i.quantity),0)::integer AS total FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.class_id=${item.classId} AND o.is_demo=${demo} AND o.status IN ('PENDING','PAYMENT_REVIEW','PAYMENT_REJECTED','CONFIRMED')`;
          if (item.quantity + Number(usage.total) > Number(ticketClass.purchase_limit))
            throw new Error("Batas paket livestream sudah tercapai.");
        }
      }
      let ticketIds: string[] = [];
      if (ticketClass.mode === "VENUE") {
        const rows =
          await tx`SELECT id FROM ticket_inventory WHERE class_id=${item.classId} AND status='AVAILABLE' AND is_demo=${demo} ORDER BY id FOR UPDATE SKIP LOCKED LIMIT ${item.quantity}`;
        ticketIds = rows.map((row) => row.id);
        if (ticketIds.length !== item.quantity)
          throw new Error("Stok tiket terverifikasi tidak mencukupi.");
      }
      prepared.push({
        classId: item.classId,
        quantity: item.quantity,
        price: Number(ticketClass.price),
        ticketIds,
        eventId: ticketClass.event_id,
        mode: ticketClass.mode,
      });
    }
    if (prepared.some((item) => item.mode === "LIVESTREAM") && !email)
      throw new Error("Email wajib untuk pesanan livestream.");
    const total = cartTotal(prepared);
    const [order] =
      await tx`INSERT INTO orders(user_id,idempotency_key,total,expires_at,is_demo,buyer_name,buyer_phone,buyer_email,guest_token_hash) VALUES (NULL,${key},${total},now()+interval '24 hours',${demo},${buyer.name},${phone},${email},${tokenDigest(guestToken)}) RETURNING id`;
    createdOrderId = order.id;
    for (const item of prepared) {
      const [orderItem] =
        await tx`INSERT INTO order_items(order_id,class_id,quantity,unit_price) VALUES (${order.id},${item.classId},${item.quantity},${item.price}) RETURNING id`;
      for (const ticketId of item.ticketIds)
        allocations.push({ itemId: orderItem.id, ticketId });
      if (item.mode === "LIVESTREAM")
        await tx`INSERT INTO stream_entitlements(user_id,event_id,order_id) VALUES (NULL,${item.eventId},${order.id}) ON CONFLICT DO NOTHING`;
    }
    for (const allocation of allocations) {
      await tx`UPDATE ticket_inventory SET status='RESERVED' WHERE id=${allocation.ticketId}`;
      await tx`INSERT INTO ticket_allocations(ticket_id,item_id) VALUES (${allocation.ticketId},${allocation.itemId})`;
    }
  });
  await setGuestOrderToken(guestToken);
  redirect(`/orders/${createdOrderId}?access=${encodeURIComponent(guestToken)}`);
}

export async function simulateDemoPayment(form: FormData) {
  requireDemoMode();
  const user = await currentUser();
  const tokenHash = await guestOrderTokenHash();
  if (user && !user.is_demo) throw new Error("Akun ini bukan akun demo.");
  const orderId = z.uuid().parse(form.get("orderId"));
  const outcome = z.enum(["SUCCESS", "FAILED", "CANCELLED"]).parse(form.get("outcome"));
  const result = await db().begin(async (tx) => {
    const [order] = await tx`SELECT id,user_id,status,total,expires_at,buyer_phone,buyer_email FROM orders WHERE id=${orderId} AND is_demo=true AND ((${user?.id ?? null}::uuid IS NOT NULL AND user_id=${user?.id ?? null}) OR (${tokenHash}::text IS NOT NULL AND guest_token_hash=${tokenHash})) FOR UPDATE`;
    if (!order) throw new Error("Pesanan demo tidak ditemukan.");
    const [existing] = await tx`SELECT outcome FROM demo_payments WHERE order_id=${orderId}`;
    if (existing) {
      if (existing.outcome !== outcome) throw new Error("Hasil pembayaran demo sudah ditetapkan.");
      return { expired: false };
    }
    if (order.status !== "PENDING") throw new Error("Pesanan demo sudah diproses.");
    if (!reservationIsActive(order.status, order.expires_at)) {
      await tx`UPDATE orders SET status='EXPIRED' WHERE id=${orderId}`;
      await tx`UPDATE ticket_inventory SET status='AVAILABLE' WHERE is_demo=true AND id IN (SELECT a.ticket_id FROM ticket_allocations a JOIN order_items i ON i.id=a.item_id WHERE i.order_id=${orderId})`;
      await tx`DELETE FROM ticket_allocations WHERE item_id IN (SELECT id FROM order_items WHERE order_id=${orderId})`;
      await tx`UPDATE stream_entitlements SET active=false WHERE order_id=${orderId}`;
      await tx`INSERT INTO order_status_history(order_id,actor_id,from_status,to_status) VALUES (${orderId},${user?.id ?? null},'PENDING','EXPIRED')`;
      return { expired: true };
    }
    await tx`INSERT INTO demo_payments(order_id,outcome,receipt_label) VALUES (${orderId},${outcome},'SIMULATED')`;
    if (outcome === "SUCCESS") {
      await tx`UPDATE orders SET status='CONFIRMED' WHERE id=${orderId}`;
      await tx`UPDATE ticket_inventory SET status='SOLD' WHERE is_demo=true AND id IN (SELECT a.ticket_id FROM ticket_allocations a JOIN order_items i ON i.id=a.item_id WHERE i.order_id=${orderId})`;
      await tx`UPDATE stream_entitlements SET active=true WHERE order_id=${orderId}`;
      const tickets = await tx`SELECT t.id,c.name FROM ticket_inventory t JOIN ticket_allocations a ON a.ticket_id=t.id JOIN order_items i ON i.id=a.item_id JOIN ticket_classes c ON c.id=i.class_id WHERE i.order_id=${orderId}`;
      const message = {
        simulated: true,
        title: "Pembayaran demo berhasil",
        body: `Pesanan #${String(orderId).slice(0, 8)} telah dikonfirmasi.`,
        tickets: tickets.map((ticket) => ({
          name: ticket.name,
          url: `/api/tickets/${ticket.id}`,
        })),
      };
      await tx`INSERT INTO notification_outbox(order_id,kind,status,user_id,recipient,demo_message) VALUES (${orderId},'PAYMENT_CONFIRMED','SIMULATED_DELIVERED',${user?.id ?? null},'DEMO ONLY',${tx.json(message)}) ON CONFLICT(order_id,kind) DO NOTHING`;
      if (order.buyer_phone) await tx`INSERT INTO delivery_jobs(order_id,channel,kind,recipient,status) VALUES (${orderId},'WHATSAPP','ORDER_FULFILLMENT',${order.buyer_phone},'SIMULATED') ON CONFLICT DO NOTHING`;
      if (order.buyer_email) await tx`INSERT INTO delivery_jobs(order_id,channel,kind,recipient,status) VALUES (${orderId},'EMAIL','ORDER_FULFILLMENT',${order.buyer_email},'SIMULATED') ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO order_status_history(order_id,actor_id,from_status,to_status) VALUES (${orderId},${user?.id ?? null},'PENDING','CONFIRMED')`;
    } else {
      const status = outcome === "FAILED" ? "FAILED" : "CANCELLED";
      await tx`UPDATE orders SET status=${status} WHERE id=${orderId}`;
      await tx`UPDATE ticket_inventory SET status='AVAILABLE' WHERE is_demo=true AND id IN (SELECT a.ticket_id FROM ticket_allocations a JOIN order_items i ON i.id=a.item_id WHERE i.order_id=${orderId})`;
      await tx`DELETE FROM ticket_allocations WHERE item_id IN (SELECT id FROM order_items WHERE order_id=${orderId})`;
      await tx`UPDATE stream_entitlements SET active=false WHERE order_id=${orderId}`;
      await tx`INSERT INTO order_status_history(order_id,actor_id,from_status,to_status) VALUES (${orderId},${user?.id ?? null},'PENDING',${status})`;
    }
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${user?.id ?? null},'DEMO_PAYMENT',${orderId},${tx.json({ outcome, simulated: true })})`;
    return { expired: false };
  });
  if (result.expired) throw new Error("Reservasi demo sudah kedaluwarsa. Stok telah dipulihkan.");
  redirect(`/orders/${orderId}?payment=${outcome.toLowerCase()}`);
}

async function storePaymentProof(file: File, source: "orders" | "donations", id: string) {
  const extension = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : "jpg";
  return put(`payment-proofs/${source}/${id}/${Date.now()}.${extension}`, file, { access: "private", addRandomSuffix: true });
}

export async function submitPaymentProof(form: FormData) {
  if (demoModeEnabled()) throw new Error("Unggah bukti tidak tersedia dalam mode demo.");
  const orderId = z.uuid().parse(form.get("orderId"));
  const user = await currentUser();
  const accessToken = z.string().min(32).max(200).optional().parse(form.get("accessToken") || undefined);
  const tokenHash = accessToken ? tokenDigest(accessToken) : await guestOrderTokenHash();
  if (!tokenHash && !user) throw new Error("Akses pesanan tidak valid.");
  const proof = await validatePaymentProof(form.get("proof"));
  const [owned] = await db()`SELECT id,status,expires_at FROM orders WHERE id=${orderId} AND (guest_token_hash=${tokenHash} OR (${user?.id ?? null}::uuid IS NOT NULL AND user_id=${user?.id ?? null}))`;
  if (!owned || !["PENDING", "PAYMENT_REJECTED"].includes(owned.status) || new Date(owned.expires_at) <= new Date()) throw new Error("Pesanan tidak dapat diajukan untuk verifikasi.");
  const blob = await storePaymentProof(proof, "orders", orderId);
  try {
    await db().begin(async (tx) => {
      const [order] = await tx`SELECT id,status FROM orders WHERE id=${orderId} AND (guest_token_hash=${tokenHash} OR (${user?.id ?? null}::uuid IS NOT NULL AND user_id=${user?.id ?? null})) AND expires_at>now() FOR UPDATE`;
      if (!order || !["PENDING", "PAYMENT_REJECTED"].includes(order.status)) throw new Error("Status pesanan sudah berubah.");
      await tx`INSERT INTO payment_submissions(source_type,source_id,receipt_file_key,receipt_name,receipt_mime,receipt_size) VALUES ('ORDER',${orderId},${blob.url},${proof.name.slice(0,180)},${proof.type},${proof.size})`;
      await tx`UPDATE orders SET status='PAYMENT_REVIEW',payment_url=NULL,payment_reference=NULL WHERE id=${orderId}`;
      await tx`INSERT INTO order_status_history(order_id,from_status,to_status) VALUES (${orderId},${order.status},'PAYMENT_REVIEW')`;
    });
  } catch (error) {
    await del(blob.url).catch(() => undefined);
    throw error;
  }
  redirect(`/orders/${orderId}?submitted=1${accessToken ? `&access=${encodeURIComponent(accessToken)}` : ""}`);
}

export async function submitDonationProof(form: FormData) {
  if (demoModeEnabled()) throw new Error("Unggah bukti tidak tersedia dalam mode demo.");
  const donationId = z.uuid().parse(form.get("donationId"));
  const accessToken = z.string().min(32).max(200).optional().parse(form.get("accessToken") || undefined);
  const tokenHash = accessToken ? tokenDigest(accessToken) : await guestDonationTokenHash();
  if (!tokenHash) throw new Error("Akses donasi tidak valid.");
  const proof = await validatePaymentProof(form.get("proof"));
  const [owned] = await db()`SELECT id,status,expires_at FROM donations WHERE id=${donationId} AND guest_token_hash=${tokenHash}`;
  if (!owned || !["PENDING", "REJECTED"].includes(owned.status) || new Date(owned.expires_at) <= new Date()) throw new Error("Donasi tidak dapat diajukan untuk verifikasi.");
  const blob = await storePaymentProof(proof, "donations", donationId);
  try {
    await db().begin(async (tx) => {
      const [donation] = await tx`SELECT id,status FROM donations WHERE id=${donationId} AND guest_token_hash=${tokenHash} AND expires_at>now() FOR UPDATE`;
      if (!donation || !["PENDING", "REJECTED"].includes(donation.status)) throw new Error("Status donasi sudah berubah.");
      await tx`INSERT INTO payment_submissions(source_type,source_id,receipt_file_key,receipt_name,receipt_mime,receipt_size) VALUES ('DONATION',${donationId},${blob.url},${proof.name.slice(0,180)},${proof.type},${proof.size})`;
      await tx`UPDATE donations SET status='PENDING' WHERE id=${donationId}`;
    });
  } catch (error) {
    await del(blob.url).catch(() => undefined);
    throw error;
  }
  redirect(`/donations/${donationId}?submitted=1${accessToken ? `&access=${encodeURIComponent(accessToken)}` : ""}`);
}

export async function submitDemoDonation(form: FormData) {
  requireDemoMode();
  const user = await currentUser();
  if (user && !user.is_demo) throw new Error("Akun ini bukan akun demo.");
  const amount = z.coerce.number().int().min(10000).max(100000000).parse(form.get("amount"));
  const name = z.string().trim().min(2).max(100).parse(form.get("name"));
  const key = z.uuid().parse(form.get("idempotencyKey"));
  const tier = z.string().trim().min(2).max(100).optional().parse(form.get("tier") || undefined);
  const officialTier = tier
    ? contributionTiers.find((item) => item.name === tier && item.price === amount)
    : undefined;
  if (tier && !officialTier) throw new Error("Paket kontribusi tidak valid.");
  const reference = `DEMO-DONATION-${key}`;
  const [campaign] = await db()`SELECT id FROM donation_campaigns ORDER BY id LIMIT 1`;
  const [donation] = await db()`INSERT INTO donations(campaign_id,user_id,donor_name,amount,contribution_tier,payment_reference,bank_reference,anonymous,status,verified_at,is_demo)
    VALUES (${campaign.id},${user?.id ?? null},${name},${amount},${tier ?? null},${reference},${`SIMULATED-${key}`},${form.get("anonymous") === "on"},'VERIFIED',now(),true)
    ON CONFLICT(payment_reference) DO UPDATE SET payment_reference=excluded.payment_reference RETURNING id`;
  redirect(`/donations/${donation.id}?demo=1`);
}

export async function releaseExpired() {
  await requireAdmin();
  await expireReservations();
}


export async function cancelOrder(form: FormData) {
  const user = await requireUser();
  const id = z.uuid().parse(form.get("orderId"));
  await db().begin(async (tx) => {
    const [order] =
      await tx`UPDATE orders SET status='CANCELLED' WHERE id=${id} AND user_id=${user.id} AND status='PENDING' RETURNING id`;
    if (!order) throw new Error("Pesanan tidak dapat dibatalkan.");
    await tx`UPDATE ticket_inventory SET status='AVAILABLE' WHERE id IN (SELECT a.ticket_id FROM ticket_allocations a JOIN order_items i ON i.id=a.item_id WHERE i.order_id=${id})`;
    await tx`DELETE FROM ticket_allocations WHERE item_id IN (SELECT id FROM order_items WHERE order_id=${id})`;
    await tx`INSERT INTO order_status_history(order_id,actor_id,from_status,to_status) VALUES (${id},${user.id},'PENDING','CANCELLED')`;
  });
  redirect("/account");
}

async function reviewQrisOrder(form: FormData, approve: boolean) {
  const admin = await requireFinance();
  const demo = demoModeEnabled();
  const id = z.uuid().parse(form.get("sourceId"));
  const proofId = z.uuid().parse(form.get("proofId"));
  const payment = approve ? parseMerchantPayment(form) : null;
  const reason = approve ? null : parseReviewReason(form);
  await db().begin(async (tx) => {
    const [order] = await tx`SELECT total,status,buyer_phone,buyer_email FROM orders WHERE id=${id} AND is_demo=${demo} FOR UPDATE`;
    if (!order || order.status !== "PAYMENT_REVIEW") throw new QrisReviewError("ALREADY_REVIEWED");

    const [claim] = await tx`UPDATE payment_submissions SET
      status=${approve ? "VERIFIED" : "REJECTED"},
      qris_reference=${payment?.bankReference ?? null},
      rejection_reason=${reason}, reviewed_by=${admin.id}, reviewed_at=now()
      WHERE id=${proofId} AND source_type='ORDER' AND source_id=${id}
        AND status='SUBMITTED' RETURNING id`;
    if (!claim) throw new QrisReviewError("ALREADY_REVIEWED");

    if (!payment) {
      await tx`UPDATE orders SET status='PAYMENT_REJECTED',expires_at=greatest(expires_at,now()+interval '24 hours') WHERE id=${id}`;
      await tx`INSERT INTO order_status_history(order_id,actor_id,from_status,to_status) VALUES (${id},${admin.id},'PAYMENT_REVIEW','PAYMENT_REJECTED')`;
      await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${admin.id},'REJECT_ORDER_PAYMENT',${id},${tx.json({ reason })})`;
      return;
    }
    if (Number(order.total) !== payment.receivedAmount) throw new QrisReviewError("AMOUNT_MISMATCH");
    await tx`INSERT INTO bank_receipts(bank_reference,amount,source_type,source_id,recorded_by,merchant_paid_at)
      VALUES (${payment.bankReference},${payment.receivedAmount},'ORDER',${id},${admin.id},${payment.paidAt})`;

    const items = await tx`SELECT i.id,i.class_id,i.quantity,c.mode FROM order_items i
      JOIN ticket_classes c ON c.id=i.class_id WHERE i.order_id=${id}`;
    const venue = new Map(items.filter(item => item.mode === "VENUE").map(item =>
      [item.id, { classId: item.class_id, quantity: Number(item.quantity) }]));
    const locked = await tx`SELECT a.item_id,t.id AS ticket_id,t.class_id,t.status,t.is_demo FROM ticket_allocations a
      JOIN order_items i ON i.id=a.item_id JOIN ticket_inventory t ON t.id=a.ticket_id
      WHERE i.order_id=${id} ORDER BY t.id FOR UPDATE OF t`;
    for (const ticket of locked) {
      const item = venue.get(ticket.item_id);
      if (!item || item.classId !== ticket.class_id || ticket.status !== "RESERVED" || ticket.is_demo !== demo)
        throw new QrisReviewError("STOCK_CONFLICT");
      item.quantity--;
    }
    if (items.length === 0 || [...venue.values()].some(item => item.quantity !== 0))
      throw new QrisReviewError("STOCK_CONFLICT");
    if (locked.length) await tx`UPDATE ticket_inventory SET status='SOLD' WHERE id IN ${tx(locked.map(ticket => ticket.ticket_id))}`;
    await tx`UPDATE orders SET status='CONFIRMED',paid_at=${payment.paidAt},payment_reference=${payment.bankReference} WHERE id=${id}`;
    await tx`UPDATE stream_entitlements SET active=true WHERE order_id=${id} AND revoked_at IS NULL`;
    await tx`INSERT INTO order_status_history(order_id,actor_id,from_status,to_status) VALUES (${id},${admin.id},'PAYMENT_REVIEW','CONFIRMED')`;
    for (const [channel, recipient] of [["WHATSAPP", order.buyer_phone], ["EMAIL", order.buyer_email]]) {
      if (recipient) await tx`INSERT INTO delivery_jobs(order_id,channel,kind,recipient) VALUES (${id},${channel},'ORDER_FULFILLMENT',${recipient}) ON CONFLICT(order_id,channel,kind,recipient) DO NOTHING`;
    }
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${admin.id},'CONFIRM_ORDER',${id},${tx.json({ ...payment, paidAt: payment.paidAt.toISOString() })})`;
  });
  if (payment) after(async () => {
    await processDeliveryJobs(3, { orderId: id }).catch(() => console.error("Order delivery will retry from outbox"));
  });
}

function parseReviewReason(form: FormData) {
  const reason = z.string().trim().min(8).max(500).safeParse(form.get("rejectionReason"));
  if (!reason.success) throw new QrisReviewError("INVALID_REASON");
  return reason.data;
}

async function reviewQrisDonation(form: FormData, approve: boolean) {
  const admin = await requireFinance();
  const demo = demoModeEnabled();
  const id = z.uuid().parse(form.get("sourceId"));
  const proofId = z.uuid().parse(form.get("proofId"));
  const payment = approve ? parseMerchantPayment(form) : null;
  const reason = approve ? null : parseReviewReason(form);
  await db().begin(async (tx) => {
    const [donation] = await tx`SELECT amount,status FROM donations WHERE id=${id} AND is_demo=${demo} FOR UPDATE`;
    if (!donation || donation.status !== "PENDING") throw new QrisReviewError("ALREADY_REVIEWED");
    if (payment && Number(donation.amount) !== payment.receivedAmount) throw new QrisReviewError("AMOUNT_MISMATCH");

    const [claim] = await tx`UPDATE payment_submissions SET
      status=${approve ? "VERIFIED" : "REJECTED"},
      qris_reference=${payment?.bankReference ?? null},
      rejection_reason=${reason}, reviewed_by=${admin.id}, reviewed_at=now()
      WHERE id=${proofId} AND source_type='DONATION' AND source_id=${id}
        AND status='SUBMITTED' RETURNING id`;
    if (!claim) throw new QrisReviewError("ALREADY_REVIEWED");

    if (!payment) {
      await tx`UPDATE donations SET status='REJECTED',expires_at=greatest(expires_at,now()+interval '24 hours') WHERE id=${id}`;
      await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${admin.id},'REJECT_DONATION_PAYMENT',${id},${tx.json({ reason })})`;
      return;
    }
    await tx`INSERT INTO bank_receipts(bank_reference,amount,source_type,source_id,recorded_by,merchant_paid_at)
      VALUES (${payment.bankReference},${payment.receivedAmount},'DONATION',${id},${admin.id},${payment.paidAt})`;
    await tx`UPDATE donations SET status='VERIFIED',bank_reference=${payment.bankReference},verified_by=${admin.id},verified_at=now() WHERE id=${id}`;
    await enqueueDonationDelivery(tx, id);
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${admin.id},'VERIFY_DONATION',${id},${tx.json({ ...payment, paidAt: payment.paidAt.toISOString() })})`;
  });
  if (payment) after(async () => {
    await processDeliveryJobs(3, { donationId: id }).catch(() => console.error("Donation delivery will retry from outbox"));
  });
}

export async function reviewQrisPayment(_previous: string, form: FormData) {
  const id = z.uuid().safeParse(form.get("sourceId"));
  const source = form.get("sourceType");
  const decision = form.get("decision");
  if (!id.success || (source !== "ORDER" && source !== "DONATION") ||
      (decision !== "approve" && decision !== "reject")) return "INVALID_REVIEW";
  try {
    if (source === "ORDER") await reviewQrisOrder(form, decision === "approve");
    else await reviewQrisDonation(form, decision === "approve");
  } catch (error) {
    if (error instanceof QrisReviewError) return error.message;
    if (error && typeof error === "object" && "code" in error && error.code === "23505" &&
        "constraint_name" in error && ["qris_reference_claims_pkey", "bank_receipts_pkey", "payment_submissions_qris_reference_key"].includes(String(error.constraint_name)))
      return "DUPLICATE_REFERENCE";
    return "INVALID_REVIEW";
  }
  const filter = String(form.get("returnFilters") ?? "").slice(0, 800);
  const query = transactionFilterQuery(parseTransactionFilters(Object.fromEntries(new URLSearchParams(filter))));
  redirect("/admin/transactions/" + id.data + "?" + query + "&result=" + decision);
}

export async function submitDonation(form: FormData) {
  const amount = z.coerce
    .number()
    .int()
    .min(10000)
    .max(100000000)
    .parse(form.get("amount"));
  const name = z.string().trim().min(2).max(100).parse(form.get("name"));
  const phone = normalizePhone(z.string().trim().min(8).max(30).parse(form.get("phone")));
  const email = z.preprocess((value) => value === "" ? undefined : value, z.email().max(254).optional()).parse(form.get("email"));
  const tier = z.string().trim().min(2).max(100).optional().parse(form.get("tier") || undefined);
  const officialTier = tier
    ? contributionTiers.find((item) => item.name === tier && item.price === amount)
    : undefined;
  if (tier && !officialTier) throw new Error("Paket kontribusi tidak valid.");
  const guestToken = newGuestToken();
  const [campaign] =
    await db()`SELECT id FROM donation_campaigns ORDER BY id LIMIT 1`;
  if (!campaign) throw new Error("Program donasi belum dibuka.");
  const [donation] =
    await db()`INSERT INTO donations(campaign_id,donor_name,donor_phone,donor_email,guest_token_hash,amount,contribution_tier,anonymous) VALUES (${campaign.id},${name},${phone},${email?.toLowerCase() ?? null},${tokenDigest(guestToken)},${amount},${tier ?? null},${form.get("anonymous") === "on"}) RETURNING id`;
  await setGuestDonationToken(guestToken);
  redirect(`/donations/${donation.id}?access=${encodeURIComponent(guestToken)}`);
}

export async function verifyTicket(form: FormData) {
  const admin = await requireAdmin();
  const demo = demoModeEnabled();
  const id = z.uuid().parse(form.get("ticketId"));
  await db().begin(async (tx) => {
    const [ticket] =
      await tx`SELECT t.id,t.class_id,t.status,c.capacity FROM ticket_inventory t JOIN ticket_classes c ON c.id=t.class_id WHERE t.id=${id} AND t.is_demo=${demo} FOR UPDATE OF t,c`;
    if (!ticket || ticket.status !== "NEEDS_REVIEW")
      throw new Error("Tiket tidak dapat diverifikasi.");
    const [counts] =
      await tx`SELECT count(*)::integer AS total FROM ticket_inventory WHERE class_id=${ticket.class_id} AND status IN ('AVAILABLE','RESERVED','SOLD') AND is_demo=${demo}`;
    if (counts.total >= ticket.capacity)
      throw new Error("Kapasitas resmi sudah penuh.");
    await tx`UPDATE ticket_inventory SET status='AVAILABLE',verified_at=now() WHERE id=${id}`;
    await tx`INSERT INTO ticket_status_history(ticket_id,actor_id,from_status,to_status) VALUES (${id},${admin.id},'NEEDS_REVIEW','AVAILABLE')`;
  });
  redirect("/admin/inventory");
}

export async function setTicketSale(form: FormData) {
  const admin = await requireAdmin();
  const id = z.uuid().parse(form.get("classId"));
  const enabled = form.get("enabled") === "true";
  await db().begin(async (tx) => {
    const [row] =
      await tx`SELECT c.mode,e.streaming_ready FROM ticket_classes c JOIN events e ON e.id=c.event_id WHERE c.id=${id} FOR UPDATE OF c`;
    if (!row) throw new Error("Kelas tiket tidak ditemukan.");
    if (enabled && row.mode === "VENUE") {
      const [stock] =
        await tx`SELECT count(*)::integer AS total FROM ticket_inventory WHERE class_id=${id} AND status='AVAILABLE' AND is_demo=${demoModeEnabled()}`;
      if (stock.total === 0) throw new Error("Belum ada PDF terverifikasi.");
    }
    if (enabled && row.mode === "LIVESTREAM" && !row.streaming_ready)
      throw new Error("Siaran belum dikonfigurasi.");
    await tx`UPDATE ticket_classes SET sale_enabled=${enabled} WHERE id=${id}`;
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id) VALUES (${admin.id},${enabled ? "OPEN_SALE" : "CLOSE_SALE"},${id})`;
  });
  redirect("/admin/inventory");
}

export async function resetDemoDataAction() {
  requireDemoMode();
  await requireAdmin();
  await resetDemoData();
  redirect("/admin/settings?demoReset=1");
}
