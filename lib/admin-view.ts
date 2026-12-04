export const adminMoney = (value: number | string, locale: "id" | "en") =>
  new Intl.NumberFormat(locale === "id" ? "id-ID" : "en-US", { style: "currency", currency: "IDR", maximumFractionDigits: 0 }).format(Number(value));

export const dateWib = (value: string | Date, locale: "id" | "en") =>
  new Intl.DateTimeFormat(locale === "id" ? "id-ID" : "en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Jakarta" }).format(new Date(value)) + " WIB";

export function pageNumber(value?: string) {
  return Math.max(1, Math.min(10000, parseInt(value ?? "", 10) || 1));
}
