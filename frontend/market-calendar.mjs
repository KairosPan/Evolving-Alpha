// Read-only quote freshness metadata, not an order-admission calendar.
// Coverage is deliberately limited to the years in YEARS, each verified
// against the stock exchange's own holiday notice.
const DAY_MS = 86_400_000;

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

const SSE_2026_ANNUAL =
  "https://www.sse.com.cn/disclosure/announcement/general/c/c_20251222_10802507.shtml";
const SSE_2026_AUTUMN =
  "https://www.sse.com.cn/disclosure/announcement/general/c/c_20260915_10832273.shtml";
const SSE_2027_ANNUAL =
  "https://www.sse.com.cn/disclosure/announcement/general/c/c_20261223_10841920.shtml";

// The verified trading calendar, one entry per year. Coverage is the span from
// the first year's January 1 to the last year's December 31; years must be
// consecutive. Outside it every answer is "unknown"/null, never a guess.
//
// To add a year (e.g. 2028), edit only this table:
// 1. Take the dates from the SSE (or SZSE) notice text itself, nothing else:
//    not a futures exchange's notice, not the State Council holiday schedule.
// 2. Add `2028: { source, holidays: [...] }` after the last year. `source` is
//    that year's annual notice, shown on its ordinary days.
// 3. One holiday entry per closure period as the notice gives it: the first
//    and last closed day (`start`/`end`, inclusive, weekend days inside
//    included), its `name`, and the `source` URL of the notice that announced
//    it (a later notice, like 2026's autumn one, gets its own URL). Make-up
//    workdays on a weekend need nothing: the market is closed every weekend.
// 4. Run `npm test` in frontend/. Tests past the calendar take its edge from
//    this table (test/fixtures/calendar-edge.mjs), so none should need edits.
// Exported (frozen) only so tests can build a table with an extra year.
export const YEARS = deepFreeze({
  2026: {
    source: SSE_2026_ANNUAL,
    holidays: [
      { start: "2026-01-01", end: "2026-01-03", name: "元旦", source: SSE_2026_ANNUAL },
      { start: "2026-02-15", end: "2026-02-23", name: "春节", source: SSE_2026_ANNUAL },
      { start: "2026-04-04", end: "2026-04-06", name: "清明节", source: SSE_2026_ANNUAL },
      { start: "2026-05-01", end: "2026-05-05", name: "劳动节", source: SSE_2026_ANNUAL },
      { start: "2026-06-19", end: "2026-06-21", name: "端午节", source: SSE_2026_ANNUAL },
      { start: "2026-09-25", end: "2026-09-27", name: "中秋节", source: SSE_2026_AUTUMN },
      { start: "2026-10-01", end: "2026-10-07", name: "国庆节", source: SSE_2026_AUTUMN },
    ],
  },
  2027: {
    source: SSE_2027_ANNUAL,
    holidays: [
      { start: "2027-01-01", end: "2027-01-03", name: "元旦", source: SSE_2027_ANNUAL },
      { start: "2027-02-05", end: "2027-02-13", name: "春节", source: SSE_2027_ANNUAL },
      { start: "2027-04-03", end: "2027-04-05", name: "清明节", source: SSE_2027_ANNUAL },
      { start: "2027-05-01", end: "2027-05-05", name: "劳动节", source: SSE_2027_ANNUAL },
      { start: "2027-06-09", end: "2027-06-09", name: "端午节", source: SSE_2027_ANNUAL },
      { start: "2027-09-15", end: "2027-09-15", name: "中秋节", source: SSE_2027_ANNUAL },
      { start: "2027-10-01", end: "2027-10-07", name: "国庆节", source: SSE_2027_ANNUAL },
    ],
  },
});

const chinaClock = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  calendar: "gregory",
  numberingSystem: "latn",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

const utcDay = (date) => Date.parse(`${date}T00:00:00Z`);
const isWeekend = (date) => [0, 6].includes(new Date(utcDay(date)).getUTCDay());

// Caller-supplied dates must be real YYYY-MM-DD days; Date.parse rolls
// 2026-02-30 over to March and returns NaN for month 13, so round-trip it.
const isRealDate = (date) =>
  typeof date === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(date) &&
  Number.isFinite(utcDay(date)) &&
  new Date(utcDay(date)).toISOString().slice(0, 10) === date;

