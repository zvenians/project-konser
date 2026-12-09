import { z } from "zod";

export const diagnosticInput = z.object({
  diagnostic: z.enum(["EMAIL", "WHATSAPP"]),
  id: z.uuid(),
  kind: z.enum(["OTP", "PDF", "ORDER", "RESEND", "DONATION", "LIVESTREAM", "CLAIM_OTP", "CALLBACK"]),
  code: z.string().regex(/^\d{6}$/).optional(),
}).strict().refine(input => input.kind === "CLAIM_OTP"
  ? input.diagnostic === "WHATSAPP" && Boolean(input.code)
  : input.code === undefined && (input.diagnostic === "WHATSAPP" ? input.kind !== "PDF" : ["OTP", "PDF"].includes(input.kind)));

export type DiagnosticInput = z.infer<typeof diagnosticInput>;

export function diagnosticMessage(input: DiagnosticInput, origin: string, generatedCode: string) {
  const reference = `PENGUJIAN-${input.id}`;
  const claim = `${origin}/claim-ticket`;
  switch (input.kind) {
    case "CALLBACK":
    case "ORDER": return { template: "symphony_order_delivery", variables: [reference, claim, `${origin}/livestream`] };
    case "RESEND": return { template: "symphony_ticket_resend", variables: [reference, claim] };
    case "DONATION": return { template: "symphony_donation", variables: ["PENGUJIAN — BUKAN DONASI NYATA", `${origin}/donate`] };
    case "LIVESTREAM": return { template: "symphony_livestream", variables: [reference, `${origin}/livestream`] };
    default: return { template: "symphony_otp", variables: [input.kind === "CLAIM_OTP" ? input.code! : generatedCode, "5"] };
  }
}
