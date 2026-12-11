"use server";

import { hash } from "bcryptjs";
import { revalidatePath } from "next/cache";
import type { TransactionSql } from "postgres";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { demoModeEnabled } from "@/lib/demo-config";
import { serverLog } from "@/lib/logger";
import {
  changeRoleInput,
  createAccountInput,
  resetPasswordInput,
  type AccountResult,
} from "./account-input";

type Code = NonNullable<AccountResult["code"]>;

async function manageAccount(
  action: string,
  mutate: (tx: TransactionSql, actorId: string, demo: boolean) => Promise<Code>,
): Promise<AccountResult> {
  try {
    const actor = await currentUser();
    if (actor?.role !== "ADMIN") return { code: "forbidden" };
    const actorId = String(actor.id);
    const demo = demoModeEnabled();
    const code = await db().begin(async (tx) => {
      // Serialize account administration and recheck the actor after taking the lock.
      await tx`SELECT pg_advisory_xact_lock(427312)`;
      const [admin] = await tx`
        SELECT id FROM users
        WHERE id=${actorId} AND role='ADMIN' AND is_demo=${demo} FOR UPDATE`;
      if (!admin) return "forbidden";
      return mutate(tx, actorId, demo);
    });
    if (code === "created" || code === "roleSaved" || code === "passwordReset")
      revalidatePath("/admin/users");
    return { code };
  } catch {
    serverLog("error", "staff_account_mutation_failed", { action });
    return { code: "unexpected" };
  }
}

export async function createStaffAccount(
  _state: AccountResult,
  form: FormData,
): Promise<AccountResult> {
  return manageAccount("CREATE_STAFF_ACCOUNT", async (tx, actorId, demo) => {
    const parsed = createAccountInput.safeParse(Object.fromEntries(form));
    if (!parsed.success) return "invalid";
    const { name, email, username, password, role } = parsed.data;
    const passwordHash = await hash(password, 12);
    const [user] = await tx`
      INSERT INTO users(name,email,username,role,password_hash,is_demo)
      VALUES (${name},${email},${username},${role},${passwordHash},${demo})
      ON CONFLICT DO NOTHING RETURNING id`;
    if (!user) return "duplicate";
    await tx`
      INSERT INTO audit_logs(actor_id,action,resource_id,details)
      VALUES (${actorId},'CREATE_STAFF_ACCOUNT',${user.id},${tx.json({ role })})`;
    return "created";
  });
}

export async function changeStaffRole(
  _state: AccountResult,
  form: FormData,
): Promise<AccountResult> {
  return manageAccount("SET_USER_ROLE", async (tx, actorId, demo) => {
    const parsed = changeRoleInput.safeParse(Object.fromEntries(form));
    if (!parsed.success) return "invalid";
    const { userId, role } = parsed.data;
    const [target] = await tx`
      SELECT role FROM users WHERE id=${userId} AND is_demo=${demo} AND role<>'CUSTOMER' FOR UPDATE`;
    if (!target) return "missing";
    if (target.role === role) return "roleSaved";
    if (userId === actorId) return "self";
    if (target.role === "ADMIN" && role !== "ADMIN") {
      const [admins] = await tx`
        SELECT count(*)::int AS total FROM users WHERE role='ADMIN' AND is_demo=${demo}`;
      if (admins.total <= 1) return "lastAdmin";
    }
    await tx`UPDATE users SET role=${role} WHERE id=${userId}`;
    await tx`DELETE FROM sessions WHERE user_id=${userId}`;
    await tx`
      INSERT INTO audit_logs(actor_id,action,resource_id,details)
      VALUES (${actorId},'SET_USER_ROLE',${userId},${tx.json({ from: String(target.role), to: role })})`;
    return "roleSaved";
  });
}

export async function resetStaffPassword(
  _state: AccountResult,
  form: FormData,
): Promise<AccountResult> {
  return manageAccount("RESET_STAFF_PASSWORD", async (tx, actorId, demo) => {
    const parsed = resetPasswordInput.safeParse(Object.fromEntries(form));
    if (!parsed.success) return "invalid";
    const { userId, password } = parsed.data;
    const [target] = await tx`
      SELECT email FROM users WHERE id=${userId} AND is_demo=${demo} AND role<>'CUSTOMER' FOR UPDATE`;
    if (!target) return "missing";
    const passwordHash = await hash(password, 12);
    await tx`UPDATE users SET password_hash=${passwordHash} WHERE id=${userId}`;
    await tx`DELETE FROM sessions WHERE user_id=${userId}`;
    await tx`DELETE FROM login_attempts WHERE email=${String(target.email).toLowerCase()}`;
    await tx`
      INSERT INTO audit_logs(actor_id,action,resource_id)
      VALUES (${actorId},'RESET_STAFF_PASSWORD',${userId})`;
    return "passwordReset";
  });
}
