export const CUSTOM_SLUG = "persembahan-sukacita";
export const CUSTOM_NAME = "Persembahan Sukacita";
export const HARD_MIN = 1;
export const HARD_MAX = 10_000_000;

// Only normalize complete rupiah groups. Never strip signs or decimal fractions.
export function normalizeGiftInput(raw: string) {
  const value = raw.trim();
  return /^(?:Rp\s*)?[1-9]\d{0,2}(?:\.\d{3})+$/i.test(value)
    ? value.replace(/^Rp\s*/i, "").replaceAll(".", "")
    : raw;
}

export function givingTime(value: string, locale: "id" | "en") {
  return (
    new Date(value).toLocaleString(locale === "id" ? "id-ID" : "en-GB", {
      timeZone: "Asia/Jakarta",
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }) + " WIB"
  );
}

export function giftUpdates<T extends { id: string }>(
  feed: { recent: T[]; cursor?: string; newCount?: number },
  previous: string | undefined,
  resumed: boolean,
) {
  if (!previous || !feed.cursor || BigInt(feed.cursor) <= BigInt(previous))
    return { count: 0, queue: [] };
  const fresh = feed.recent.filter((g) => BigInt(g.id) > BigInt(previous));
  return {
    count: feed.newCount ?? fresh.length,
    queue: resumed ? [] : fresh.slice(0, 3).reverse(),
  };
}
export type GivingSettings = {
  custom: boolean;
  live: boolean;
  leaderboard: boolean;
  appreciation: boolean;
  seconds: number;
  min: number;
  max: number;
  description: string;
  descriptionEn: string;
  reminders: boolean;
  reminderHours: number[];
};
export const DEFAULT_GIVING: GivingSettings = {
  custom: true,
  live: false,
  leaderboard: false,
  appreciation: false,
  seconds: 6,
  min: HARD_MIN,
  max: HARD_MAX,
  description:
    "Berapa pun nominalnya, setiap pemberian sangat berarti bagi pembangunan dan pelayanan kami.",
  descriptionEn:
    "Every gift, whatever the amount, helps us build our church and serve our community.",
  reminders: false,
  reminderHours: [6, 1],
};
export function validAmount(raw: unknown, min = HARD_MIN, max = HARD_MAX) {
  if (typeof raw !== "string" && typeof raw !== "number") return false;
  return (
    /^[1-9]\d{0,7}$/.test(String(raw)) &&
    Number.isSafeInteger(Number(raw)) &&
    Number(raw) >= Math.max(HARD_MIN, min) &&
    Number(raw) <= Math.min(HARD_MAX, max)
  );
}
export function parseGiving(value: unknown): GivingSettings {
  if (typeof value === "string") value = JSON.parse(value);
  const cfg = {
    ...DEFAULT_GIVING,
    ...(typeof value === "object" && value ? value : {}),
  };
  if (
    typeof cfg.min !== "number" ||
    typeof cfg.max !== "number" ||
    !validAmount(cfg.min) ||
    !validAmount(cfg.max) ||
    cfg.min > cfg.max ||
    !Number.isInteger(cfg.seconds) ||
    cfg.seconds < 5 ||
    cfg.seconds > 8 ||
    !Array.isArray(cfg.reminderHours) ||
    [
      cfg.custom,
      cfg.live,
      cfg.leaderboard,
      cfg.appreciation,
      cfg.reminders,
    ].some((x) => typeof x !== "boolean")
  )
    throw Error("INVALID_GIVING_CONFIGURATION");
  return cfg;
}
