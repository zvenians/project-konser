import "server-only";
import { db } from "@/lib/db";
import { parseGiving } from "./giving";
import { settingValue } from "./settings";
export async function givingSettings() {
  const [row] = await db()`SELECT value FROM site_settings WHERE key='giving'`;
  return parseGiving(settingValue(row?.value));
}
