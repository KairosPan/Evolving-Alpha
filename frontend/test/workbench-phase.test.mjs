import test from "node:test";
import assert from "node:assert/strict";
import { getWorkbenchPhase, isKnownTradingDate, tradingDaysBetween } from "../market-calendar.mjs";
import { LAST_COVERED, PAST_CALENDAR } from "./fixtures/calendar-edge.mjs";

const at = (local) => getWorkbenchPhase(new Date(`${local}+08:00`));

test("corrections open at 09:15 and close at 15:00", () => {
  const cases = [
    ["2026-12-04T08:59:00", "pre", "盘前"], ["2026-12-04T09:15:00", "mid", "盘中"],
    ["2026-12-04T09:27:00", "mid", "盘中"], ["2026-12-04T11:45:00", "mid", "盘中"],
    ["2026-12-04T14:58:00", "mid", "盘中"], ["2026-12-04T15:00:00", "post", "盘后"],
    ["2026-12-05T10:00:00", "post", "盘后"], ["2026-10-02T10:00:00", "post", "盘后"],
  ];
  for (const [time, phase, label] of cases) {
    const got = at(time);
    assert.deepEqual([got.phase, got.label], [phase, label], time);
  }
});

test("outside calendar coverage the phase is unknown, never guessed", () => {
  const got = at(`${PAST_CALENDAR}T10:00:00`);
  assert.deepEqual([got.phase, got.label, got.date], ["unknown", "日历缺失", PAST_CALENDAR]);
});

test("trading-day helpers", () => {
  assert.equal(isKnownTradingDate("2026-12-04"), true);
  assert.equal(isKnownTradingDate("2026-12-05"), false);
  assert.equal(isKnownTradingDate("2026-10-02"), false);
  assert.equal(isKnownTradingDate(PAST_CALENDAR), null);
  assert.equal(tradingDaysBetween("2026-11-26", "2026-12-04"), 6);
  assert.equal(tradingDaysBetween("2026-11-30", "2026-12-04"), 4);
  assert.equal(tradingDaysBetween("2026-12-04", "2026-12-04"), 0);
  assert.equal(tradingDaysBetween(LAST_COVERED, PAST_CALENDAR), null);
});

test("malformed or impossible dates are unknown, not answered", () => {
  for (const date of ["2026-02-30", "2026-13-01", "2026-0x", "2026-06", ["2026-12-04"], 20261204]) {
    assert.equal(isKnownTradingDate(date), null, String(date));
  }
  assert.equal(tradingDaysBetween("2026-0x", "2026-12-04"), null);
  assert.equal(tradingDaysBetween("2026-12-01", "2026-12-0x"), null);
  assert.equal(tradingDaysBetween("2026-12-01", "2026-02-30"), null);
});
