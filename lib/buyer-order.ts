import { createHash } from "node:crypto";

export function orderAccessToken(value: unknown) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{32,200}$/.test(value)
    ? value
    : undefined;
}

export function orderAccessHash(token: string | undefined) {
  return token ? createHash("sha256").update(token).digest("hex") : null;
}
