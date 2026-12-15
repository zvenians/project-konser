import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireCheckIn } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { consumeRateLimit } from "@/lib/security-rate-limit";
import { isDatabaseUnavailable } from "@/lib/database-policy";

const inputSchema = z
  .object({
    barcode: z.string().trim().min(3).max(512),
    rehearsal: z.boolean().default(false),
  })
  .strict();
const maxPayloadBytes = 2048;

async function readInput(request: Request) {
  const length = request.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > maxPayloadBytes))
    throw new RangeError("Payload too large");
  if (!request.body) throw new SyntaxError("Missing body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxPayloadBytes) {
        await reader.cancel();
        throw new RangeError("Payload too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return inputSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

export async function POST(request: Request) {
  try {
    const staff = await requireCheckIn();
    const demo = demoModeEnabled();
    const production =
      process.env.VERCEL_ENV === "production" ||
      (process.env.NODE_ENV === "production" &&
        process.env.VERCEL_ENV !== "preview");
    if (demo && production)
      return NextResponse.json(
        { code: "FORBIDDEN", message: "Akses ditolak." },
        { status: 403 },
      );
    const ip =
      request.headers
        .get("x-forwarded-for")
        ?.split(",")[0]
        ?.trim()
        .slice(0, 128) || "unknown";
    if (
      !(await consumeRateLimit({
        scope: "check-in-ip",
        keys: [ip],
        limit: 300,
        windowSeconds: 60,
      })) ||
      !(await consumeRateLimit({
        scope: "check-in-staff",
        keys: [staff.id],
        limit: 120,
        windowSeconds: 60,
      }))
    )
      return NextResponse.json(
        { code: "RATE_LIMITED", message: "Terlalu banyak permintaan." },
        { status: 429 },
      );
    let input: z.infer<typeof inputSchema>;
    try {
      input = await readInput(request);
    } catch (error) {
      return NextResponse.json(
        {
          code:
            error instanceof RangeError ? "PAYLOAD_TOO_LARGE" : "INVALID_INPUT",
          message: "Permintaan tidak valid.",
        },
        { status: error instanceof RangeError ? 413 : 400 },
      );
    }
    if (input.rehearsal && (!demo || staff.role !== "ADMIN"))
      return NextResponse.json(
        { code: "FORBIDDEN", message: "Akses ditolak." },
        { status: 403 },
      );
    const result = await db().begin(async (tx) => {
      async function denied(status: number, code: string, message: string) {
        await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES (${staff.id},${code === "CHECK_IN_CLOSED" ? code : "CHECK_IN_" + code},${randomUUID()},${tx.json({ code })})`;
        return { status, code, message };
      }
      const [ticket] = await tx`SELECT t.id,t.status,o.status AS order_status,
        i.admits_venue AND NOT i.email_only AND i.purchased_event=c.event_id AND (i.reserved_pool IS NULL OR i.reserved_pool=t.class_id) AS venue_admission,c.mode,(now()>=e.checkin_opens_at AND now()<e.checkin_closes_at) AS admission_open
        FROM ticket_inventory t
        JOIN ticket_classes c ON c.id=t.class_id
        JOIN events e ON e.id=c.event_id
        LEFT JOIN ticket_allocations a ON a.ticket_id=t.id
        LEFT JOIN order_items i ON i.id=a.item_id
        LEFT JOIN orders o ON o.id=i.order_id AND o.is_demo=${demo}
        WHERE t.barcode=${input.barcode} AND t.is_demo=${demo}
        FOR UPDATE OF t FOR SHARE OF e`;
      if (!ticket) return denied(404, "INVALID", "Kode tiket tidak dikenal.");
      const [existing] =
        await tx`SELECT checked_in_at FROM ticket_checkins WHERE ticket_id=${ticket.id}`;
      if (existing)
        return denied(
          409,
          "ALREADY_USED",
          "Tiket sudah digunakan untuk masuk.",
        );
      if (
        ticket.status !== "SOLD" ||
        ticket.order_status !== "CONFIRMED" ||
        ticket.venue_admission !== true
      )
        return denied(403, "DENIED", "Tiket tidak memiliki pesanan aktif.");
      if (input.rehearsal) {
        await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details)
          VALUES (${staff.id},'CHECK_IN_REHEARSAL',${ticket.id},${tx.json({ simulated: true, admission: false })})`;
        return {
          status: 200,
          code: "REHEARSAL",
          message: "Validasi latihan berhasil. Tiket belum digunakan.",
        };
      }
      if (!ticket.admission_open)
        return denied(
          403,
          "CHECK_IN_CLOSED",
          "Di luar jadwal check-in. Periksa waktu buka dan tutup dalam WIB.",
        );
      await tx`INSERT INTO ticket_checkins(ticket_id,checked_in_by) VALUES (${ticket.id},${staff.id})`;
      await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details)
        VALUES (${staff.id},${demo ? "DEMO_CHECK_IN" : "CHECK_IN"},${ticket.id},${tx.json({ simulated: demo })})`;
      return {
        status: 200,
        code: "SUCCESS",
        message: "Check-in berhasil. Tiket diterima.",
      };
    });
    return NextResponse.json(result, { status: result.status });
  } catch (error) {
    if (isDatabaseUnavailable(error))
      return NextResponse.json(
        {
          code: "SERVICE_UNAVAILABLE",
          message:
            "Koneksi data sementara terganggu. Periksa riwayat sebelum memindai ulang.",
        },
        { status: 503, headers: { "Retry-After": "5" } },
      );
    return NextResponse.json(
      { code: "FORBIDDEN", message: "Akses ditolak." },
      { status: 403 },
    );
  }
}
