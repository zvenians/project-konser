import { schedule } from "./schedule.ts";
export type Locale = "id" | "en";

export const formatRupiah = (value: number) =>
  new Intl.NumberFormat("id-ID", {
    style: "currency",
    currency: "IDR",
    maximumFractionDigits: 0,
  }).format(value);

export function formatEventDate(locale: Locale) {
  return schedule.date[locale];
}
