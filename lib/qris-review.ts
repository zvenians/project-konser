export type TransactionSearch = Record<string, string | string[] | undefined>;

function first(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000"))
    return false;
  const date = new Date(value + "T00:00:00Z");
  return (
    Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value
  );
}

export function parseTransactionFilters(params: TransactionSearch) {
  const q = (first(params.q) ?? "").trim().slice(0, 100);
  const kind = first(params.kind);
  const status = first(params.status);
  const from = first(params.from) ?? "";
  const to = first(params.to) ?? "";
  const page = first(params.page) ?? "";
  const cursor = first(params.cursor) ?? "";
  return {
    q,
    cursor: /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(cursor)
      ? cursor
      : "",
    kind:
      kind === "VENUE" || kind === "LIVESTREAM" || kind === "DONATION"
        ? kind
        : "ALL",
    status:
      status === "ALL" ||
      status === "PENDING" ||
      status === "CONFIRMED" ||
      status === "REJECTED" ||
      status === "REFUNDED" ||
      status === "CLOSED"
        ? status
        : "REVIEW",
    from: validDate(from) ? from : "",
    to: validDate(to) ? to : "",
    sort: first(params.sort) === "oldest" ? "oldest" : "newest",
    page: /^\d{1,5}$/.test(page) ? Math.max(1, Number(page)) : 1,
  };
}

export function transactionFilterQuery(
  filters: ReturnType<typeof parseTransactionFilters>,
) {
  const params = new URLSearchParams({
    q: filters.q,
    cursor: filters.cursor,
    kind: filters.kind,
    status: filters.status,
    from: filters.from,
    to: filters.to,
    sort: filters.sort,
    page: String(filters.page),
  });
  for (const [key, value] of [...params]) if (!value) params.delete(key);
  return params.toString();
}

type ReviewErrorCode =
  | "INVALID_AMOUNT"
  | "INVALID_REFERENCE"
  | "BOUNDARY_REVIEW"
  | "INVALID_TIME"
  | "UNCONFIRMED"
  | "INVALID_REASON"
  | "AMOUNT_MISMATCH"
  | "ALREADY_REVIEWED"
  | "DUPLICATE_REFERENCE"
  | "LATE_PAYMENT"
  | "STOCK_CONFLICT";
export class QrisReviewError extends Error {
  constructor(code: ReviewErrorCode) {
    super(code);
  }
}

export function referenceKey(value: string) {
  return value.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}
export function validReference(value: string) {
  const key = referenceKey(value);
  return (
    /^[A-Za-z0-9 ._/-]{4,100}$/.test(value) &&
    key.length >= 4 &&
    /[0-9]/.test(key) &&
    !/^(?:LIVIN(?:BYMANDIRI)?|MANDIRI|BCA|BRI|BNI|DANA|OVO|GOPAY|BRIMO|QRIS)\d{0,3}$/.test(
      key,
    )
  );
}

// A statement displays either an entire minute or a specific second.
// Check the interval at the supplied precision, including fractional DB times.
export function assertPaymentWindow(
  paidAt: Date,
  start: Date,
  end: Date | null,
  now: Date,
  confirmed: boolean,
  precision: "minute" | "second" = "minute",
) {
  const t = paidAt.getTime();
  const until = t + (precision === "second" ? 1000 : 60000);
  if (
    ![t, +start, +now, ...(end ? [+end] : [])].every(Number.isFinite) ||
    t > +now ||
    until <= +start
  )
    throw new QrisReviewError("INVALID_TIME");
  if (end && t > +end) throw new QrisReviewError("LATE_PAYMENT");
  if (!confirmed && (t < +start || (end && until > +end)))
    throw new QrisReviewError("BOUNDARY_REVIEW");
}
export function parsePaymentMinute(time: string, zone: string) {
  if (
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) ||
    !validDate(time.slice(0, 10))
  )
    throw new QrisReviewError("INVALID_TIME");
  const offset =
    zone === "WIB"
      ? "07"
      : zone === "WITA"
        ? "08"
        : zone === "WIT"
          ? "09"
          : null;
  if (!offset) throw new QrisReviewError("INVALID_TIME");
  return new Date(time + ":00+" + offset + ":00");
}
export function parseMerchantPayment(
  form: FormData,
  now = Date.now(),
  buyer = false,
) {
  const amount = String(form.get("receivedAmount") ?? "").trim();
  const reference = String(form.get("qrisReference") ?? "").trim();
  const time = String(form.get("merchantPaidAt") ?? "");
  if (!/^[1-9][0-9]{0,11}$/.test(amount))
    throw new QrisReviewError("INVALID_AMOUNT");
  if (!validReference(reference))
    throw new QrisReviewError("INVALID_REFERENCE");
  const zone = String(form.get("paymentZone") ?? "WIB");
  if (!buyer && zone !== "WIB") throw new QrisReviewError("INVALID_TIME");
  const paidAt = parsePaymentMinute(time, zone);
  const seconds = form.getAll("merchantSecond");
  const second = seconds[0] ?? "";
  if (
    seconds.length > 1 ||
    typeof second !== "string" ||
    (second !== "" && (buyer || !/^[0-5]\d$/.test(second)))
  )
    throw new QrisReviewError("INVALID_TIME");
  const precision: "minute" | "second" = second === "" ? "minute" : "second";
  if (second !== "") paidAt.setUTCSeconds(Number(second));
  if (!Number.isFinite(now) || paidAt.valueOf() > now)
    throw new QrisReviewError("INVALID_TIME");
  if (form.get("merchantConfirmed") !== "on")
    throw new QrisReviewError("UNCONFIRMED");
  return {
    receivedAmount: Number(amount),
    bankReference: reference,
    paidAt,
    precision,
  };
}

export const transactionLabels = {
  id: {
    VENUE: "Tiket fisik",
    LIVESTREAM: "Livestream",
    MIXED: "Tiket fisik + livestream",
    DONATION: "Donasi",
    REVIEW: "Perlu verifikasi",
    PENDING: "Menunggu pembayaran",
    CONFIRMED: "Terverifikasi",
    REJECTED: "Ditolak",
    REFUNDED: "Dana dikembalikan",
    CLOSED: "Ditutup",
    ALL: "Semua",
  },
  en: {
    VENUE: "Venue tickets",
    LIVESTREAM: "Livestream",
    MIXED: "Venue + livestream",
    DONATION: "Donation",
    REVIEW: "Needs review",
    PENDING: "Awaiting payment",
    CONFIRMED: "Verified",
    REJECTED: "Rejected",
    REFUNDED: "Refunded",
    CLOSED: "Closed",
    ALL: "All",
  },
} as const;
