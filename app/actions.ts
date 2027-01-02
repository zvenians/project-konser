"use server";

import { hash } from "bcryptjs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { deletePrivateObject, putPrivateObject } from "@/lib/private-storage";
import { redirect, unstable_rethrow } from "next/navigation";
import { headers } from "next/headers";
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
import {
  contributionTiers,
  livestreamPackages,
  venueClasses,
} from "@/lib/event";
import { cartTotal, reservationIsActive } from "@/lib/transactions";
import { demoCustomerEmail } from "@/lib/demo-identity";
import {
  guestDonationTokenHash,
  guestOrderTokenHash,
  newGuestToken,
  normalizePhone,
  setGuestDonationToken,
  setGuestOrderToken,
  tokenDigest,
} from "@/lib/guest";
import {
  enqueueDonationDelivery,
  processDeliveryJobs,
} from "@/lib/delivery-worker";
import { after } from "next/server";
import {
  assertPaymentWindow,
  parseMerchantPayment,
  parseTransactionFilters,
  QrisReviewError,
  transactionFilterQuery,
} from "@/lib/qris-review";
import { validatePaymentProof } from "@/lib/payment-proof";
import { cleanupUnreferencedPaymentProof } from "@/lib/payment-proof-cleanup";
import { orderAccessToken } from "@/lib/buyer-order";
import {
  ticketAvailability,
  type TicketCatalogRow,
} from "@/lib/ticket-availability";
import { issueStreamAccessCode } from "@/lib/stream-access-codes";
import { requireSalesReady } from "@/lib/production-readiness";
import { reservePdfPool } from "@/lib/shared-inventory";

import {
  CUSTOM_SLUG,
  CUSTOM_NAME,
  parseGiving,
  validAmount,
} from "@/lib/giving";
import { assertUatBuyerContact } from "@/lib/uat-contact";
import { consumeRateLimit } from "@/lib/security-rate-limit";

async function publicActionLimit(
  scope: string,
  destination: string,
  form: FormData,
) {
  if (String(form.get("website") ?? "").trim())
    throw new Error("INVALID_INPUT");
  const ip =
    (await headers()).get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown";
  for (const [keys, limit] of [
    [["ip", ip], 20],
    [["destination", destination], 10],
    [["global"], 200],
  ] as Array<[string[], number]>)
    if (!(await consumeRateLimit({ scope, keys, limit, windowSeconds: 900 })))
      throw new Error("RATE_LIMITED");
}

function checkoutFeedback(error: unknown) {
  unstable_rethrow(error);
  if (error instanceof z.ZodError || error instanceof SyntaxError)
    return "INVALID_INPUT";
  const code = error instanceof Error ? error.message : "";
  if (code === "INVALID_AMOUNT") return "INVALID_INPUT";
  if (
    [
      "UAT_CONTACT_NOT_ALLOWED",
      "INVALID_INPUT",
      "RATE_LIMITED",
      "ACTIVE_RESERVATION_LIMIT",
      "REQUEST_CONFLICT",
      "SALES_NOT_READY",
      "STOCK_UNAVAILABLE",
    ].includes(code)
  )
    return code;
  if (/Stok|Kelas tiket|Kapasitas|Batas paket/.test(code))
    return "STOCK_UNAVAILABLE";
  return "REQUEST_FAILED";
}

export async function reserveWithFeedback(
  _previous: string,
  form: FormData,
): Promise<string> {
  try {
    await reserve(form);
    return "";
  } catch (error) {
    return checkoutFeedback(error);
  }
}
export async function submitDonationWithFeedback(
  _previous: string,
  form: FormData,
): Promise<string> {
  try {
    await submitDonation(form);
    return "";
  } catch (error) {
    return checkoutFeedback(error);
  }
}

const officialCatalog = new Map(
  [
    ...venueClasses.map((item) => ({ ...item, mode: "VENUE" as const })),
    ...livestreamPackages.map((item) => ({
      ...item,
      mode: "LIVESTREAM" as const,
    })),
  ].map((item) => [`${item.mode}:${item.name}`, item]),
);

export async function demoLogin(form: FormData) {
  requireDemoMode();
  const role = z.enum(["customer", "admin", "finance"]).parse(form.get("role"));
  if (role !== "customer") {
    const expected = Buffer.from(process.env.DEMO_ADMIN_CODE ?? "");
    const supplied = Buffer.from(String(form.get("accessCode") ?? ""));
    const valid =
      expected.length > 0 &&
      supplied.length === expected.length &&
      timingSafeEqual(supplied, expected);
    if (!valid) throw new Error("Kode akses demo tidak valid.");
  }
  const [user] =
    role === "customer"
      ? await db()`INSERT INTO users(email,name,password_hash,role,is_demo)
        VALUES (${demoCustomerEmail()},'Demo Customer',${await hash(randomBytes(48).toString("base64url"), 12)},'CUSTOMER',true)
        RETURNING id`
      : await db()`SELECT id FROM users WHERE email=${DEMO_ACCOUNTS[role]} AND is_demo=true`;
  if (!user) throw new Error("Akun demo tidak tersedia.");
  await createSession(user.id);
  const next = form.get("next");
  redirect(
    role === "customer" && next === "/checkout"
      ? "/checkout"
      : role === "customer"
        ? "/account"
        : role === "finance"
          ? "/admin/transactions"
          : "/admin",
  );
}

