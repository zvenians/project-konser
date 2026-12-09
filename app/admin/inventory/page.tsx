import { staffPage } from "@/lib/admin-access";
import { setTicketSale, verifyTicket } from "@/app/actions";
import { db } from "@/lib/db";
import { BatchImport } from "@/components/batch-import";
import { getLocale } from "@/lib/i18n";
import { secondaryMessages } from "@/lib/secondary-messages";
import { demoModeEnabled } from "@/lib/demo-config";

export default async function Inventory() {
  const user = await staffPage("inventory");
  const locale = await getLocale();
  const en = locale === "en";
  const t = secondaryMessages(locale).admin;
  const demo = demoModeEnabled();
  const [stock, review, batches] = await Promise.all([
    db()`SELECT c.id,c.name,c.mode,c.capacity,c.pdf_class_id,c.pdf_units_per_unit,c.sales_target,c.purchase_limit,c.sale_enabled,
      count(t.id) FILTER(WHERE t.status='AVAILABLE' AND t.is_demo=${demo}) AS available,
      count(t.id) FILTER(WHERE t.status='RESERVED' AND t.is_demo=${demo}) AS reserved,
      count(t.id) FILTER(WHERE t.status='SOLD' AND t.is_demo=${demo}) AS sold,
      count(t.id) FILTER(WHERE t.status='VOIDED' AND t.is_demo=${demo}) AS voided,
      COALESCE((SELECT sum(i.quantity)::integer FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.class_id=c.id AND o.is_demo=${demo} AND o.status IN ('PENDING','PAYMENT_REVIEW','PAYMENT_REJECTED')),0) AS stream_reserved,
      COALESCE((SELECT sum(i.quantity)::integer FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.class_id=c.id AND o.is_demo=${demo} AND o.status='CONFIRMED'),0) AS stream_sold
      FROM ticket_classes c LEFT JOIN ticket_inventory t ON t.class_id=c.pdf_class_id GROUP BY c.id ORDER BY c.mode,c.price DESC`,
    db()`SELECT t.id,c.name,t.barcode,t.original_name FROM ticket_inventory t JOIN ticket_classes c ON c.id=t.class_id WHERE t.status='NEEDS_REVIEW' AND t.is_demo=${demo} ORDER BY t.id LIMIT 50`,
    db()`SELECT b.id,b.created_at,count(t.id)::integer AS total,count(t.id) FILTER(WHERE t.status='NEEDS_REVIEW')::integer AS review FROM ticket_import_batches b JOIN ticket_inventory t ON t.batch_id=b.id AND t.is_demo=${demo} GROUP BY b.id ORDER BY b.created_at DESC LIMIT 20`,
  ]);
  return (
    <main className="ops-page">
      <section className="dashboard-section">
        <h1 id="inventory-heading">{t.ticketClassesOriginals}</h1>
        <p>
          {en
            ? "985 official PDFs shared by venue and livestream packages. A PDF can be allocated once only. Package rows do not add capacity."
            : "985 PDF resmi digunakan bersama oleh paket hadir langsung dan livestream. Satu PDF hanya dapat dialokasikan sekali. Baris paket tidak menambah kapasitas."}
        </p>
        <div
          className="table-scroll"
          tabIndex={0}
          role="region"
          aria-labelledby="inventory-heading"
        >
          <table>
            <thead>
              <tr>
                <th>{t.class}</th>
                <th>{t.capacity}</th>
                <th>{en ? "Sales target" : "Target penjualan"}</th>
                <th>{en ? "Purchase limit" : "Batas pembelian"}</th>
                <th>{t.available}</th>
                <th>{t.reserved}</th>
                <th>{t.sold}</th>
                <th>{en ? "Voided" : "Dibatalkan"}</th>
                <th>{t.sales}</th>
              </tr>
            </thead>
            <tbody>
              {stock.map((row) => (
                <tr key={row.id}>
                  <th>
                    {row.mode === "VENUE"
                      ? en
                        ? "Venue"
                        : "Hadir langsung"
                      : "Livestream"}{" "}
                    · {row.name}
                  </th>
                  <td>{row.capacity ?? "—"}</td>
                  <td>{row.sales_target ?? "—"}</td>
                  <td>{row.purchase_limit ?? "—"}</td>
                  <td>
                    {row.pdf_class_id
                      ? Math.floor(
                          Number(row.available) /
                            Number(row.pdf_units_per_unit || 1),
                        )
                      : en
                        ? "Mapping unconfirmed"
                        : "Pemetaan belum dikonfirmasi"}
                  </td>
                  <td>
                    {row.mode === "VENUE" ? row.reserved : row.stream_reserved}
                  </td>
                  <td>{row.mode === "VENUE" ? row.sold : row.stream_sold}</td>
                  <td>{row.mode === "VENUE" ? row.voided : "—"}</td>
                  <td>
                    {user.role === "ADMIN" ? (
                      <form action={setTicketSale}>
                        <input type="hidden" name="classId" value={row.id} />
                        <input
                          type="hidden"
                          name="enabled"
                          value={row.sale_enabled ? "false" : "true"}
                        />
                        <button type="submit" className="secondary-button">
                          {row.sale_enabled ? t.closeSales : t.openSales}
                        </button>
                      </form>
                    ) : row.sale_enabled ? (
                      t.openSales
                    ) : (
                      t.closedSales
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {user.role === "ADMIN" && !demo && (
          <>
            <BatchImport
              classes={stock
                .filter((row) => row.mode === "VENUE")
                .map((row) => ({ id: String(row.id), name: String(row.name) }))}
            />
            <h3 id="imports-heading">{t.recentImports}</h3>
            {batches.length === 0 ? (
              <p className="empty">{t.noPDFImportsYet}</p>
            ) : (
              <div
                className="table-scroll"
                tabIndex={0}
                role="region"
                aria-labelledby="imports-heading"
              >
                <table>
                  <thead>
                    <tr>
                      <th>Batch</th>
                      <th>{t.time}</th>
                      <th>PDF</th>
                      <th>{t.needsReview}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {batches.map((batch) => (
                      <tr key={batch.id}>
                        <td>{String(batch.id).slice(0, 8)}</td>
                        <td>
                          {new Date(batch.created_at).toLocaleString(
                            en ? "en-US" : "id-ID",
                            {
                              timeZone: "Asia/Jakarta",
                            },
                          )}{" "}
                          WIB
                        </td>
                        <td>{batch.total}</td>
                        <td>{batch.review}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <form
              className="panel admin-form"
              action="/api/admin/tickets"
              method="post"
              encType="multipart/form-data"
            >
              <h3>{t.importASinglePDF}</h3>
              <p>{t.useTheIssuerSManifestCode}</p>
              <label>
                {t.venueClass}
                <select name="classId" required>
                  {stock
                    .filter((row) => row.mode === "VENUE")
                    .map((row) => (
                      <option key={row.id} value={row.id}>
                        {row.name}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                {t.manifestQRBarcode}
                <input name="barcode" required />
              </label>
              <label>
                {t.originalPDF}
                <input
                  type="file"
                  name="file"
                  accept="application/pdf"
                  required
                />
              </label>
              <button type="submit">{t.uploadForReview}</button>
            </form>
            <h3>
              {t.needsReview} ({review.length})
            </h3>
            {review.length === 0 ? (
              <p className="empty">{t.noPDFsAwaitingReview}</p>
            ) : (
              <div className="record-list">
                {review.map((row) => (
                  <div key={row.id} className="record">
                    <div>
                      <strong>
                        {row.name} ┬╖ {row.original_name}
                      </strong>
                      <p>
                        {t.code}: {row.barcode}
                      </p>
                    </div>
                    <form action={verifyTicket}>
                      <input type="hidden" name="ticketId" value={row.id} />
                      <button type="submit">{t.approveAgainstManifest}</button>
                    </form>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
        {demo && (
          <p className="empty">
            {en
              ? "Demo PDFs are generated individually after simulated payment. No source PDF upload is required."
              : "PDF demo dibuat per tiket setelah pembayaran simulasi. Unggah PDF sumber tidak diperlukan."}
          </p>
        )}
      </section>
    </main>
  );
}
