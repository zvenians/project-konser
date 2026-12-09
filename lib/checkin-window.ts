import { z } from "zod";

export function parseWibInput(value: string): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return;
  const normalized = value.length === 16 ? value + ":00" : value;
  const instant = Date.parse(normalized + "+07:00");
  if (!Number.isFinite(instant)) return;
  if (new Date(instant + 7 * 3600000).toISOString().slice(0, 19) !== normalized) return;
  return new Date(instant).toISOString();
}

export function wibInputValue(value: string | Date) {
  return new Date(new Date(value).getTime() + 7 * 3600000).toISOString().slice(0, 19);
}

const wibDate = z.string().max(19).transform((value, context) => {
  const instant = parseWibInput(value);
  if (!instant) {
    context.addIssue({ code: "custom", message: "invalidDate" });
    return z.NEVER;
  }
  return instant;
});

export const checkinWindowInput = z.object({
  eventId: z.uuid(),
  opensAt: wibDate,
  closesAt: wibDate,
}).refine((value) => Date.parse(value.closesAt) > Date.parse(value.opensAt), {
  message: "invalidOrder", path: ["closesAt"],
});

export type CheckinWindowResult = {
  code?: "saved" | "forbidden" | "invalidDate" | "invalidOrder" | "missing" | "unexpected";
};
