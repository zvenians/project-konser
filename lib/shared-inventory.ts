import type { TransactionSql } from "postgres";

export type PdfMapping = {
  pdf_class_id: string | null;
  pdf_units_per_unit: number | null;
  venue_admission: boolean | null;
};

export async function reservePdfPool(
  tx: TransactionSql,
  mapping: PdfMapping,
  quantity: number,
  demo = false,
) {
  if (
    !mapping.pdf_class_id ||
    !Number.isInteger(mapping.pdf_units_per_unit) ||
    Number(mapping.pdf_units_per_unit) < 1 ||
    Number(mapping.pdf_units_per_unit) > 100 ||
    mapping.venue_admission === null ||
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > 10
  )
    throw new Error("PDF_MAPPING_UNCONFIRMED");
  const required = quantity * Number(mapping.pdf_units_per_unit);
  const rows =
    await tx`SELECT t.id FROM ticket_inventory t JOIN ticket_classes pool ON pool.id=t.class_id
    WHERE t.class_id=${mapping.pdf_class_id} AND pool.mode='VENUE' AND t.status='AVAILABLE' AND t.is_demo=${demo}
    ORDER BY t.id LIMIT ${required} FOR UPDATE OF t SKIP LOCKED`;
  if (rows.length !== required) throw new Error("STOCK_UNAVAILABLE");
  const ids = rows.map((row) => String(row.id));
  await tx`UPDATE ticket_inventory SET status='RESERVED' WHERE id IN ${tx(ids)}`;
  return ids;
}
