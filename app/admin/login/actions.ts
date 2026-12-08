"use server";

import { compare } from "bcryptjs";
import { redirect } from "next/navigation";
import { z } from "zod";
import { createSession, endSession, consumeLoginRateLimits } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { staffHome } from "@/lib/admin-routes";

const inputs = z.object({
  email: z.email().trim().max(254),
  password: z.string().min(1).refine((value) => Buffer.byteLength(value, "utf8") <= 72),
});
const dummyHash = "$2b$12$Z2Yuj0G3dJLr6U943rD1x.rPms9VE4oBTrJbrt1R5DReOQugPAdky";

export async function staffLogin(form: FormData) {
  const input = inputs.safeParse(Object.fromEntries(form));
  if (!input.success) redirect("/admin/login?status=invalid");
  const email = input.data.email.toLowerCase();
  if (demoModeEnabled()) redirect("/admin/login?status=invalid");
  if (!(await consumeLoginRateLimits(email))) redirect("/admin/login?status=invalid");
  const user = await db().begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${"staff-login:" + email}, 0))`;
    const [attempt] = await tx`SELECT locked_until FROM login_attempts WHERE email=${email}`;
    if (attempt?.locked_until && new Date(attempt.locked_until).getTime() > Date.now()) return null;
    const [staff] = await tx`SELECT id,role,password_hash FROM users
      WHERE email=${email} AND is_demo=false
      AND role IN ('ADMIN','FINANCE','CHECK_IN','STREAM_OPERATOR')`;
    const verified = await compare(input.data.password, staff?.password_hash ?? dummyHash);
    if (staff && verified) {
      await tx`DELETE FROM login_attempts WHERE email=${email}`;
      return staff;
    }
    await tx`INSERT INTO login_attempts(email,attempts,window_started_at) VALUES (${email},1,now())
      ON CONFLICT(email) DO UPDATE SET
      attempts=CASE WHEN login_attempts.window_started_at<now()-interval '15 minutes' THEN 1 ELSE login_attempts.attempts+1 END,
      window_started_at=CASE WHEN login_attempts.window_started_at<now()-interval '15 minutes' THEN now() ELSE login_attempts.window_started_at END,
      locked_until=CASE WHEN login_attempts.attempts>=9 AND login_attempts.window_started_at>=now()-interval '15 minutes' THEN now()+interval '15 minutes' ELSE NULL END`;
    return null;
  });
  const home = user && staffHome(user.role);
  if (!home || !user || !(await createSession(user.id, { role: user.role, passwordHash: user.password_hash }))) {
    redirect("/admin/login?status=invalid");
  }
  redirect(home);
}

export async function staffLogout() {
  await endSession();
  redirect("/admin/login");
}
