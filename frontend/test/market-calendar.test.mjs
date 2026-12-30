import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  CALENDAR_COVERAGE, YEARS, calendarFrom, getMarketSession, isKnownTradingDate, previousTradingDates, tradingDaysBetween,
} from "../market-calendar.mjs";
import { LAST_COVERED, LAST_TRADING_DAY, PAST_CALENDAR, dayAfter } from "./fixtures/calendar-edge.mjs";

const session = (localTime) => getMarketSession(new Date(`${localTime}+08:00`));

test("National Day preserves September 30 quotes and names October 8 reopening", () => {
  const actual = session("2026-10-02T10:00:00");
  assert.deepEqual(actual, {
    date: "2026-10-02",
    status: "holiday",
    label: "国庆节休市",
    expectedQuoteDate: "2026-09-30",
    isOpen: false,
    nextTradingDate: "2026-10-08",
    calendarCoverage: CALENDAR_COVERAGE,
    reason: "国庆节休市，报价日期应取最近已知交易日。",
    source:
      "https://www.sse.com.cn/disclosure/announcement/general/c/c_20260915_10832273.shtml",
  });
});

test("every announced holiday range is closed and resumes on its announced date", () => {
  const cases = [
    ["2026-01-01", "2026-01-03", null, "2026-01-05"],
    ["2026-02-15", "2026-02-23", "2026-02-13", "2026-02-24"],
    ["2026-04-04", "2026-04-06", "2026-04-03", "2026-04-07"],
    ["2026-05-01", "2026-05-05", "2026-04-30", "2026-05-06"],
    ["2026-06-19", "2026-06-21", "2026-06-18", "2026-06-22"],
    ["2026-09-25", "2026-09-27", "2026-09-24", "2026-09-28"],
    ["2026-10-01", "2026-10-07", "2026-09-30", "2026-10-08"],
  ];
  for (const [first, last, previous, next] of cases) {
    for (
      let cursor = Date.parse(`${first}T00:00:00Z`);
      cursor <= Date.parse(`${last}T00:00:00Z`);
      cursor += 86_400_000
    ) {
      const date = new Date(cursor).toISOString().slice(0, 10);
      const actual = session(`${date}T10:00:00`);
      assert.equal(actual.status, "holiday", date);
      assert.equal(actual.isOpen, false, date);
      assert.equal(actual.expectedQuoteDate, previous, date);
      assert.equal(actual.nextTradingDate, next, date);
    }
    assert.equal(session(`${next}T10:00:00`).status, "morning", next);
  }
});

test("2027: every announced holiday range is closed, from its first day to its last", () => {
  // SSE notice 上证函〔2026〕4229号, 2026-12-23. The last trading day before and
  // the reopening day the notice names.
  const cases = [
    ["元旦", "2027-01-01", "2027-01-03", "2026-12-31", "2027-01-04"],
    ["春节", "2027-02-05", "2027-02-13", "2027-02-04", "2027-02-15"],
    ["清明节", "2027-04-03", "2027-04-05", "2027-04-02", "2027-04-06"],
    ["劳动节", "2027-05-01", "2027-05-05", "2027-04-30", "2027-05-06"],
    ["端午节", "2027-06-09", "2027-06-09", "2027-06-08", "2027-06-10"],
    ["中秋节", "2027-09-15", "2027-09-15", "2027-09-14", "2027-09-16"],
    ["国庆节", "2027-10-01", "2027-10-07", "2027-09-30", "2027-10-08"],
  ];
  assert.equal(YEARS[2027].holidays.length, cases.length);
  for (const [name, first, last, previous, next] of cases) {
    for (let date = first; date <= last; date = dayAfter(date)) {
      const actual = session(`${date}T10:00:00`);
      assert.equal(actual.status, "holiday", date);
      assert.equal(actual.label, `${name}休市`, date);
      assert.equal(actual.source, YEARS[2027].source, date);
      assert.equal(actual.expectedQuoteDate, previous, date);
      assert.equal(actual.nextTradingDate, next, date);
      assert.equal(isKnownTradingDate(date), false, date);
    }
    for (const open of [previous, next]) {
      assert.equal(session(`${open}T10:00:00`).status, "morning", open);
      assert.equal(isKnownTradingDate(open), true, open);
    }
    assert.equal(session(`${previous}T15:00:00`).nextTradingDate, next, previous);
    assert.deepEqual(previousTradingDates(next, 1), [previous], next);
    assert.equal(tradingDaysBetween(previous, next), 1, next);
  }
  // The weekend days the notice names as closed around the make-up workdays.
  for (const date of ["2027-01-31", "2027-02-14", "2027-05-08", "2027-09-26", "2027-10-09"]) {
    assert.equal(session(`${date}T10:00:00`).status, "weekend", date);
  }
});

