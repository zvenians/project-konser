import { createHash } from "node:crypto";

export function orderAccessToken(value: unknown) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{32,200}$/.test(value)
    ? value
    : undefined;
}

export function orderAccessHash(token: string | undefined) {
  const validToken = orderAccessToken(token);
  return validToken
    ? createHash("sha256").update(validToken).digest("hex")
    : null;
}

export function guestAccessMatches(
  record: { guest_token_hash?: unknown; guest_access_active?: unknown },
  tokenHash: string | null,
) {
  return (
    record.guest_access_active === true &&
    Boolean(tokenHash) &&
    record.guest_token_hash === tokenHash
  );
}