export async function logout() {
  await endSession();
  redirect("/");
}

export async function reserve(form: FormData) {
  const demo = demoModeEnabled();
  const buyer = z
    .object({
      name: z.string().trim().min(2).max(100),
      phone: z.string().trim().min(8).max(30),
      email: z.preprocess(
        (value) => (value === "" ? undefined : value),
        z.email().max(254).optional(),
      ),
    })
    .parse({
      name: form.get("name"),
      phone: form.get("phone"),
      email: form.get("email"),
    });
  const phone = normalizePhone(buyer.phone);
  const email = buyer.email?.toLowerCase() ?? null;
  assertUatBuyerContact(phone, email);
  const guestToken = form.get("recoveryToken")
    ? z
        .string()
        .regex(/^[A-Za-z0-9_-]{43}$/)
        .parse(form.get("recoveryToken"))
    : newGuestToken();
  await publicActionLimit("checkout", phone, form);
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
  const requestHash = createHash("sha256")
    .update(
      JSON.stringify({
        buyer: { ...buyer, phone, email },
        items: [...items].sort((a, b) => a.classId.localeCompare(b.classId)),
      }),
    )
    .digest("hex");
  const sql = db();
  const [recovered] =
    await sql`SELECT id,guest_token_hash,request_hash,is_demo FROM orders WHERE idempotency_key=${key}`;
  if (recovered) {
    if (
      recovered.is_demo !== demo ||
      recovered.guest_token_hash !== tokenDigest(guestToken) ||
      recovered.request_hash !== requestHash
    )
      throw new Error("REQUEST_CONFLICT");
    await setGuestOrderToken(guestToken);
    redirect(
      `/orders/${recovered.id}?access=${encodeURIComponent(guestToken)}`,
    );
  }
  let createdOrderId = "";
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${"checkout-key:" + key}))`;
    const [previous] =
      await tx`SELECT id,guest_token_hash,request_hash,is_demo FROM orders WHERE idempotency_key=${key}`;
    if (previous) {
      if (
        previous.is_demo !== demo ||
        previous.guest_token_hash !== tokenDigest(guestToken) ||
        previous.request_hash !== requestHash
      )
        throw new Error("REQUEST_CONFLICT");
      createdOrderId = previous.id;
      return;
    }
    await tx`SELECT pg_advisory_xact_lock(hashtext(${"checkout-buyer:" + phone}))`;
    const [active] =
      await tx`SELECT count(*)::int AS total FROM orders WHERE buyer_phone=${phone} AND is_demo=${demo} AND status IN ('PENDING','PAYMENT_REVIEW','PAYMENT_REJECTED')`;
    if (active.total >= 3) throw new Error("ACTIVE_RESERVATION_LIMIT");
    const allocations: { itemId: string; ticketId: string }[] = [];
    const prepared: {
      classId: string;
      quantity: number;
      price: number;
      ticketIds: string[];
      eventId: string;
      mode: string;
      emailOnly: boolean;
    }[] = [];
    await tx`SELECT id FROM ticket_classes WHERE id IN ${tx(items.map((item) => item.classId))} ORDER BY id FOR UPDATE`;
    const checkedModes = new Set<string>();
    for (const item of [...items].sort((a, b) =>
      a.classId.localeCompare(b.classId),
    )) {
      const [ticketClass] =
        await tx`SELECT c.* FROM ticket_classes c WHERE c.id=${item.classId} FOR UPDATE OF c`;
      if (
        !ticketClass?.sale_enabled ||
        item.quantity > ticketClass.max_per_order
      )
        throw new Error("Kelas tiket belum tersedia.");
      if (!demo && !checkedModes.has(ticketClass.mode)) {
        await requireSalesReady(ticketClass.mode, tx);
        checkedModes.add(ticketClass.mode);
      }
      const official = officialCatalog.get(
        `${ticketClass.mode}:${ticketClass.name}`,
      );
      if (!official || Number(ticketClass.price) !== official.price)
        throw new Error("Katalog tiket tidak sesuai konfigurasi resmi.");
      if (
        ticketClass.mode === "VENUE" &&
        Number(ticketClass.capacity) !==
          Number("capacity" in official ? official.capacity : 0)
      )
        throw new Error("Kapasitas tiket tidak sesuai konfigurasi resmi.");

      if (ticketClass.mode === "LIVESTREAM") {
        if (ticketClass.purchase_limit !== null) {
          const [usage] =
            await tx`SELECT coalesce(sum(i.quantity),0)::integer AS total FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.class_id=${item.classId} AND o.is_demo=${demo} AND o.status IN ('PENDING','PAYMENT_REVIEW','PAYMENT_REJECTED','CONFIRMED')`;
          if (
            item.quantity + Number(usage.total) >
            Number(ticketClass.purchase_limit)
          )
            throw new Error("Batas paket livestream sudah tercapai.");
        }
      }
      let ticketIds: string[] = [];
      if (ticketClass.mode === "VENUE" || (!demo && !ticketClass.email_only)) {
        ticketIds = await reservePdfPool(
          tx,
          ticketClass as {
            pdf_class_id: string | null;
            pdf_units_per_unit: number | null;
            venue_admission: boolean | null;
          },
          item.quantity,
          demo,
        );
      }
      prepared.push({
        classId: item.classId,
        quantity: item.quantity,
        price: Number(ticketClass.price),
        ticketIds,
        eventId: ticketClass.event_id,
        mode: ticketClass.mode,
        emailOnly:
          ticketClass.mode === "LIVESTREAM" && ticketClass.email_only === true,
      });
    }
    if (prepared.some((item) => item.mode === "LIVESTREAM") && !email)
      throw new Error("Email wajib untuk pesanan livestream.");
    const total = cartTotal(prepared);
    const [order] =
      await tx`INSERT INTO orders(user_id,idempotency_key,request_hash,total,expires_at,is_demo,buyer_name,buyer_phone,buyer_email,guest_token_hash,locale) VALUES (NULL,${key},${requestHash},${total},now()+interval '24 hours',${demo},${buyer.name},${phone},${email},${tokenDigest(guestToken)},${form.get("locale") === "en" ? "en" : "id"}) RETURNING id`;
    createdOrderId = order.id;
    for (const item of prepared) {
      const [orderItem] =
        await tx`INSERT INTO order_items(order_id,class_id,quantity,unit_price,email_only) VALUES (${order.id},${item.classId},${item.quantity},${item.price},${item.emailOnly}) RETURNING id`;
      if (item.ticketIds.length)
        await tx`UPDATE order_items SET reserved_units=${item.ticketIds.length},reserved_pool=(SELECT class_id FROM ticket_inventory WHERE id=${item.ticketIds[0]}) WHERE id=${orderItem.id}`;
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
  dispatchPaymentMail({ orderId: createdOrderId });
  await setGuestOrderToken(guestToken);
  redirect(
    `/orders/${createdOrderId}?access=${encodeURIComponent(guestToken)}`,
  );
}

export async function simulateDemoPayment(form: FormData) {
  requireDemoMode();
  const user = await currentUser();
  const tokenHash = await guestOrderTokenHash();
  if (user && !user.is_demo) throw new Error("Akun ini bukan akun demo.");
  const orderId = z.uuid().parse(form.get("orderId"));
  const outcome = z
    .enum(["SUCCESS", "FAILED", "CANCELLED"])
    .parse(form.get("outcome"));
  const result = await db().begin(async (tx) => {
    const [order] =
      await tx`SELECT id,user_id,status,total,expires_at,buyer_phone,buyer_email FROM orders WHERE id=${orderId} AND is_demo=true AND ((${user?.id ?? null}::uuid IS NOT NULL AND user_id=${user?.id ?? null}) OR (${tokenHash}::text IS NOT NULL AND guest_token_hash=${tokenHash})) FOR UPDATE`;
    if (!order) throw new Error("Pesanan demo tidak ditemukan.");
    const [existing] =
      await tx`SELECT outcome FROM demo_payments WHERE order_id=${orderId}`;
    if (existing) {
      if (existing.outcome !== outcome)
        throw new Error("Hasil pembayaran demo sudah ditetapkan.");
      return { expired: false };
    }
    if (order.status !== "PENDING")
      throw new Error("Pesanan demo sudah diproses.");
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
      const tickets =
        await tx`SELECT t.id,c.name FROM ticket_inventory t JOIN ticket_allocations a ON a.ticket_id=t.id JOIN order_items i ON i.id=a.item_id JOIN ticket_classes c ON c.id=i.class_id WHERE i.order_id=${orderId}`;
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
      if (order.buyer_phone)
        await tx`INSERT INTO delivery_jobs(order_id,channel,kind,recipient,status) VALUES (${orderId},'WHATSAPP','ORDER_FULFILLMENT',${order.buyer_phone},'SIMULATED') ON CONFLICT DO NOTHING`;
      if (order.buyer_email)
        await tx`INSERT INTO delivery_jobs(order_id,channel,kind,recipient,status) VALUES (${orderId},'EMAIL','ORDER_FULFILLMENT',${order.buyer_email},'SIMULATED') ON CONFLICT DO NOTHING`;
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
  if (result.expired)
    throw new Error("Reservasi demo sudah kedaluwarsa. Stok telah dipulihkan.");
  redirect(`/orders/${orderId}?payment=${outcome.toLowerCase()}`);
}

async function storePaymentProof(
  file: File,
  source: "orders" | "donations",
  id: string,
) {
  const extension =
    file.type === "image/png"
      ? "png"
      : file.type === "image/webp"
        ? "webp"
        : "jpg";
  try {
    return await putPrivateObject(
      `payment-proofs/${source}/${id}/${randomBytes(16).toString("hex")}.${extension}`,
      new Uint8Array(await file.arrayBuffer()),
      { contentType: file.type },
    );
  } catch {
    throw new Error("STORAGE_UNAVAILABLE");
  }
}

function paymentAccessToken(form: FormData) {
  const values = form.getAll("accessToken");
  if (!values.length) return undefined;
  const token = values.length === 1 ? orderAccessToken(values[0]) : undefined;
  if (!token) throw new Error("INVALID_INPUT");
  return token;
}

async function paymentProof(form: FormData) {
  try {
    return await validatePaymentProof(form.get("proof"));
  } catch {
    throw new Error("INVALID_PROOF");
  }
}

// Jobs are committed with the transaction. The cron recovers interrupted dispatch.
function dispatchPaymentMail(
  scope: { orderId: string } | { donationId: string },
) {
  if (
    process.env.REAL_TRANSACTIONS_ENABLED !== "true" ||
    process.env.UAT_MODE === "true"
  )
    return;
  after(async () => {
    await processDeliveryJobs(3, scope).catch(() =>
      console.error("Pending payment mail will retry from outbox"),
    );
  });
}

async function proofWithFeedback(
  source: "orders" | "donations",
  form: FormData,
) {
  try {
    if (source === "orders") await submitPaymentProof(form);
    else await submitDonationProof(form);
  } catch (error) {
    unstable_rethrow(error);
    const id = z
      .uuid()
      .safeParse(form.get(source === "orders" ? "orderId" : "donationId"));
    if (!id.success) redirect("/");
    const code =
      error instanceof Error &&
      [
        "INVALID_PROOF",
        "STORAGE_UNAVAILABLE",
        "PAYMENT_UNAVAILABLE",
        "REVIEW_REQUIRED",
      ].includes(error.message)
        ? error.message
        : "REQUEST_FAILED";
    const token =
      form.getAll("accessToken").length === 1
        ? orderAccessToken(form.get("accessToken"))
        : undefined;
    redirect(
      `/${source}/${id.data}?proofError=${code}${token ? `&access=${encodeURIComponent(token)}` : ""}`,
    );
  }
}

export async function submitPaymentProofWithFeedback(form: FormData) {
  await proofWithFeedback("orders", form);
}

export async function submitDonationProofWithFeedback(form: FormData) {
  await proofWithFeedback("donations", form);
}

export async function submitPaymentProof(form: FormData) {
  if (demoModeEnabled())
    throw new Error("Unggah bukti tidak tersedia dalam mode demo.");
  const orderId = z.uuid().parse(form.get("orderId"));
  const user = await currentUser();
  const accessToken = paymentAccessToken(form);
  const tokenHash = accessToken
    ? tokenDigest(accessToken)
    : await guestOrderTokenHash();
  if (!tokenHash && !user) throw new Error("Akses pesanan tidak valid.");
  const proof = await paymentProof(form);
  const [owned] =
    await db()`SELECT id,status,expires_at FROM orders WHERE id=${orderId} AND is_demo=${demoModeEnabled()} AND ((guest_token_hash=${tokenHash} AND guest_access_expires_at>now() AND guest_access_revoked_at IS NULL) OR (${user?.id ?? null}::uuid IS NOT NULL AND user_id=${user?.id ?? null}))`;
  if (
    !owned ||
    !["PENDING", "PAYMENT_REJECTED"].includes(owned.status) ||
    new Date(owned.expires_at) <= new Date()
  )
    throw new Error("PAYMENT_UNAVAILABLE");
  const blob = await storePaymentProof(proof, "orders", orderId);
  try {
    await db().begin(async (tx) => {
      const [order] =
        await tx`SELECT id,status FROM orders WHERE id=${orderId} AND is_demo=${demoModeEnabled()} AND ((guest_token_hash=${tokenHash} AND guest_access_expires_at>now() AND guest_access_revoked_at IS NULL) OR (${user?.id ?? null}::uuid IS NOT NULL AND user_id=${user?.id ?? null})) AND expires_at>now() FOR UPDATE`;
      if (!order || !["PENDING", "PAYMENT_REJECTED"].includes(order.status))
        throw new Error("PAYMENT_UNAVAILABLE");
      await tx`INSERT INTO payment_submissions(source_type,source_id,receipt_file_key,receipt_name,receipt_mime,receipt_size) VALUES ('ORDER',${orderId},${blob.key},${proof.name.slice(0, 180)},${proof.type},${proof.size})`;
      await tx`UPDATE orders SET status='PAYMENT_REVIEW',payment_url=NULL,payment_reference=NULL WHERE id=${orderId}`;
      await tx`INSERT INTO order_status_history(order_id,from_status,to_status) VALUES (${orderId},${order.status},'PAYMENT_REVIEW')`;
    });
  } catch (error) {
    await cleanupUnreferencedPaymentProof(db, "ORDER", orderId, blob.key, () =>
      deletePrivateObject(blob.key),
    );
    throw error;
  }
  dispatchPaymentMail({ orderId });
  redirect(
    `/orders/${orderId}?submitted=1${accessToken ? `&access=${encodeURIComponent(accessToken)}` : ""}`,
  );
}

export async function submitDonationProof(form: FormData) {
  if (demoModeEnabled())
    throw new Error("Unggah bukti tidak tersedia dalam mode demo.");
  const donationId = z.uuid().parse(form.get("donationId"));
  const user = await currentUser();
  const accessToken = paymentAccessToken(form);
  const tokenHash = accessToken
    ? tokenDigest(accessToken)
    : await guestDonationTokenHash();
  if (!tokenHash && !user) throw new Error("Akses donasi tidak valid.");
  const proof = await paymentProof(form);
  const [owned] =
    await db()`SELECT id,status,expires_at FROM donations WHERE id=${donationId} AND is_demo=${demoModeEnabled()} AND ((guest_token_hash=${tokenHash} AND guest_access_expires_at>now() AND guest_access_revoked_at IS NULL) OR (${user?.id ?? null}::uuid IS NOT NULL AND user_id=${user?.id ?? null}))`;
  if (
    !owned ||
    !["PENDING", "REJECTED"].includes(owned.status) ||
    new Date(owned.expires_at) <= new Date()
  )
    throw new Error("PAYMENT_UNAVAILABLE");
  const blob = await storePaymentProof(proof, "donations", donationId);
  try {
    await db().begin(async (tx) => {
      const [donation] =
        await tx`SELECT id,status FROM donations WHERE id=${donationId} AND is_demo=${demoModeEnabled()} AND ((guest_token_hash=${tokenHash} AND guest_access_expires_at>now() AND guest_access_revoked_at IS NULL) OR (${user?.id ?? null}::uuid IS NOT NULL AND user_id=${user?.id ?? null})) AND expires_at>now() FOR UPDATE`;
      if (!donation || !["PENDING", "REJECTED"].includes(donation.status))
        throw new Error("PAYMENT_UNAVAILABLE");
      await tx`INSERT INTO payment_submissions(source_type,source_id,receipt_file_key,receipt_name,receipt_mime,receipt_size) VALUES ('DONATION',${donationId},${blob.key},${proof.name.slice(0, 180)},${proof.type},${proof.size})`;
      await tx`UPDATE donations SET status='PENDING' WHERE id=${donationId}`;
    });
  } catch (error) {
    await cleanupUnreferencedPaymentProof(
      db,
      "DONATION",
      donationId,
      blob.key,
      () => deletePrivateObject(blob.key),
    );
    throw error;
  }
  dispatchPaymentMail({ donationId });
  redirect(
    `/donations/${donationId}?submitted=1${accessToken ? `&access=${encodeURIComponent(accessToken)}` : ""}`,
  );
}

function donationSelection(form: FormData) {
  const tiers = form.getAll("tier");
  const amounts = form.getAll("amount");
  const tier = tiers[0];
  if (tiers.length !== 1 || typeof tier !== "string")
    throw new Error("INVALID_INPUT");
  if (amounts.length !== 1 || !validAmount(amounts[0]))
    throw new Error("INVALID_AMOUNT");
  const amount = Number(amounts[0]);
  const custom = tier === CUSTOM_SLUG;
  if (
    !custom &&
    !contributionTiers.some(
      (item) => item.name === tier && item.price === amount,
    )
  )
    throw new Error("INVALID_INPUT");
  const program = custom ? CUSTOM_NAME : tier;
  const slug = custom
    ? CUSTOM_SLUG
    : program.toLowerCase().replaceAll(" ", "-");
  return { tier, amount, custom, program, slug };
}

export async function submitDemoDonation(form: FormData) {
  requireDemoMode();
  const user = await currentUser();
  if (user && !user.is_demo) throw new Error("Akun ini bukan akun demo.");
  const { amount, custom, program, slug } = donationSelection(form);
  const name = z.string().trim().min(2).max(100).parse(form.get("name"));
  const key = z.uuid().parse(form.get("idempotencyKey"));
  const token = newGuestToken();
  const reference = `DEMO-DONATION-${key}`;
  const [campaign] =
    await db()`SELECT id FROM donation_campaigns ORDER BY id LIMIT 1`;
  const [donation] = await db().begin(async (tx) => {
    if (custom) await checkGivingLimits(tx, amount);
    return tx`INSERT INTO donations(guest_token_hash,campaign_id,user_id,donor_name,amount,contribution_tier,program_slug,price_mode,payment_reference,bank_reference,anonymous,status,verified_at,is_demo)
    VALUES (${tokenDigest(token)},${campaign.id},${user?.id ?? null},${name},${amount},${program},${slug},${custom ? "CUSTOM_AMOUNT" : "FIXED_AMOUNT"},${reference},${`SIMULATED-${key}`},${form.get("anonymous") === "on"},'VERIFIED',now(),true)
    ON CONFLICT(payment_reference) DO NOTHING RETURNING id`;
  });
  if (!donation) throw new Error("REQUEST_CONFLICT");
  await setGuestDonationToken(token);
  redirect(`/donations/${donation.id}?demo=1`);
}

export async function releaseExpired(form: FormData) {
  await requireAdmin();
  if (form.get("confirmed") !== "on") return;
  const count = await expireReservations();
  redirect("/admin/transactions?released=" + count);
}

export async function cancelOrder(form: FormData) {
  const user = await requireUser();
  const id = z.uuid().parse(form.get("orderId"));
  await db().begin(async (tx) => {
    const [order] =
      await tx`UPDATE orders SET status='CANCELLED' WHERE id=${id} AND user_id=${user.id} AND is_demo=${demoModeEnabled()} AND status='PENDING' RETURNING id`;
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
    const [order] =
      await tx`SELECT total,status,buyer_phone,buyer_email,created_at,expires_at FROM orders WHERE id=${id} AND is_demo=${demo} FOR UPDATE`;
    if (!order || order.status !== "PAYMENT_REVIEW")
      throw new QrisReviewError("ALREADY_REVIEWED");
    if (payment) {
      const [clock] = await tx`SELECT clock_timestamp() AS checked_at`;
      assertPaymentWindow(
        payment.paidAt,
        new Date(order.created_at),
        new Date(order.expires_at),
        new Date(clock.checked_at),
        form.get("boundaryConfirmed") === "on",
        payment.precision,
      );
    }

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
    if (Number(order.total) !== payment.receivedAmount)
      throw new QrisReviewError("AMOUNT_MISMATCH");
    await tx`INSERT INTO bank_receipts(bank_reference,amount,source_type,source_id,recorded_by,merchant_paid_at)
      VALUES (${payment.bankReference},${payment.receivedAmount},'ORDER',${id},${admin.id},${payment.paidAt})`;

    const items =
      await tx`SELECT i.id,i.class_id,i.quantity,i.email_only,i.purchased_mode AS mode,i.reserved_pool AS pdf_class_id,(i.reserved_units::numeric/i.quantity) AS pdf_units_per_unit FROM order_items i
      JOIN ticket_classes c ON c.id=i.class_id WHERE i.order_id=${id}`;
    const venue = new Map(
      items
        .filter((item) => !item.email_only)
        .map((item) => [
          item.id,
          {
            classId: item.pdf_class_id,
            quantity:
              Number(item.quantity) * Number(item.pdf_units_per_unit ?? 0),
          },
        ]),
    );
    if (
      items.some(
        (item) =>
          !item.email_only && (!item.pdf_class_id || !item.pdf_units_per_unit),
      )
    )
      throw new QrisReviewError("STOCK_CONFLICT");
    const locked =
      await tx`SELECT a.item_id,t.id AS ticket_id,t.class_id,t.status,t.is_demo FROM ticket_allocations a
      JOIN order_items i ON i.id=a.item_id JOIN ticket_inventory t ON t.id=a.ticket_id
      WHERE i.order_id=${id} ORDER BY t.id FOR UPDATE OF t`;
    for (const ticket of locked) {
      const item = venue.get(ticket.item_id);
      if (
        !item ||
        item.classId !== ticket.class_id ||
        ticket.status !== "RESERVED" ||
        ticket.is_demo !== demo
      )
        throw new QrisReviewError("STOCK_CONFLICT");
      item.quantity--;
    }
    if (
      items.length === 0 ||
      [...venue.values()].some((item) => item.quantity !== 0)
    )
      throw new QrisReviewError("STOCK_CONFLICT");
    if (locked.length)
      await tx`UPDATE ticket_inventory SET status='SOLD' WHERE id IN ${tx(locked.map((ticket) => ticket.ticket_id))}`;
    await tx`UPDATE orders SET status='CONFIRMED',paid_at=${payment.paidAt},payment_reference=${payment.bankReference} WHERE id=${id}`;
    await tx`UPDATE stream_entitlements SET active=true WHERE order_id=${id} AND revoked_at IS NULL`;
    const streaming = items.some((item) => item.mode === "LIVESTREAM");
    if (streaming && order.buyer_email) {
      // The outbox can retry code preparation independently of the paid order.
      await tx
        .savepoint(async (sub) =>
          issueStreamAccessCode(sub as unknown as typeof tx, id),
        )
        .catch(() =>
          console.warn("Stream code preparation deferred to email worker"),
        );
      await tx`INSERT INTO delivery_jobs(order_id,channel,kind,recipient) VALUES (${id},'EMAIL','STREAM_ACCESS',${order.buyer_email}) ON CONFLICT DO NOTHING`;
    }
    await tx`INSERT INTO order_status_history(order_id,actor_id,from_status,to_status) VALUES (${id},${admin.id},'PAYMENT_REVIEW','CONFIRMED')`;
    for (const [channel, recipient] of [
      ["WHATSAPP", order.buyer_phone],
      ["EMAIL", order.buyer_email],
    ]) {
      if (recipient && (channel === "WHATSAPP" || !streaming || locked.length))
        await tx`INSERT INTO delivery_jobs(order_id,channel,kind,recipient) VALUES (${id},${channel},'ORDER_FULFILLMENT',${recipient}) ON CONFLICT(order_id,channel,kind,recipient) DO NOTHING`;
    }
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${admin.id},'CONFIRM_ORDER',${id},${tx.json({ ...payment, paidAt: payment.paidAt.toISOString(), boundaryConfirmed: form.get("boundaryConfirmed") === "on" })})`;
  });
  after(async () => {
    await processDeliveryJobs(3, { orderId: id }).catch(() =>
      console.error("Order delivery will retry from outbox"),
    );
  });
}