test("December 31, 2026 leads into January 4, 2027 and back", () => {
  assert.equal(session("2026-12-31T15:00:00").nextTradingDate, "2027-01-04");
  assert.deepEqual(previousTradingDates("2027-01-04", 2), ["2026-12-31", "2026-12-30"]);
  const opening = session("2027-01-04T09:00:00");
  assert.equal(opening.status, "preopen");
  assert.equal(opening.expectedQuoteDate, "2026-12-31");
  assert.equal(opening.source, YEARS[2027].source);
  assert.equal(session("2027-01-04T09:15:00").expectedQuoteDate, "2027-01-04");
});

test("ordinary and make-up-work weekends remain closed", () => {
  const cases = [
    ["2026-01-04", null, "2026-01-05"],
    ["2026-02-14", "2026-02-13", "2026-02-24"],
    ["2026-02-28", "2026-02-27", "2026-03-02"],
    ["2026-05-09", "2026-05-08", "2026-05-11"],
    ["2026-09-20", "2026-09-18", "2026-09-21"],
    ["2026-10-10", "2026-10-09", "2026-10-12"],
    ["2026-10-11", "2026-10-09", "2026-10-12"],
  ];
  for (const [date, previous, next] of cases) {
    const actual = session(`${date}T10:00:00`);
    assert.equal(actual.status, "weekend", date);
    assert.equal(actual.isOpen, false, date);
    assert.equal(actual.expectedQuoteDate, previous, date);
    assert.equal(actual.nextTradingDate, next, date);
  }
});

test("session boundaries are half-open and only active quote phases are open", () => {
  const cases = [
    ["00:00:00", "preopen", false, "2026-09-30"],
    ["09:14:59.999", "preopen", false, "2026-09-30"],
    ["09:15:00", "auction", true, "2026-10-08"],
    ["09:24:59.999", "auction", true, "2026-10-08"],
    ["09:25:00", "preopen", false, "2026-10-08"],
    ["09:29:59.999", "preopen", false, "2026-10-08"],
    ["09:30:00", "morning", true, "2026-10-08"],
    ["11:29:59.999", "morning", true, "2026-10-08"],
    ["11:30:00", "lunch", false, "2026-10-08"],
    ["12:59:59.999", "lunch", false, "2026-10-08"],
    ["13:00:00", "afternoon", true, "2026-10-08"],
    ["14:56:59.999", "afternoon", true, "2026-10-08"],
    ["14:57:00", "closing", true, "2026-10-08"],
    ["14:59:59.999", "closing", true, "2026-10-08"],
    ["15:00:00", "postmarket", false, "2026-10-08"],
    ["23:59:59.999", "postmarket", false, "2026-10-08"],
  ];
  for (const [time, status, open, expected] of cases) {
    const actual = session(`2026-10-08T${time}`);
    assert.equal(actual.status, status, time);
    assert.equal(actual.isOpen, open, time);
    assert.equal(actual.expectedQuoteDate, expected, time);
    assert.equal(actual.nextTradingDate, "2026-10-09", time);
  }
});

test("China date and session are independent of source timezone notation and host timezone", () => {
  const instant = "2026-10-08T01:30:00Z";
  const expected = session("2026-10-08T09:30:00");
  assert.deepEqual(getMarketSession(new Date(instant)), expected);
  assert.deepEqual(
    getMarketSession(new Date("2026-10-07T21:30:00-04:00")),
    expected,
  );
  const moduleURL = new URL("../market-calendar.mjs", import.meta.url).href;
  const script = `import { getMarketSession } from ${JSON.stringify(moduleURL)}; process.stdout.write(JSON.stringify(getMarketSession(new Date(${JSON.stringify(instant)}))));`;
  for (const timezone of ["UTC", "America/New_York", "Asia/Shanghai"]) {
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      {
        env: { ...process.env, TZ: timezone },
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), expected, timezone);
  }
});

