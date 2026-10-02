import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { getMarketSession } from "../market-calendar.mjs";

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
    calendarCoverage: "2026",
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
  const december = session("2026-12-31T15:00:00");
  assert.equal(december.expectedQuoteDate, "2026-12-31");
  assert.equal(december.nextTradingDate, null);
  assert.equal(
    getMarketSession(new Date("2025-12-31T16:00:00Z")).date,
    "2026-01-01",
  );
  assert.equal(
    getMarketSession(new Date("2026-12-31T16:00:00Z")).status,
    "unknown",
  );
});

test("uncovered years and invalid input return explicit unknown metadata", () => {
  for (const date of ["2025-12-31", "2027-01-04"]) {
    const actual = session(`${date}T10:00:00`);
    assert.equal(actual.date, date);
    assert.equal(actual.status, "unknown");
    assert.equal(actual.isOpen, false);
    assert.equal(actual.expectedQuoteDate, null);
    assert.equal(actual.nextTradingDate, null);
    assert.equal(actual.calendarCoverage, "2026");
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
  assert.equal(getMarketSession().calendarCoverage, "2026");
  const injected = new Date("2026-10-08T01:30:00Z");
  const original = injected.getTime();
  getMarketSession(injected);
  assert.equal(injected.getTime(), original);
});
