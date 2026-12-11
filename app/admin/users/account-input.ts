import { z } from "zod";
import { staffUsername } from "../../../lib/staff-identity.ts";

export const accountRoles = [
  "ADMIN",
  "FINANCE",
  "CHECK_IN",
  "STREAM_OPERATOR",
] as const;
export type AccountRole = (typeof accountRoles)[number];

const role = z.enum(accountRoles);
const password = z
  .string()
  .min(12)
  .refine(
    (value) =>
      new TextEncoder().encode(value).length <= 72 && !value.includes("\0"),
  );
const passwordFields = { password, confirmation: password };
const matchesPassword = (value: { password: string; confirmation: string }) =>
  value.password === value.confirmation;

export const createAccountInput = z
  .object({
    name: z.string().trim().min(2).max(100),
    email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
    username: z.preprocess(
      (value) =>
        value === undefined || value === null || value === "" ? null : value,
      staffUsername.nullable(),
    ),
    role,
    ...passwordFields,
  })
  .refine(matchesPassword);

export const changeRoleInput = z.object({ userId: z.uuid(), role });
export const resetPasswordInput = z
  .object({
    userId: z.uuid(),
    ...passwordFields,
  })
  .refine(matchesPassword);

export function accountSearch(params: {
  q?: string;
  role?: string;
  page?: string;
}) {
  const selected = role.safeParse(params.role);
  const q = typeof params.q === "string" ? params.q.trim().slice(0, 100) : "";
  return {
    q,
    pattern: "%" + q.replace(/[\\%_]/g, "\\$&") + "%",
    role: selected.success ? selected.data : "",
    page: Math.max(
      1,
      Math.min(10_000, Number.parseInt(params.page ?? "", 10) || 1),
    ),
  };
}

export type AccountResult = {
  code?:
    | "created"
    | "roleSaved"
    | "passwordReset"
    | "forbidden"
    | "invalid"
    | "duplicate"
    | "missing"
    | "self"
    | "lastAdmin"
    | "unexpected";
};
