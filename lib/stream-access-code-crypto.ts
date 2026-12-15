import {
  createCipheriv,
  createDecipheriv,
  createHash,
  timingSafeEqual,
  randomBytes,
  randomInt,
} from "node:crypto";

function key(secret: string) {
  if (secret.length < 32)
    throw new Error("Stream access code secret is not configured");
  return createHash("sha256")
    .update("sof-stream-access-v1:")
    .update(secret)
    .digest();
}

export function newStreamAccessCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export function encryptStreamAccessCode(
  code: string,
  secret: string,
  orderId: string,
) {
  if (!/^\d{6}$/.test(code)) throw new Error("Invalid stream access code");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(secret), iv);
  cipher.setAAD(Buffer.from(orderId));
  const encrypted = Buffer.concat([
    cipher.update(code, "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString(
    "base64url",
  );
}

export function decryptStreamAccessCode(
  value: string,
  secret: string,
  orderId: string,
) {
  const bytes = Buffer.from(value, "base64url");
  const cipher = createDecipheriv(
    "aes-256-gcm",
    key(secret),
    bytes.subarray(0, 12),
  );
  cipher.setAAD(Buffer.from(orderId));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([
    cipher.update(bytes.subarray(28)),
    cipher.final(),
  ]).toString("utf8");
}

// Only accept an authenticated, order-bound ciphertext. Null means legacy
// data that must still be checked against the original slow hash.
export function matchesStreamCipher(
  input: string,
  ciphertext: string | null,
  orderId: string,
  secret?: string,
) {
  if (!ciphertext || !secret || secret.length < 32) return null;
  try {
    const expected = decryptStreamAccessCode(ciphertext, secret, orderId);
    if (!/^\d{6}$/.test(expected) || !/^\d{6}$/.test(input)) return null;
    return timingSafeEqual(Buffer.from(input), Buffer.from(expected));
  } catch {
    return null;
  }
}
