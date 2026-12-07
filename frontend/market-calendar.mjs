// Read-only quote freshness metadata, not an order-admission calendar.
// Coverage is deliberately limited to the verified 2026 SSE notices below.
const CALENDAR_YEAR = "2026";
const FIRST_DATE = "2026-01-01";
const LAST_DATE = "2026-12-31";
const DAY_MS = 86_400_000;
const ANNUAL_SOURCE =
  "https://www.sse.com.cn/disclosure/announcement/general/c/c_20251222_10802507.shtml";
const AUTUMN_SOURCE =
  "https://www.sse.com.cn/disclosure/announcement/general/c/c_20260915_10832273.shtml";

const holidays = [
  {
    start: "2026-01-01",
    end: "2026-01-03",
    name: "元旦",
    source: ANNUAL_SOURCE,
  },
  {
    start: "2026-02-15",
    end: "2026-02-23",
    name: "春节",
    source: ANNUAL_SOURCE,
  },
  {
    start: "2026-04-04",
    end: "2026-04-06",
    name: "清明节",
    source: ANNUAL_SOURCE,
  },
  {
    start: "2026-05-01",
    end: "2026-05-05",
    name: "劳动节",
    source: ANNUAL_SOURCE,
  },
  {
    start: "2026-06-19",
    end: "2026-06-21",
    name: "端午节",
    source: ANNUAL_SOURCE,
  },
  {
    start: "2026-09-25",
    end: "2026-09-27",
    name: "中秋节",
    source: AUTUMN_SOURCE,
  },
  {
    start: "2026-10-01",
    end: "2026-10-07",
    name: "国庆节",
    source: AUTUMN_SOURCE,
  },
];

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

const isCovered = (date) => date >= FIRST_DATE && date <= LAST_DATE;
const holidayOn = (date) =>
  holidays.find((holiday) => date >= holiday.start && date <= holiday.end);
const utcDay = (date) => Date.parse(`${date}T00:00:00Z`);
const isWeekend = (date) => [0, 6].includes(new Date(utcDay(date)).getUTCDay());
const isTradingDate = (date) =>
  isCovered(date) && !isWeekend(date) && !holidayOn(date);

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
 *
 * @param {Date} [now]
 * @returns {{date: string|null, status: string, label: string,
 * expectedQuoteDate: string|null, isOpen: boolean, nextTradingDate: string|null,
 * calendarCoverage: '2026', reason: string, source: string}}
 */
export function getMarketSession(now = new Date()) {
  const result = {
    date: null,
    status: "unknown",
    label: "交易日历未知",
    expectedQuoteDate: null,
    isOpen: false,
    nextTradingDate: null,
    calendarCoverage: CALENDAR_YEAR,
    reason: "观测时间无效，无法判断报价日期。",
    source: ANNUAL_SOURCE,
  };
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return result;

  const parts = Object.fromEntries(
    chinaClock.formatToParts(now).map((part) => [part.type, part.value]),
  );
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  result.date = date;
  if (!isCovered(date)) {
    result.reason = "只核实了 2026 年交易日历；当前中国日期不在覆盖范围内。";
    return result;
  }

  result.nextTradingDate = adjacentTradingDate(date, 1);
  const holiday = holidayOn(date);
  if (holiday || isWeekend(date)) {
    result.status = holiday ? "holiday" : "weekend";
    result.label = holiday ? `${holiday.name}休市` : "周末休市";
    result.source = holiday?.source ?? ANNUAL_SOURCE;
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
    result.reason += " 上一交易日超出已核实的 2026 年日历，未推测其日期。";
  }
  return result;
}

// Caller-supplied dates must be real YYYY-MM-DD days; Date.parse rolls
// 2026-02-30 over to March and returns NaN for month 13, so round-trip it.
function isKnownDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return false;
  }
  const day = utcDay(date);
  return (
    Number.isFinite(day) &&
    new Date(day).toISOString().slice(0, 10) === date &&
    isCovered(date)
  );
}

/**
 * Whether a China calendar date (YYYY-MM-DD) is a trading day.
 * @param {string} date
 * @returns {boolean|null} null when the date is malformed or outside verified
 * coverage.
 */
export function isKnownTradingDate(date) {
  return isKnownDate(date) ? isTradingDate(date) : null;
}

/**
 * The `n` trading days before `date`, nearest first. Fewer when the verified
 * calendar runs out; none when `date` is malformed or outside it.
 * @param {string} date
 * @param {number} n
 * @returns {string[]}
 */
export function previousTradingDates(date, n) {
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
export function tradingDaysBetween(from, to) {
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

const PHASE_LABELS = {
  pre: "盘前",
  mid: "盘中",
  post: "盘后",
  unknown: "日历缺失",
};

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
export function getWorkbenchPhase(now = new Date()) {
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
