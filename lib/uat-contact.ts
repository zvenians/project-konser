import { isUatMode, uatRecipientAllowed } from "./uat-policy";

export function assertUatBuyerContact(phone: string, email?: string | null) {
  if (!isUatMode()) return;
  if (
    !uatRecipientAllowed("WHATSAPP", phone) ||
    (email && !uatRecipientAllowed("EMAIL", email))
  )
    throw new Error("UAT_CONTACT_NOT_ALLOWED");
}