test("China midnight, month end, and weekend transitions select the right dates", () => {
  const beforeMidnight = getMarketSession(new Date("2026-09-30T15:59:59.999Z"));
  const afterMidnight = getMarketSession(new Date("2026-09-30T16:00:00Z"));
  assert.equal(beforeMidnight.date, "2026-09-30");
  assert.equal(beforeMidnight.status, "postmarket");
  assert.equal(afterMidnight.date, "2026-10-01");
  assert.equal(afterMidnight.status, "holiday");
  assert.equal(afterMidnight.expectedQuoteDate, "2026-09-30");
  assert.equal(session("2026-03-02T09:00:00").expectedQuoteDate, "2026-02-27");
  assert.equal(session("2026-04-30T15:01:00").nextTradingDate, "2026-05-06");
});

test("year-edge searches stop at verified coverage without inferring adjacent years", () => {
  const januaryPreopen = session("2026-01-05T09:00:00");
  assert.equal(januaryPreopen.status, "preopen");
  assert.equal(januaryPreopen.expectedQuoteDate, null);
  assert.equal(januaryPreopen.nextTradingDate, "2026-01-06");
  assert.equal(session("2026-01-05T09:15:00").expectedQuoteDate, "2026-01-05");
  const december = session(`${LAST_TRADING_DAY}T15:00:00`);
  assert.equal(december.expectedQuoteDate, LAST_TRADING_DAY);
  assert.equal(december.nextTradingDate, null);
  assert.equal(
    getMarketSession(new Date("2025-12-31T16:00:00Z")).date,
    "2026-01-01",
  );
  assert.equal(
    getMarketSession(new Date(`${LAST_COVERED}T16:00:00Z`)).status,
    "unknown",
  );
});

test("uncovered years and invalid input return explicit unknown metadata", () => {
  for (const date of ["2025-12-31", PAST_CALENDAR]) {
    const actual = session(`${date}T10:00:00`);
    assert.equal(actual.date, date);
    assert.equal(actual.status, "unknown");
    assert.equal(actual.isOpen, false);
    assert.equal(actual.expectedQuoteDate, null);
    assert.equal(actual.nextTradingDate, null);
    assert.equal(actual.calendarCoverage, CALENDAR_COVERAGE);
    assert.match(actual.reason, /不在覆盖范围/);
  }
  for (const input of [
    new Date("invalid"),
    null,
    "2026-10-08T10:00:00+08:00",
  ]) {
    const actual = getMarketSession(input);
    assert.equal(actual.status, "unknown");
    assert.equal(actual.date, null);
    assert.equal(actual.expectedQuoteDate, null);
    assert.equal(actual.nextTradingDate, null);
    assert.equal(actual.isOpen, false);
  }
});

test("default invocation is safe and does not mutate an injected Date", () => {
  assert.equal(getMarketSession().calendarCoverage, CALENDAR_COVERAGE);
  const injected = new Date("2026-10-08T01:30:00Z");
  const original = injected.getTime();
  getMarketSession(injected);
  assert.equal(injected.getTime(), original);
});

// A made-up next year, only to prove the calendar crosses years from data
// alone. These are NOT 2027's real holidays; those are tested further up.
const FAKE_SOURCE = "https://example.test/fake-next-year-notice";
const FAKE_HOLIDAY_SOURCE = "https://example.test/fake-next-year-holiday";
const twoYears = () =>
  calendarFrom({
    2026: YEARS[2026],
    2027: {
      source: FAKE_SOURCE,
      holidays: [
        { start: "2027-01-01", end: "2027-01-05", name: "假元旦", source: FAKE_HOLIDAY_SOURCE },
      ],
    },
  });
const at = (calendar, localTime) =>
  calendar.getMarketSession(new Date(`${localTime}+08:00`));

test("the built-in table starts in 2026 and the exports are calendarFrom over it", () => {
  const years = Object.keys(YEARS);
  assert.equal(years[0], "2026");
  assert.ok(Object.isFrozen(YEARS) && Object.isFrozen(YEARS[2026].holidays));
  const own = calendarFrom(YEARS);
  const last = years[years.length - 1];
  assert.equal(own.coverage, years.length === 1 ? "2026" : `2026–${last}`);
  assert.equal(CALENDAR_COVERAGE, own.coverage);
  assert.deepEqual([own.firstDate, own.lastDate], ["2026-01-01", `${last}-12-31`]);
  assert.equal(LAST_COVERED, own.lastDate);
  for (const time of ["2026-10-02T10:00:00", "2026-12-31T15:00:00", `${PAST_CALENDAR}T10:00:00`, "2025-12-31T10:00:00"]) {
    assert.deepEqual(at(own, time), session(time), time);
  }
});

