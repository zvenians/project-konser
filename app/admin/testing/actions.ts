"use server";

import { productionReadiness } from "@/lib/production-readiness";
import { getLocale } from "@/lib/i18n";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import {
  assertUatDatabase,
  readUatRefillProgress,
  refillUatReserveChunk,
  requireUatAdmin,
} from "@/lib/uat-refill";
import type { UatRefillProgress } from "@/lib/uat-refill";
import { venueClasses } from "@/lib/event";

export type UatTestingSnapshot = {
  capturedAt: string;
  packages: { id: string; name: string; mode: string }[];
  roles: { name: string; count: number }[];
  inventory: {
    id: string;
    name: string;
    capacity: number;
    available: number;
    reserved: number;
    sold: number;
    voided: number;
    reserve: number;
  }[];
  orders: { name: string; count: number }[];
  donations: { name: string; count: number }[];
  deliveries: { name: string; count: number }[];
  checkins: number;
  refill: UatRefillProgress;
  history: {
    id: string;
    action: string;
    recordedAt: string;
    result: string;
    checks: { name: string; result: string; observed: number }[];
  }[];
};

export async function getUatTestingSnapshot(): Promise<UatTestingSnapshot> {
  const actor = await requireUatAdmin();
  return db().begin(async (tx) => {
    await assertUatDatabase(tx, actor.id);
    const roles =
      await tx`SELECT role AS name,count(*)::int AS count FROM users WHERE NOT is_demo GROUP BY role ORDER BY role`;
    const inventory = await tx`SELECT c.id,c.name,c.capacity,
      count(t.id) FILTER (WHERE t.status='AVAILABLE')::int AS available,
      count(t.id) FILTER (WHERE t.status='RESERVED')::int AS reserved,
      count(t.id) FILTER (WHERE t.status='SOLD')::int AS sold,
      count(t.id) FILTER (WHERE t.status='VOIDED')::int AS voided,
      (SELECT count(*)::int FROM uat_stock_reserve r WHERE r.class_id=c.id AND r.activated_at IS NULL) AS reserve
      FROM ticket_classes c LEFT JOIN ticket_inventory t ON t.class_id=c.id AND NOT t.is_demo
      WHERE c.mode='VENUE' GROUP BY c.id ORDER BY c.price DESC`;
    const orders =
      await tx`SELECT status AS name,count(*)::int AS count FROM orders WHERE NOT is_demo GROUP BY status ORDER BY status`;
    const donations =
      await tx`SELECT status AS name,count(*)::int AS count FROM donations WHERE NOT is_demo GROUP BY status ORDER BY status`;
    const deliveries =
      await tx`SELECT status AS name,count(*)::int AS count FROM delivery_jobs GROUP BY status ORDER BY status`;
    const [checkins] =
      await tx`SELECT count(*)::int AS count FROM ticket_checkins c JOIN ticket_inventory t ON t.id=c.ticket_id WHERE NOT t.is_demo AND t.status='SOLD'`;
    const history =
      await tx`SELECT id::text,action,created_at,details FROM audit_logs
      WHERE action IN ('UAT_TEST_CHECK','UAT_REFILL','UAT_RESET','UAT_INVENTORY_SIMULATION') ORDER BY id DESC LIMIT 30`;
    const groups = (rows: typeof roles) =>
      rows.map((row) => ({ name: String(row.name), count: Number(row.count) }));
    return {
      capturedAt: new Date().toISOString(),
      packages: (
        await tx`SELECT id,name,mode FROM ticket_classes ORDER BY price DESC`
      ).map((row) => ({
        id: String(row.id),
        name: String(row.name),
        mode: String(row.mode),
      })),
      roles: groups(roles),
      orders: groups(orders),
      donations: groups(donations),
      deliveries: groups(deliveries),
      inventory: inventory.map((row) => ({
        id: String(row.id),
        name: String(row.name),
        capacity: Number(row.capacity),
        available: Number(row.available),
        reserved: Number(row.reserved),
        sold: Number(row.sold),
        voided: Number(row.voided),
        reserve: Number(row.reserve),
      })),
      checkins: Number(checkins.count),
      refill: await readUatRefillProgress(tx),
      history: history.map((row) => ({
        id: String(row.id),
        action: String(row.action),
        recordedAt: new Date(row.created_at).toISOString(),
        result:
          row.action === "UAT_RESET"
            ? "COMPLETED"
            : ["PASS", "FAIL"].includes(row.details?.result)
              ? row.details.result
              : "RECORDED",
        checks:
          row.action === "UAT_TEST_CHECK" && Array.isArray(row.details?.checks)
            ? row.details.checks.map(
                (check: {
                  name: string;
                  result: string;
                  observed: number;
                }) => ({
                  name: String(check.name),
                  result: check.result === "PASS" ? "PASS" : "FAIL",
                  observed: Number(check.observed),
                }),
              )
            : [],
      })),
    };
  });
}

export async function refillUatReserveAction(): Promise<{
  ok: boolean;
  message: string;
  progress?: UatRefillProgress;
}> {
  const en = (await getLocale()) === "en";
  try {
    const progress = await refillUatReserveChunk();
    revalidatePath("/admin/testing");
    return {
      ok: true,
      progress,
      message: progress.ready
        ? en
          ? "Private reserve is ready for 985 fresh tickets. No transactions were reset."
          : "Cadangan privat siap untuk 985 tiket baru. Tidak ada transaksi direset."
        : en
          ? `${progress.verified}/${progress.total} private PDFs verified. Progress saved. No transactions were reset.`
          : `${progress.verified}/${progress.total} PDF privat terverifikasi. Progres tersimpan. Tidak ada transaksi direset.`,
    };
  } catch {
    return {
      ok: false,
      message: en
        ? "Preparation stopped. Verified progress is saved. Refresh and resume; check admin access and private storage."
        : "Persiapan dihentikan. Progres terverifikasi tersimpan. Muat ulang dan lanjutkan; periksa akses admin dan penyimpanan privat.",
    };
  }
}

