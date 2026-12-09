import "server-only";
import { db } from "@/lib/db";
import { realTransactionsEnabled } from "@/lib/providers";
import { readinessMissing, type SaleMode } from "@/lib/readiness-policy";
import { venueClasses } from "@/lib/event";
import { storageConfigured } from "@/lib/private-storage";
import { isUatMode } from "@/lib/uat-policy";

export async function productionReadiness(mode: SaleMode) {
  const sql = db();
  const checks = await sql<
    {
      key: string;
      verified: boolean;
      expires_at: Date | null;
      evidence: string;
    }[]
  >`SELECT key,verified,expires_at,evidence FROM production_readiness ORDER BY key`;
  const missing = readinessMissing(mode, checks);
  if (!realTransactionsEnabled()) missing.push("real_transactions_disabled");
  if (process.env.PAYMENT_PROVIDER !== "static_qris")
    missing.push("static_qris");
  if (isUatMode()) {
    if (!process.env.UAT_DELIVERY_SECRET)
      missing.push("uat_delivery_configuration");
  } else {
    if (!process.env.BREVO_API_KEY || !process.env.BREVO_SENDER_EMAIL)
      missing.push("email_configuration");
    if (!process.env.DIKONTAK_API_TOKEN || !process.env.DIKONTAK_WEBHOOK_SECRET)
      missing.push("whatsapp_configuration");
  }
  if (!storageConfigured()) missing.push("private_storage");
  if (mode === "VENUE") {
    const rows =
      await sql`SELECT c.name,c.capacity,count(t.id) FILTER(WHERE t.is_demo=false AND t.status IN ('AVAILABLE','RESERVED','SOLD','VOIDED') AND (${!isUatMode()} OR t.status<>'VOIDED') AND t.file_hash ~ '^[a-f0-9]{64}$' AND t.barcode IS NOT NULL) AS count FROM ticket_classes c LEFT JOIN ticket_inventory t ON t.class_id=c.id WHERE c.mode='VENUE' GROUP BY c.id`;
    if (
      venueClasses.some(
        (tier) =>
          !rows.some(
            (row) =>
              row.name === tier.name &&
              Number(row.capacity) === tier.capacity &&
              Number(row.count) === tier.capacity,
          ),
      )
    )
      missing.push("inventory_reconciliation");
    const [legacy] =
      await sql`SELECT count(*)::int AS count FROM ticket_inventory WHERE is_demo=false AND status IN ('AVAILABLE','RESERVED','SOLD') AND file_key NOT LIKE 'r2:%'`;
    if (legacy.count > 0) missing.push("storage_migration");
  }
  if (mode === "LIVESTREAM") {
    const [event] =
      await sql`SELECT streaming_ready FROM events ORDER BY starts_at LIMIT 1`;
    if (!event?.streaming_ready) missing.push("streaming_configuration");
    const [mapping] =
      await sql`SELECT count(*)::int AS missing FROM ticket_classes WHERE mode='LIVESTREAM' AND (pdf_class_id IS NULL OR pdf_units_per_unit IS NULL OR venue_admission IS NULL)`;
    if (mapping.missing) missing.push("livestream_pdf_mapping");
  }
  return { ready: missing.length === 0, missing, checks };
}

export async function requireSalesReady(mode: SaleMode) {
  if (!(await productionReadiness(mode)).ready)
    throw new Error("SALES_NOT_READY");
}
