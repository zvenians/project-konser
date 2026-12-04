"use server";

import { after } from "next/server";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireFinance } from "@/lib/auth";
import { demoModeEnabled } from "@/lib/demo-config";
import { processDeliveryJobs, retryDeliveryJob } from "@/lib/delivery-worker";
import { pageNumber } from "@/lib/admin-view";

export async function resend(form: FormData) {
  const staff = await requireFinance();
  if (demoModeEnabled()) throw new Error("Kirim ulang tidak tersedia pada mode demo.");
  const id = z.uuid().parse(form.get("id"));
  const requeued = await retryDeliveryJob(id, String(staff.id));
  if (requeued) after(async () => {
    await processDeliveryJobs(1, { jobId: id }).catch(() => console.error("Delivery retry deferred."));
  });
  redirect("/admin/deliveries?" + new URLSearchParams({
    q: String(form.get("q") ?? "").slice(0, 100),
    channel: String(form.get("channel") ?? "").slice(0, 10),
    page: String(pageNumber(String(form.get("page")))),
    result: requeued ? "queued" : "unavailable",
  }));
}
