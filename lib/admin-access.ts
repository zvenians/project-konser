import "server-only";
import { redirect } from "next/navigation";
import { currentUser } from "@/lib/auth";
import { staffHome } from "@/lib/admin-routes";
import { hasCapability, type StaffCapability } from "@/lib/permissions";

export async function staffPage(capability?: StaffCapability) {
  const user = await currentUser();
  if (!user) redirect("/admin/login");
  const home = staffHome(user.role);
  if (!home) redirect("/admin/login");
  if (capability && !hasCapability(user.role, capability)) redirect(home);
  return user;
}
