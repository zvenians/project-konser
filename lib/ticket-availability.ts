export type PackageStock = {
  mode: string;
  sale_enabled: boolean;
  pdf_class_id: string | null;
  pdf_units_per_unit: number | null;
  venue_admission: boolean | null;
  inventory_available: number | string;
  purchase_limit: number | null;
  stream_reserved?: number | string;
  email_only?: boolean;
};

export function ticketAvailability(row: PackageStock, salesReady: boolean) {
  const blockers: string[] = [];
  if (!salesReady) blockers.push("sales_readiness");
  if (!row.sale_enabled) blockers.push("sales_closed");
  if (row.mode === "LIVESTREAM" && row.email_only === true) {
    const available =
      row.purchase_limit == null
        ? 10
        : Math.max(
            0,
            Number(row.purchase_limit) - Number(row.stream_reserved ?? 0),
          );
    if (available === 0) blockers.push("purchase_limit_reached");
    return {
      available,
      active: blockers.length === 0,
      soldOut: salesReady && row.sale_enabled && available === 0,
      blockers,
    };
  }
  if (!row.pdf_class_id) blockers.push("pdf_category_missing");
  const units = Number(row.pdf_units_per_unit);
  if (!Number.isInteger(units) || units < 1 || units > 100)
    blockers.push("pdf_units_missing");
  if (typeof row.venue_admission !== "boolean")
    blockers.push("venue_admission_unconfirmed");
  const mapped =
    Boolean(row.pdf_class_id) &&
    Number.isInteger(units) &&
    units >= 1 &&
    units <= 100 &&
    typeof row.venue_admission === "boolean";
  const stock = Math.max(0, Number(row.inventory_available) || 0);
  const remaining =
    row.mode === "LIVESTREAM" && row.purchase_limit != null
      ? Math.max(
          0,
          Number(row.purchase_limit) - Number(row.stream_reserved ?? 0),
        )
      : Number.MAX_SAFE_INTEGER;
  const available = mapped ? Math.min(Math.floor(stock / units), remaining) : 0;
  if (mapped && stock < units) blockers.push("stock_empty");
  if (mapped && remaining === 0) blockers.push("purchase_limit_reached");
  return {
    available,
    active: blockers.length === 0,
    soldOut:
      mapped && salesReady && Boolean(row.sale_enabled) && available === 0,
    blockers,
  };
}

export type TicketCatalogRow = PackageStock & {
  id: string;
  name: string;
  price: number | string;
  capacity: number | null;
};
