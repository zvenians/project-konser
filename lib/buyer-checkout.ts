"use server";

import { redirect, RedirectType } from "next/navigation";
import { getURLFromRedirectError } from "next/dist/client/components/redirect";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import * as actions from "@/app/actions";

// The existing actions already set the HttpOnly cookie. Keep the legacy
// redirect inside the server boundary, including on an idempotent retry.
async function checkout(
  kind: "orders" | "donations",
  previous: string,
  form: FormData,
) {
  try {
    return await (
      kind === "orders"
        ? actions.reserveWithFeedback
        : actions.submitDonationWithFeedback
    )(previous, form);
  } catch (error) {
    if (!isRedirectError(error)) throw error;
    const url = getURLFromRedirectError(error);
    const match = /^\/(orders|donations)\/([0-9a-f-]{36})(?:\?.*)?$/i.exec(url);
    if (!match || match[1] !== kind) return "REQUEST_FAILED";
    redirect("/" + kind + "/" + match[2], RedirectType.replace);
  }
}

export async function reserveWithFeedback(previous: string, form: FormData) {
  return checkout("orders", previous, form);
}
export async function submitDonationWithFeedback(
  previous: string,
  form: FormData,
) {
  return checkout("donations", previous, form);
}
