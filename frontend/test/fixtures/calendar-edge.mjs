// Dates at the edge of the verified trading calendar, derived from it so the
// tests that use them keep working when a year is added to YEARS.
import { CALENDAR_LAST_DATE, isKnownTradingDate, previousTradingDates } from "../../market-calendar.mjs";

const DAY_MS = 86_400_000;

/** The YYYY-MM-DD `n` calendar days after `date` (before it when negative). */
export const dayAfter = (date, n = 1) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** The last day the calendar covers (2027-12-31 while 2027 is the last year). */
export const LAST_COVERED = CALENDAR_LAST_DATE;

/** The last trading day the calendar covers. */
export const LAST_TRADING_DAY = isKnownTradingDate(LAST_COVERED)
  ? LAST_COVERED
  : previousTradingDates(LAST_COVERED, 1)[0];

/** The first Monday past the calendar (2028-01-03 while 2027 is the last year): a
 * weekday, so a test on it fails for the calendar, not for a weekend. */
export const PAST_CALENDAR = (() => {
  let day = dayAfter(LAST_COVERED);
  while (new Date(`${day}T00:00:00Z`).getUTCDay() !== 1) day = dayAfter(day);
  return day;
})();