export async function runUatChecksAction(): Promise<{
  ok: boolean;
  message: string;
}> {
  const en = (await getLocale()) === "en";
  try {
    const actor = await requireUatAdmin();
    const result = await db().begin(async (tx) => {
      await assertUatDatabase(tx, actor.id);
      const classes =
        await tx`SELECT name,price,capacity FROM ticket_classes WHERE mode='VENUE'`;
      const catalogMatches =
        classes.length === venueClasses.length &&
        classes.every((row) =>
          venueClasses.some(
            (tier) =>
              tier.name === row.name &&
              tier.capacity === row.capacity &&
              tier.price === Number(row.price),
          ),
        );
      const [lineage] =
        await tx`SELECT count(*)::int AS invalid FROM ticket_inventory t LEFT JOIN uat_stock_reserve r ON r.id=t.id
        WHERE r.id IS NULL OR r.activated_at IS NULL OR t.is_demo OR t.class_id<>r.class_id
          OR t.file_key<>r.file_key OR t.file_hash<>r.file_hash OR t.barcode IS DISTINCT FROM r.barcode`;
      const [reserve] =
        await tx`SELECT count(*)::int AS short FROM ticket_classes c WHERE mode='VENUE'
        AND (SELECT count(*) FROM uat_stock_reserve r WHERE r.class_id=c.id AND r.activated_at IS NULL)<c.capacity`;
      const sales = await productionReadiness("LIVESTREAM", "sales", tx);
      const [streams] =
        await tx`SELECT count(*)::int AS open FROM ticket_classes WHERE mode='LIVESTREAM' AND sale_enabled
        AND (NOT email_only OR NOT ${sales.ready})`;
      const [health] = await tx`SELECT
        (SELECT count(*)::int FROM order_items i JOIN ticket_allocations a ON a.item_id=i.id WHERE i.email_only) AS leaks,
        (SELECT count(*)::int FROM (SELECT digest,event_id FROM stream_slots b LEFT JOIN stream_access_codes a ON a.order_id=b.order_id GROUP BY digest,event_id HAVING count(distinct code_hash)<>1 OR count(code_hash)<>count(*)) x) AS codes,
        (SELECT count(*)::int FROM (SELECT b.id FROM stream_slots b JOIN stream_viewer_sessions s ON s.entitlement_id=b.id WHERE s.active AND s.last_heartbeat>now()-interval '90 seconds' GROUP BY b.id,b.slots HAVING count(*)>b.slots) x) AS excess,
        (SELECT count(*)::int FROM bank_receipts b WHERE NOT EXISTS(SELECT 1 FROM qris_reference_claims q WHERE q.reference_key=upper(regexp_replace(b.bank_reference COLLATE "C",'[^a-zA-Z0-9]','','g')))) AS missing`;
      const checks = [
        ...Object.entries({
          leaks: health.leaks,
          codes: health.codes,
          excess: health.excess,
          missing: health.missing,
        }).map(([name, observed]) => ({
          name: (
            {
              leaks: "Digital tickets with PDFs",
              codes: "Missing or conflicting access codes",
              excess: "Devices above allowance",
              missing: "Unprotected payment references",
            } as Record<string, string>
          )[name],
          observed: Number(observed),
          result: observed === 0 ? "PASS" : "FAIL",
        })),
        {
          name: "Venue catalog (five classes / 985 capacity)",
          result: catalogMatches ? "PASS" : "FAIL",
          observed: classes.reduce((sum, row) => sum + Number(row.capacity), 0),
        },
        {
          name: "Synthetic ticket provenance: invalid rows",
          result: lineage.invalid === 0 ? "PASS" : "FAIL",
          observed: Number(lineage.invalid),
        },
        {
          name: "Reset reserve: classes short of stock",
          result: reserve.short === 0 ? "PASS" : "FAIL",
          observed: Number(reserve.short),
        },
        {
          name: "Open livestream packages missing confirmed sales requirements",
          result: streams.open === 0 ? "PASS" : "FAIL",
          observed: Number(streams.open),
        },
      ];
      const result = checks.every((check) => check.result === "PASS")
        ? "PASS"
        : "FAIL";
      await tx`INSERT INTO audit_logs(actor_id,action,resource_id,details)
        VALUES (${actor.id}::uuid,'UAT_TEST_CHECK','testing-center',${tx.json({ result, checks })})`;
      return result;
    });
    revalidatePath("/admin/testing");
    return {
      ok: true,
      message: en
        ? `${result}: database checks recorded. Checkout, delivery and check-in need separate workflow tests.`
        : `${result}: pemeriksaan database tercatat. Checkout, pengiriman, dan check-in memerlukan uji alur terpisah.`,
    };
  } catch {
    return {
      ok: false,
      message: en
        ? "Checks could not run. No test result was recorded. Check admin access and isolated UAT configuration."
        : "Pemeriksaan tidak dapat dijalankan. Tidak ada hasil dicatat. Periksa akses admin dan konfigurasi UAT terisolasi.",
    };
  }
}