// Check a year table and freeze a copy: consecutive years, each with a source,
// and holidays that are real, ordered, named, sourced and inside their year.
function checkYears(years) {
  const keys = Object.keys(years ?? {}).sort();
  if (keys.length === 0) throw new RangeError("trading calendar has no year");
  return keys.map((year, index) => {
    if (!/^\d{4}$/.test(year)) throw new RangeError(`not a year: ${year}`);
    if (index > 0 && Number(year) !== Number(keys[index - 1]) + 1) {
      throw new RangeError(
        `trading calendar years must be consecutive: ${keys[index - 1]}, ${year}`,
      );
    }
    const { source, holidays } = years[year] ?? {};
    if (typeof source !== "string" || !source) {
      throw new RangeError(`${year} has no source`);
    }
    if (!Array.isArray(holidays)) throw new RangeError(`${year} has no holidays`);
    for (const holiday of holidays) {
      const { start, end, name } = holiday ?? {};
      if (
        !isRealDate(start) ||
        !isRealDate(end) ||
        start > end ||
        !start.startsWith(`${year}-`) ||
        !end.startsWith(`${year}-`)
      ) {
        throw new RangeError(
          `${year} holiday ${name} is not a range inside its year: ${start}..${end}`,
        );
      }
      if (typeof name !== "string" || !name) {
        throw new RangeError(`${year} holiday ${start} has no name`);
      }
      if (typeof holiday.source !== "string" || !holiday.source) {
        throw new RangeError(`${year} holiday ${start} has no source`);
      }
    }
    return Object.freeze({
      year,
      source,
      holidays: Object.freeze(holidays.map((h) => Object.freeze({ ...h }))),
    });
  });
}

const PHASE_LABELS = {
  pre: "盘前",
  mid: "盘中",
  post: "盘后",
  unknown: "日历缺失",
};

/**
 * The calendar functions over a year table shaped like YEARS. The module's
 * own exports are this over YEARS; tests pass a table with an extra year.
 * @param {Record<string, {source: string, holidays: {start: string,
 * end: string, name: string, source: string}[]}>} years
 */
