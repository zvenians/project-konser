import "server-only";
import { db } from "@/lib/db";
import type { parseTransactionFilters } from "@/lib/qris-review";

export type TransactionRow = {
  id: string;
  source_type: "ORDER" | "DONATION";
  venue: boolean;
  livestream: boolean;
  status:
    "REVIEW" | "PENDING" | "REJECTED" | "CONFIRMED" | "REFUNDED" | "CLOSED";
  source_status: string;
  total: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  category: string | null;
  created_at: Date;
  expires_at: Date;
  proof_id: string | null;
  proof_name: string | null;
  submitted_at: Date | null;
  reviewed_at: Date | null;
  rejection_reason: string | null;
  reference: string | null;
  merchant_paid_at: Date | null;
  merchant_amount: string | null;
};

function transactionRows(demo: boolean, id?: string) {
  const sql = db();
  const orderMatch = id ? sql`AND o.id=${id}` : sql``;
  const donationMatch = id ? sql`AND d.id=${id}` : sql``;
  return sql`
    SELECT o.id, 'ORDER' AS source_type, coalesce(lines.venue,false) AS venue,
      coalesce(lines.livestream,false) AS livestream, o.status AS source_status,
      CASE
        WHEN o.status='PAYMENT_REVIEW' AND p.status='SUBMITTED' THEN 'REVIEW'
        WHEN o.status='CONFIRMED' THEN 'CONFIRMED'
        WHEN o.status='REFUNDED' THEN 'REFUNDED'
        WHEN o.status='PAYMENT_REJECTED' THEN 'REJECTED'
        WHEN o.status IN ('PENDING','PAYMENT_REVIEW') THEN 'PENDING'
        ELSE 'CLOSED'
      END AS status, o.total, coalesce(o.buyer_name,u.name) AS name,
      coalesce(o.buyer_email,u.email) AS email, o.buyer_phone AS phone,
      lines.categories AS category, o.created_at,o.expires_at, p.id AS proof_id, p.receipt_name AS proof_name,
      p.submitted_at, p.reviewed_at, p.rejection_reason,
      coalesce(br.bank_reference,o.payment_reference) AS reference,
      br.merchant_paid_at, br.amount AS merchant_amount
    FROM orders o
    LEFT JOIN users u ON u.id=o.user_id
    LEFT JOIN bank_receipts br ON br.source_type='ORDER' AND br.source_id=o.id
    LEFT JOIN LATERAL (
      SELECT bool_or(c.mode='VENUE') AS venue, bool_or(c.mode='LIVESTREAM') AS livestream,
        string_agg(c.name || ' × ' || i.quantity, ', ' ORDER BY c.mode,c.price DESC) AS categories
      FROM order_items i JOIN ticket_classes c ON c.id=i.class_id WHERE i.order_id=o.id
    ) lines ON true
    LEFT JOIN LATERAL (
      SELECT * FROM payment_submissions
      WHERE source_type='ORDER' AND source_id=o.id ORDER BY submitted_at DESC,id DESC LIMIT 1
    ) p ON true
    WHERE o.is_demo=${demo} ${orderMatch}

    UNION ALL

    SELECT d.id, 'DONATION' AS source_type, false AS venue, false AS livestream, d.status AS source_status,
      CASE
        WHEN d.status='PENDING' AND p.status='SUBMITTED' THEN 'REVIEW'
        WHEN d.status='VERIFIED' THEN 'CONFIRMED'
        WHEN d.status='REJECTED' THEN 'REJECTED'
        WHEN d.status='PENDING' THEN 'PENDING'
        ELSE 'CLOSED'
      END, d.amount, d.donor_name, d.donor_email, d.donor_phone, d.contribution_tier,
      d.created_at,d.expires_at, p.id, p.receipt_name, p.submitted_at, p.reviewed_at, p.rejection_reason,
      coalesce(br.bank_reference,d.bank_reference), br.merchant_paid_at, br.amount
    FROM donations d
    LEFT JOIN bank_receipts br ON br.source_type='DONATION' AND br.source_id=d.id
    LEFT JOIN LATERAL (
      SELECT * FROM payment_submissions
      WHERE source_type='DONATION' AND source_id=d.id ORDER BY submitted_at DESC,id DESC LIMIT 1
    ) p ON true
    WHERE d.is_demo=${demo} ${donationMatch}
  `;
}

