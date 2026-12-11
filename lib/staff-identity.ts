import { z } from "zod";

export const staffUsername = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z][a-z0-9._-]{2,31}$/);

export const staffLoginInput = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .refine(
      (value) =>
        staffUsername.safeParse(value).success ||
        z.email().safeParse(value).success,
    ),
  password: z
    .string()
    .min(1)
    .refine(
      (value) =>
        new TextEncoder().encode(value).length <= 72 && !value.includes("\0"),
    ),
});
