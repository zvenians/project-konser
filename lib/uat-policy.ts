type Environment = Record<string, string | undefined>;
export function isUatMode(env: Environment = process.env) {
  if (env.UAT_MODE !== "true") return false;
  let database: URL;
  try { database = new URL(env.DATABASE_URL ?? ""); } catch { throw new Error("UAT database is required"); }
  if (env.VERCEL_ENV !== "preview" || env.DEMO_MODE === "true" || env.REAL_TRANSACTIONS_ENABLED !== "false" || env.R2_TEST_ENDPOINT !== undefined ||
      database.pathname !== "/sof_uat_dec9" || !env.R2_PREVIEW_BUCKET_NAME ||
      env.R2_PREVIEW_BUCKET_NAME !== "symphony-of-faith-preview" ||
      env.R2_PREVIEW_BUCKET_NAME === env.R2_BUCKET_NAME || env.STORAGE_PROVIDER !== "r2")
    throw new Error("UAT requires its isolated Preview database and private bucket");
  return true;
}
export const UAT_EMAIL = "kevinoloann@gmail.com";
export const UAT_WHATSAPP = "6287810933977";
export function uatRecipientAllowed(channel: "EMAIL"|"WHATSAPP", recipient: string) {
  return channel === "EMAIL" ? recipient.trim().toLowerCase() === UAT_EMAIL : recipient.replace(/\D/g, "") === UAT_WHATSAPP;
}