test("with a next year present, December 31 leads into it past its opening holiday", () => {
  const calendar = twoYears();
  const december = at(calendar, "2026-12-31T15:00:00");
  assert.equal(december.nextTradingDate, "2027-01-06");
  assert.equal(december.calendarCoverage, "2026–2027");
  for (const date of ["2027-01-01", "2027-01-04", "2027-01-05"]) {
    const closed = at(calendar, `${date}T10:00:00`);
    assert.equal(closed.status, "holiday", date);
    assert.equal(closed.label, "假元旦休市", date);
    assert.equal(closed.source, FAKE_HOLIDAY_SOURCE, date);
    assert.equal(closed.expectedQuoteDate, "2026-12-31", date);
    assert.equal(closed.nextTradingDate, "2027-01-06", date);
  }
  const opening = at(calendar, "2027-01-06T09:00:00");
  assert.equal(opening.status, "preopen");
  assert.equal(opening.expectedQuoteDate, "2026-12-31");
  assert.equal(opening.source, FAKE_SOURCE);
  assert.doesNotMatch(opening.reason, /超出/);
  assert.equal(calendar.isKnownTradingDate("2027-01-05"), false);
  assert.equal(calendar.isKnownTradingDate("2027-01-06"), true);
  assert.deepEqual(calendar.previousTradingDates("2027-01-06", 3), ["2026-12-31", "2026-12-30", "2026-12-29"]);
  assert.equal(calendar.tradingDaysBetween("2026-12-30", "2027-01-07"), 3);
  assert.equal(calendar.getWorkbenchPhase(new Date("2027-01-06T01:00:00Z")).phase, "pre");
  // 2026's own days are unchanged by the extra year.
  assert.deepEqual(at(calendar, "2026-10-02T10:00:00"), { ...session("2026-10-02T10:00:00"), calendarCoverage: "2026–2027" });
});

test("two years: coverage, reason text and null past the last year", () => {
  const calendar = twoYears();
  assert.equal(calendar.coverage, "2026–2027");
  assert.deepEqual([calendar.firstDate, calendar.lastDate], ["2026-01-01", "2027-12-31"]);
  const lastDay = at(calendar, "2027-12-31T15:00:00");
  assert.equal(lastDay.status, "postmarket");
  assert.equal(lastDay.nextTradingDate, null);
  for (const [date, source] of [["2028-01-03", FAKE_SOURCE], ["2025-12-31", YEARS[2026].source]]) {
    const outside = at(calendar, `${date}T10:00:00`);
    assert.equal(outside.status, "unknown", date);
    assert.equal(outside.calendarCoverage, "2026–2027", date);
    assert.equal(outside.reason, "只核实了 2026–2027 年交易日历；当前中国日期不在覆盖范围内。", date);
    assert.equal(outside.source, source, date);
    assert.equal(outside.nextTradingDate, null, date);
    assert.equal(calendar.isKnownTradingDate(date), null, date);
    assert.equal(calendar.getWorkbenchPhase(new Date(`${date}T02:00:00Z`)).phase, "unknown", date);
  }
  assert.equal(calendar.tradingDaysBetween("2027-12-30", "2028-01-03"), null);
  const firstPreopen = at(calendar, "2026-01-05T09:00:00");
  assert.equal(firstPreopen.expectedQuoteDate, null);
  assert.match(firstPreopen.reason, /上一交易日超出已核实的 2026–2027 年日历/);
  assert.match(session("2026-01-05T09:00:00").reason, new RegExp(`上一交易日超出已核实的 ${CALENDAR_COVERAGE} 年日历`));
});

test("a year table with a gap, a stray holiday or a missing source is refused", () => {
  const year = (y, holidays = []) => ({ source: `https://example.test/${y}`, holidays });
  assert.throws(() => calendarFrom({}), RangeError);
  assert.throws(() => calendarFrom({ 2026: year(2026), 2028: year(2028) }), /consecutive/);
  assert.throws(
    () => calendarFrom({ 2026: year(2026, [{ start: "2026-12-31", end: "2027-01-01", name: "跨年", source: "x" }]) }),
    /inside its year/,
  );
  assert.throws(
    () => calendarFrom({ 2026: year(2026, [{ start: "2026-02-30", end: "2026-03-01", name: "坏日子", source: "x" }]) }),
    /inside its year/,
  );
  assert.throws(
    () => calendarFrom({ 2026: year(2026, [{ start: "2026-05-01", end: "2026-05-01", name: "劳动节" }]) }),
    /no source/,
  );
  assert.throws(() => calendarFrom({ 2026: { holidays: [] } }), /no source/);
});
