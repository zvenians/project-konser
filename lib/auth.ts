import "server-only";
import { cookies, headers } from "next/headers";
import { createHash, randomBytes } from "node:crypto";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { hasCapability } from "@/lib/permissions";
import { consumeRateLimit } from "@/lib/security-rate-limit";
import { retryDatabaseRead } from "@/lib/database-read-retry";

/** Call before looking up credentials or comparing passwords, including unknown accounts. */
export async function consumeLoginRateLimits(destination: string): Promise<boolean> {
  const ip = (await headers()).get("x-forwarded-for")?.split(",")[0]?.trim().slice(0, 128) || "unknown";
  const windowSeconds = 900;
  if (!(await consumeRateLimit({ scope: "login-global", keys: [], limit: 1000, windowSeconds }))) return false;
  if (!(await consumeRateLimit({ scope: "login-ip", keys: [ip], limit: 30, windowSeconds }))) return false;
  return consumeRateLimit({ scope: "login-destination", keys: [destination.trim().toLowerCase()], limit: 10, windowSeconds });
}

const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export async function currentUser() {
  const token = (await cookies()).get("sof_session")?.value;
  if (!token) return null;
  const demo = demoModeEnabled();
  const [user] =
    await retryDatabaseRead(() => db()`SELECT u.id,u.name,u.email,u.role,u.is_demo FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=${digest(token)} AND s.expires_at>now() AND u.is_demo=${demo}`);
  return user ?? null;
}

export async function requireUser() {
  const user = await currentUser();
  if (!user) throw new Error("Silakan masuk ke akun Anda.");
  return user;
}

export async function requireAdmin() {
  const user = await requireUser();
  if (!hasCapability(user.role, "settings")) throw new Error("Akses ditolak.");
  return user;
}

export async function requireFinance() {
  const user = await requireUser();
  if (!hasCapability(user.role, "finance"))
    throw new Error("Akses ditolak.");
  return user;
}

export async function requireCheckIn() {
  const user = await requireUser();
  if (!hasCapability(user.role, "checkin"))
    throw new Error("Akses ditolak.");
  return user;
}

export async function requireStreamOperator() {
  const user = await requireUser();
  if (!hasCapability(user.role, "stream"))
    throw new Error("Akses ditolak.");
  return user;
}

export async function createSession(userId: string, expected?: { role: string; passwordHash: string }) {
  const token = randomBytes(32).toString("base64url");
  const created = await db().begin(async (tx) => {
    const [user] = await tx`SELECT is_demo,role,password_hash FROM users WHERE id=${userId} FOR UPDATE`;
    if (!user) throw new Error("Akun tidak ditemukan.");
    if (expected && (user.role !== expected.role || user.password_hash !== expected.passwordHash)) return false;
    if (user.is_demo && user.role === "CUSTOMER")
      await tx`DELETE FROM sessions WHERE user_id=${userId}`;
    await tx`INSERT INTO sessions(token_hash,user_id,expires_at) VALUES (${digest(token)},${userId},now()+interval '7 days')`;
    return true;
  });
  if (!created) return false;
  (await cookies()).set("sof_session", token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 604800,
  });
  return true;
}

export async function endSession() {
  const token = (await cookies()).get("sof_session")?.value;
  if (token)
    await db()`DELETE FROM sessions WHERE token_hash=${digest(token)}`;
  (await cookies()).delete("sof_session");
}
