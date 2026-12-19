import { schedule } from "./schedule.ts";

export const eventOrganizer = "Gereja Advent Firdaus Tanah Karo";
const dateId = schedule.date.id;

export const eventContent = {
  id: {
    organizer: eventOrganizer,
    time: schedule.time,
    date: dateId,
    about: [
      "Symphony of Faith adalah konser rohani untuk menggalang dana pembangunan gereja GMAHK Jemaat Firdaus Sumbul.",
    ],
    seoTitle: "Symphony of Faith | Konser Rohani Medan 2027",
    seoDescription: `Konser rohani oleh Gereja Advent Firdaus Tanah Karo untuk mendukung pembangunan GMAHK Jemaat Firdaus Sumbul. ${dateId} di Tiara Convention Hall, Medan.`,
    contributionDescription:
      "Dukung pembangunan gereja. Kontribusi ini tidak termasuk tiket.",
  },
  en: {
    organizer: eventOrganizer,
    time: schedule.time,
    date: schedule.date.en,
    about: [
      "Symphony of Faith is a sacred music concert raising funds to build a church for the Firdaus Sumbul Seventh-day Adventist congregation.",
    ],
    seoTitle: "Symphony of Faith | Sacred Music Concert Medan 2027",
    seoDescription: `A sacred music concert by Gereja Advent Firdaus Tanah Karo supporting the construction of Firdaus Sumbul Seventh-day Adventist Church. ${schedule.date.en}, Medan.`,
    contributionDescription:
      "Help build the church. Contributions do not include tickets.",
  },
} as const;