const pageSize = 25;
type TransactionFilters = ReturnType<typeof parseTransactionFilters>;

function matchingTransactions(demo: boolean, filters: TransactionFilters) {
  const sql = db();
  const q = `%${filters.q}%`;
  return sql`
    SELECT * FROM (${transactionRows(demo)}) transactions
    WHERE (${filters.q}='' OR name ILIKE ${q} OR email ILIKE ${q} OR phone ILIKE ${q} OR id::text ILIKE ${q} OR reference ILIKE ${q})
      AND (${filters.kind}='ALL' OR (${filters.kind}='VENUE' AND venue)
        OR (${filters.kind}='LIVESTREAM' AND livestream) OR ${filters.kind}=source_type)
      ${filters.from ? sql`AND coalesce(submitted_at,created_at) >= ${new Date(filters.from + "T00:00:00+07:00")}` : sql``}
      ${filters.to ? sql`AND coalesce(submitted_at,created_at) < ${new Date(Date.parse(filters.to + "T00:00:00+07:00") + 86400000)}` : sql``}
  `;
}

export async function countTransactions(
  demo: boolean,
  filters: TransactionFilters,
) {
  const rows = await db()<
    { status: TransactionRow["status"]; count: string }[]
  >`
    WITH transactions AS (${matchingTransactions(demo, filters)})
    SELECT status, count(*)::text AS count FROM transactions GROUP BY status
  `;
  const counts = {
    ALL: 0,
    REVIEW: 0,
    PENDING: 0,
    CONFIRMED: 0,
    REJECTED: 0,
    REFUNDED: 0,
    CLOSED: 0,
  };
  for (const row of rows) {
    counts[row.status] = Number(row.count);
    counts.ALL += Number(row.count);
  }
  return counts;
}

export async function nextTransaction(
  demo: boolean,
  filters: TransactionFilters,
  currentId: string,
) {
  const [row] = await db()<{ id: string }[]>`
    WITH transactions AS (${matchingTransactions(demo, filters)}),
    current_transaction AS (SELECT coalesce(submitted_at,created_at) AS time, id FROM (${transactionRows(demo, currentId)}) current_row)
    SELECT t.id FROM transactions t CROSS JOIN current_transaction c
    WHERE (${filters.status}='ALL' OR t.status=${filters.status})
      AND ((${filters.sort}='oldest' AND (coalesce(t.submitted_at,t.created_at)>c.time
        OR (coalesce(t.submitted_at,t.created_at)=c.time AND t.id<c.id)))
        OR (${filters.sort}='newest' AND (coalesce(t.submitted_at,t.created_at)<c.time
        OR (coalesce(t.submitted_at,t.created_at)=c.time AND t.id<c.id))))
    ORDER BY
      CASE WHEN ${filters.sort}='oldest' THEN coalesce(t.submitted_at,t.created_at) END ASC,
      CASE WHEN ${filters.sort}='newest' THEN coalesce(t.submitted_at,t.created_at) END DESC,t.id DESC
    LIMIT 1
  `;
  return row?.id ?? null;
}

export function listTransactions(demo: boolean, filters: TransactionFilters) {
  return db()<TransactionRow[]>`
    WITH transactions AS (${matchingTransactions(demo, filters)})
    SELECT * FROM transactions
    WHERE (${filters.status}='ALL' OR ${filters.status}=status)
    ORDER BY
      CASE WHEN ${filters.sort}='oldest' THEN coalesce(submitted_at,created_at) END ASC,
      CASE WHEN ${filters.sort}='newest' THEN coalesce(submitted_at,created_at) END DESC,id DESC
    LIMIT ${pageSize + 1} OFFSET ${(filters.page - 1) * pageSize}
  `;
}

export async function findTransaction(demo: boolean, id: string) {
  const [row] = await db()<
    TransactionRow[]
  >`SELECT * FROM (${transactionRows(demo, id)}) tx`;
  return row ?? null;
}

export function transactionKind(
  row: Pick<TransactionRow, "source_type" | "venue" | "livestream">,
) {
  if (row.source_type === "DONATION") return "DONATION";
  if (row.venue && row.livestream) return "MIXED";
  return row.livestream ? "LIVESTREAM" : "VENUE";
}

export const transactionPageSize = pageSize;