export function calendarFrom(years) {
  const table = checkYears(years);
  const firstYear = table[0];
  const lastYear = table[table.length - 1];
  const FIRST_DATE = `${firstYear.year}-01-01`;
  const LAST_DATE = `${lastYear.year}-12-31`;
  // One year alone is "2026"; more are a span, "2026–2027".
  const COVERAGE =
    table.length === 1 ? firstYear.year : `${firstYear.year}–${lastYear.year}`;
  const holidays = table.flatMap((entry) => entry.holidays);
  // A date's own year's notice; outside coverage, the nearest year's.
  const sourceFor = (date) =>
    table.find((entry) => date?.startsWith(`${entry.year}-`))?.source ??
    (date && date < FIRST_DATE ? firstYear.source : lastYear.source);

  const isCovered = (date) => date >= FIRST_DATE && date <= LAST_DATE;
  const holidayOn = (date) =>
    holidays.find((holiday) => date >= holiday.start && date <= holiday.end);
  const isTradingDate = (date) =>
    isCovered(date) && !isWeekend(date) && !holidayOn(date);
  const isKnownDate = (date) => isRealDate(date) && isCovered(date);

  // Crosses from one covered year into the next; null past the covered span.
  function adjacentTradingDate(date, direction) {
    let day = utcDay(date);
    for (;;) {
      day += direction * DAY_MS;
      const candidate = new Date(day).toISOString().slice(0, 10);
      if (!isCovered(candidate)) return null;
      if (isTradingDate(candidate)) return candidate;
    }
  }

  /**
   * Describe the ordinary A-share auction/continuous quote session in China time.
   * The provided Date is an absolute instant; the host's timezone is not used.
   *
   * `nextTradingDate` is strictly after `date`, even before today's opening.
   * `expectedQuoteDate` advances at 09:15, including the 09:25–09:30 pause.
   * A null adjacent date means it falls outside verified calendar coverage.
   * `isOpen` marks the configured ordinary quote-changing phases, not proof that
   * an individual security is trading. Post-close services and unscheduled market
   * closures are outside this freshness hint; it must not authorize an order.
   * `calendarCoverage` names the verified years, e.g. "2026–2027".
   *
   * @param {Date} [now]
   * @returns {{date: string|null, status: string, label: string,
   * expectedQuoteDate: string|null, isOpen: boolean, nextTradingDate: string|null,
   * calendarCoverage: string, reason: string, source: string}}
   */
  function getMarketSession(now = new Date()) {
    const result = {
      date: null,
      status: "unknown",
      label: "交易日历未知",
      expectedQuoteDate: null,
      isOpen: false,
      nextTradingDate: null,
      calendarCoverage: COVERAGE,
      reason: "观测时间无效，无法判断报价日期。",
      source: sourceFor(null),
    };
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return result;

    const parts = Object.fromEntries(
      chinaClock.formatToParts(now).map((part) => [part.type, part.value]),
    );
    const date = `${parts.year}-${parts.month}-${parts.day}`;
    result.date = date;
    result.source = sourceFor(date);
    if (!isCovered(date)) {
      result.reason = `只核实了 ${COVERAGE} 年交易日历；当前中国日期不在覆盖范围内。`;
      return result;
    }

    result.nextTradingDate = adjacentTradingDate(date, 1);
    const holiday = holidayOn(date);
    if (holiday || isWeekend(date)) {
      result.status = holiday ? "holiday" : "weekend";
      result.label = holiday ? `${holiday.name}休市` : "周末休市";
      if (holiday) result.source = holiday.source;
      result.expectedQuoteDate = adjacentTradingDate(date, -1);
      result.reason = holiday
        ? `${holiday.name}休市，报价日期应取最近已知交易日。`
        : "周末休市，调休工作日不改变证券市场周末休市安排。";
      return result;
    }

    const minute = Number(parts.hour) * 60 + Number(parts.minute);
    result.expectedQuoteDate =
      minute < 555 ? adjacentTradingDate(date, -1) : date;
    if (minute < 555) {
      result.status = "preopen";
      result.label = "盘前";
      result.reason = "尚未进入 09:15 开盘集合竞价，报价应沿用最近已知交易日。";
    } else if (minute < 565) {
      result.status = "auction";
      result.label = "开盘集合竞价";
      result.reason = "处于开盘集合竞价观察时段，报价日期应为当日。";
      result.isOpen = true;
    } else if (minute < 570) {
      result.status = "preopen";
      result.label = "连续竞价前";
      result.reason =
        "开盘集合竞价已结束，等待 09:30 连续竞价；报价日期仍为当日。";
    } else if (minute < 690) {
      result.status = "morning";
      result.label = "上午连续竞价";
      result.reason = "处于上午连续竞价观察时段，报价日期应为当日。";
      result.isOpen = true;
    } else if (minute < 780) {
      result.status = "lunch";
      result.label = "午间休市";
      result.reason = "午间休市，保留当日上午报价日期。";
    } else if (minute < 897) {
      result.status = "afternoon";
      result.label = "下午连续竞价";
      result.reason = "处于下午连续竞价观察时段，报价日期应为当日。";
      result.isOpen = true;
    } else if (minute < 900) {
      result.status = "closing";
      result.label = "收盘集合竞价";
      result.reason = "处于收盘集合竞价观察时段，报价日期应为当日。";
      result.isOpen = true;
    } else {
      result.status = "postmarket";
      result.label = "常规竞价已结束";
      result.reason =
        "常规竞价观察时段已结束，保留当日报价日期；不判断盘后其他交易服务。";
    }
    if (result.expectedQuoteDate === null) {
      result.reason += ` 上一交易日超出已核实的 ${COVERAGE} 年日历，未推测其日期。`;
    }
    return result;
  }

  /**
   * Whether a China calendar date (YYYY-MM-DD) is a trading day.
   * @param {string} date
   * @returns {boolean|null} null when the date is malformed or outside verified
   * coverage.
   */
  function isKnownTradingDate(date) {
    return isKnownDate(date) ? isTradingDate(date) : null;
  }

  /**
   * The `n` trading days before `date`, nearest first. Fewer when the verified
   * calendar runs out; none when `date` is malformed or outside it.
   * @param {string} date
   * @param {number} n
   * @returns {string[]}
   */
  function previousTradingDates(date, n) {
    const days = [];
    if (!isKnownDate(date)) return days;
    for (let day = adjacentTradingDate(date, -1); day !== null && days.length < n; day = adjacentTradingDate(day, -1)) days.push(day);
    return days;
  }

  /**
   * Count trading days strictly after `from` and on or before `to`.
   * @param {string} from
   * @param {string} to
   * @returns {number|null} null when either end is malformed or outside verified
   * coverage.
   */
  function tradingDaysBetween(from, to) {
    if (!isKnownDate(from) || !isKnownDate(to)) return null;
    let count = 0;
    for (
      let day = adjacentTradingDate(from, 1);
      day !== null && day <= to;
      day = adjacentTradingDate(day, 1)
    ) {
      count += 1;
    }
    return count;
  }

  /**
   * Collapse the quote session into the workbench's three phases.
   * `mid` runs from 09:15 to 15:00, including 09:25–09:30 and the lunch break;
   * closed days and the time after 15:00 are `post`.
   *
   * @param {Date} [now]
   * @returns {{phase: 'pre'|'mid'|'post'|'unknown',
   * label: '盘前'|'盘中'|'盘后'|'日历缺失', date: string|null,
   * session: ReturnType<typeof getMarketSession>}}
   */
  function getWorkbenchPhase(now = new Date()) {
    const session = getMarketSession(now);
    let phase;
    if (session.status === "unknown") {
      phase = "unknown";
    } else if (["weekend", "holiday", "postmarket"].includes(session.status)) {
      phase = "post";
    } else if (
      session.status === "preopen" &&
      session.expectedQuoteDate !== session.date
    ) {
      phase = "pre";
    } else {
      phase = "mid";
    }
    return { phase, label: PHASE_LABELS[phase], date: session.date, session };
  }

  return Object.freeze({
    coverage: COVERAGE,
    firstDate: FIRST_DATE,
    lastDate: LAST_DATE,
    getMarketSession,
    isKnownTradingDate,
    previousTradingDates,
    tradingDaysBetween,
    getWorkbenchPhase,
  });
}

const calendar = calendarFrom(YEARS);

// The verified span, e.g. "2026–2027" / "2026-01-01" / "2027-12-31".
export const {
  coverage: CALENDAR_COVERAGE,
  firstDate: CALENDAR_FIRST_DATE,
  lastDate: CALENDAR_LAST_DATE,
} = calendar;

export const {
  getMarketSession,
  isKnownTradingDate,
  previousTradingDates,
  tradingDaysBetween,
  getWorkbenchPhase,
} = calendar;