function parseReviewReason(form: FormData) {
  const reason = z
    .string()
    .trim()
    .min(8)
    .max(500)
    .safeParse(form.get("rejectionReason"));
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
    const [donation] =
      await tx`SELECT amount,status,created_at,expires_at FROM donations WHERE id=${id} AND is_demo=${demo} FOR UPDATE`;
    if (!donation || donation.status !== "PENDING")
      throw new QrisReviewError("ALREADY_REVIEWED");
    if (payment) {
      const [clock] = await tx`SELECT clock_timestamp() AS checked_at`;
      assertPaymentWindow(
        payment.paidAt,
        new Date(donation.created_at),
        new Date(donation.expires_at),
        new Date(clock.checked_at),
        form.get("boundaryConfirmed") === "on",
        payment.precision,
      );
    }
    if (payment && Number(donation.amount) !== payment.receivedAmount)
      throw new QrisReviewError("AMOUNT_MISMATCH");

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
    await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${admin.id},'VERIFY_DONATION',${id},${tx.json({ ...payment, paidAt: payment.paidAt.toISOString(), boundaryConfirmed: form.get("boundaryConfirmed") === "on" })})`;
  });
  if (!payment) dispatchPaymentMail({ donationId: id });
  if (payment)
    after(async () => {
      await processDeliveryJobs(3, { donationId: id }).catch(() =>
        console.error("Donation delivery will retry from outbox"),
      );
    });
}

export async function reviewQrisPayment(_previous: string, form: FormData) {
  const id = z.uuid().safeParse(form.get("sourceId"));
  const source = form.get("sourceType");
  const decision = form.get("decision");
  if (
    !id.success ||
    (source !== "ORDER" && source !== "DONATION") ||
    (decision !== "approve" && decision !== "reject")
  )
    return "INVALID_REVIEW";
  try {
    if (source === "ORDER") await reviewQrisOrder(form, decision === "approve");
    else await reviewQrisDonation(form, decision === "approve");
  } catch (error) {
    if (error instanceof QrisReviewError) return error.message;
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "23505" &&
      "constraint_name" in error &&
      [
        "qris_reference_claims_pkey",
        "bank_receipts_pkey",
        "payment_submissions_qris_reference_key",
      ].includes(String(error.constraint_name))
    )
      return "DUPLICATE_REFERENCE";
    if (error instanceof Error && "code" in error) {
      if (
        error.code === "23505" &&
        error.message.includes("Merchant details differ")
      )
        return "RECOVERY_MISMATCH";
      if (
        error.code === "23505" &&
        error.message.includes("Reference reserved")
      )
        return "DUPLICATE_REFERENCE";
      if (["40001", "40P01", "55P03", "57014"].includes(String(error.code)))
        return "SERVICE_RETRY";
    }
    console.error("finance.review_uncertain", source, decision);
    return "REVIEW_UNCERTAIN";
  }
  const filter = String(form.get("returnFilters") ?? "").slice(0, 800);
  const query = transactionFilterQuery(
    parseTransactionFilters(Object.fromEntries(new URLSearchParams(filter))),
  );
  redirect(
    "/admin/transactions/" + id.data + "?" + query + "&result=" + decision,
  );
}

async function checkGivingLimits(
  sql: import("postgres").TransactionSql,
  amount: number,
) {
  const [setting] =
    await sql`SELECT value FROM site_settings WHERE key='giving' FOR SHARE`;
  const value =
    typeof setting?.value === "string"
      ? JSON.parse(setting.value)
      : setting?.value;
  if (value?.custom !== true || value.min == null || value.max == null)
    throw new Error("INVALID_AMOUNT");
  const config = parseGiving(value);
  if (!config.custom || !validAmount(amount, config.min, config.max))
    throw new Error("INVALID_AMOUNT");
}
export async function submitDonation(form: FormData) {
  if (demoModeEnabled()) throw new Error("DEMO_ONLY");
  const { tier, amount, custom, program, slug } = donationSelection(form);
  const name = z.string().trim().min(2).max(100).parse(form.get("name"));
  const phone = normalizePhone(
    z.string().trim().min(8).max(30).parse(form.get("phone")),
  );
  const email = z
    .preprocess(
      (value) => (value === "" ? undefined : value),
      z.email().max(254).optional(),
    )
    .parse(form.get("email"));
  assertUatBuyerContact(phone, email);
  const guestToken = form.get("recoveryToken")
    ? z
        .string()
        .regex(/^[A-Za-z0-9_-]{43}$/)
        .parse(form.get("recoveryToken"))
    : newGuestToken();
  const key = z.uuid().parse(form.get("idempotencyKey"));
  const requestHash = createHash("sha256")
    .update(
      JSON.stringify({
        name,
        phone,
        email: email?.toLowerCase() ?? null,
        amount,
        tier,
        anonymous: form.get("anonymous") === "on",
      }),
    )
    .digest("hex");
  await publicActionLimit("donation", phone, form);
  const [recovered] =
    await db()`SELECT id,request_hash,guest_token_hash FROM donations WHERE idempotency_key=${key} AND is_demo=false`;
  if (recovered) {
    if (
      recovered.request_hash !== requestHash ||
      recovered.guest_token_hash !== tokenDigest(guestToken)
    )
      throw new Error("REQUEST_CONFLICT");
    await setGuestDonationToken(guestToken);
    redirect(
      `/donations/${recovered.id}?access=${encodeURIComponent(guestToken)}`,
    );
  }
  if (!demoModeEnabled()) await requireSalesReady("DONATION");
  const [campaign] =
    await db()`SELECT id FROM donation_campaigns ORDER BY id LIMIT 1`;
  if (!campaign) throw new Error("Program donasi belum dibuka.");
  const donation = await db().begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${"donation-key:" + key}))`;
    const [previous] =
      await tx`SELECT id,request_hash,guest_token_hash FROM donations WHERE idempotency_key=${key} AND is_demo=false`;
    if (previous) {
      if (
        previous.request_hash !== requestHash ||
        previous.guest_token_hash !== tokenDigest(guestToken)
      )
        throw new Error("REQUEST_CONFLICT");
      return previous;
    }
    if (custom) await checkGivingLimits(tx, amount);
    await tx`SELECT pg_advisory_xact_lock(hashtext(${"donation-buyer:" + phone}))`;
    const [active] =
      await tx`SELECT count(*)::int AS total FROM donations WHERE donor_phone=${phone} AND is_demo=false AND status IN ('PENDING','REJECTED') AND expires_at>now()`;
    if (active.total >= 3) throw new Error("ACTIVE_RESERVATION_LIMIT");
    const [row] =
      await tx`INSERT INTO donations(campaign_id,idempotency_key,request_hash,donor_name,donor_phone,donor_email,guest_token_hash,amount,contribution_tier,program_slug,price_mode,locale,anonymous) VALUES (${campaign.id},${key},${requestHash},${name},${phone},${email?.toLowerCase() ?? null},${tokenDigest(guestToken)},${amount},${program},${slug},${custom ? "CUSTOM_AMOUNT" : "FIXED_AMOUNT"},${form.get("locale") === "en" ? "en" : "id"},${form.get("anonymous") === "on"}) RETURNING id`;
    return row;
  });
  dispatchPaymentMail({ donationId: donation.id });
  await setGuestDonationToken(guestToken);
  redirect(
    `/donations/${donation.id}?access=${encodeURIComponent(guestToken)}`,
  );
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
      await tx`SELECT c.mode FROM ticket_classes c WHERE c.id=${id} FOR UPDATE OF c`;
    if (!row) throw new Error("Kelas tiket tidak ditemukan.");
    if (enabled && !demoModeEnabled()) await requireSalesReady(row.mode, tx);
    if (enabled && row.mode === "VENUE") {
      const [stock] =
        await tx`SELECT count(*)::integer AS total FROM ticket_inventory WHERE class_id=${id} AND status='AVAILABLE' AND is_demo=${demoModeEnabled()}`;
      if (stock.total === 0) throw new Error("Belum ada PDF terverifikasi.");
    }
    if (enabled && row.mode === "LIVESTREAM") {
      const [mapping] = await tx<
        TicketCatalogRow[]
      >`SELECT c.*, (SELECT count(*)::int FROM ticket_inventory WHERE class_id=c.pdf_class_id AND status='AVAILABLE' AND is_demo=${demoModeEnabled()}) AS inventory_available,
        (SELECT coalesce(sum(i.quantity),0)::int FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.class_id=c.id AND o.is_demo=${demoModeEnabled()} AND o.status IN ('PENDING','PAYMENT_REVIEW','PAYMENT_REJECTED','CONFIRMED')) AS stream_reserved FROM ticket_classes c WHERE c.id=${id}`;
      const availability = ticketAvailability(
        { ...mapping, sale_enabled: true },
        true,
      );
      if (!availability.active)
        throw new Error(availability.blockers.join(","));
    }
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
