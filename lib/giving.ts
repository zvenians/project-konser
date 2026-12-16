export const CUSTOM_SLUG = "persembahan-sukacita";
export const CUSTOM_NAME = "Persembahan Sukacita";
export const HARD_MIN = 1;
export const HARD_MAX = 10_000_000;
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
