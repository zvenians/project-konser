const startsAt = "2027-03-07T19:00:00+07:00";
const endsAt = "2027-03-07T22:00:00+07:00";
const timezone = "Asia/Jakarta";
const date = (locale: string) => new Intl.DateTimeFormat(locale, {
  timeZone: timezone, dateStyle: "full"
}).format(new Date(startsAt)).replace(/\b0(\d)\b/, "$1");
export const schedule = {
  startsAt, endsAt, timezone,
  date: { id: date("id-ID"), en: date("en-US") },
  time: "19.00–22.00 WIB",
} as const;
