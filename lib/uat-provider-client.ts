import type { EmailProvider, NotificationProvider, PaymentProvider } from "./providers.ts";
import { ProviderSendError } from "./providers.ts";
import { isUatMode, uatRecipientAllowed } from "./uat-policy.ts";

export function uatProviderRegistry(env: Record<string,string|undefined>, transport: typeof fetch) {
  if (!isUatMode(env)) throw new Error("UAT delivery is disabled");
  async function send(channel: "EMAIL"|"WHATSAPP", input: Record<string,unknown>) {
    if (!uatRecipientAllowed(channel, String(input.recipient)) || !env.UAT_DELIVERY_SECRET || env.UAT_DELIVERY_SECRET.length < 32 ||
      typeof input.reference !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.reference))
      throw new ProviderSendError("UAT recipient restricted", 403);
    const response = await transport("https://symphonyoffaith.online/api/uat/delivery", {
      method:"POST",redirect:"error",signal:AbortSignal.timeout(25_000),
      headers:{authorization:`Bearer ${env.UAT_DELIVERY_SECRET}`,"content-type":"application/json"},
      body:JSON.stringify({channel,...input}),
    });
    const result = await response.json().catch(()=>null) as {reference?:string;status?:string}|null;
    if ([400,401,403,413,429].includes(response.status)) throw new ProviderSendError("UAT delivery",response.status);
    if (!response.ok || !result?.reference || !["SENT","DELIVERED","READ"].includes(result.status ?? ""))
      throw new ProviderSendError("UAT delivery", result?.status === "FAILED" ? 422 : undefined);
    return { reference:result.reference };
  }
  return {
    payment:{mode:"disabled",async createPayment(){throw new Error("UAT uses manual test proof only; no real payment");}} satisfies PaymentProvider,
    notification:{mode:"production",sendTemplate:input=>send("WHATSAPP",input),async sendDocument(){throw new Error("UAT uses private ticket links");}} satisfies NotificationProvider,
    email:{mode:"production",send:input=>send("EMAIL",input)} satisfies EmailProvider,
  };
}
