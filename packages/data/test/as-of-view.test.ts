import { test } from "node:test";
import assert from "node:assert/strict";
import { asOf, FutureDataAccessError } from "#data/as-of-view.ts";
import { isEntryEligible } from "#data/rules.ts";
import { storeFromBars } from "#data/store.ts";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { bar, sec } from "./helpers.ts";

const CALENDAR: IsoDate[] = ["2026-02-10", "2026-02-11", "2026-02-12", "2026-02-13", "2026-02-24", "2026-02-25", "2026-02-26", "2026-02-27", "2026-03-02"];
const DATA_DAYS = CALENDAR.slice(0, 8);

// Synthetic mini store: sz000040 lists 2026-02-24; sh600050 delists 2026-02-26 (last row 2026-02-25).
const bars: DailyBar[] = [];
for (const d of DATA_DAYS) {
  bars.push(bar("sh600010", d, { o: 1000, h: 1010, l: 990, c: 1005, pc: 1000 }));
  if (d >= "2026-02-24") bars.push(bar("sz000040", d, { o: 800, h: 880, l: 790, c: 870, pc: 800 }));
  if (d <= "2026-02-25") bars.push(bar("sh600050", d, { o: 300, h: 310, l: 295, c: 305, pc: 300 }));
}
const store = storeFromBars(bars, [sec("sh600010"), sec("sz000040", "2026-02-24"), sec("sh600050", "2010-01-04", "2026-02-26")], CALENDAR);

test("reading a future bar throws", () => {
  const v = asOf(store, "2026-02-13");
  assert.throws(() => v.bar("sh600010", "2026-02-24"), FutureDataAccessError);
});

test("bar defaults to asOf", () => {
  assert.equal(asOf(store, "2026-02-13").bar("sh600010")?.date, "2026-02-13");
});

test("history never includes days after asOf", () => {
  assert.deepEqual(
    asOf(store, "2026-02-13").history("sh600010", 3).map((b) => b.date),
    ["2026-02-11", "2026-02-12", "2026-02-13"],
  );
});

test("history returns fewer rows when the code has less history", () => {
  assert.deepEqual(asOf(store, "2026-02-25").history("sz000040", 5).map((b) => b.date), ["2026-02-24", "2026-02-25"]);
});

test("universe is the codes with a row on asOf", () => {
  assert.deepEqual(asOf(store, "2026-02-13").universe(), ["sh600010", "sh600050"]);
  assert.deepEqual(asOf(store, "2026-02-26").universe(), ["sh600010", "sz000040"]);
});

test("tradingDays returns the last n days up to asOf", () => {
  assert.deepEqual(asOf(store, "2026-02-24").tradingDays(3), ["2026-02-12", "2026-02-13", "2026-02-24"]);
  assert.deepEqual(asOf(store, "2026-02-11").tradingDays(5), ["2026-02-10", "2026-02-11"]);
});

test("security master hides future listings and future delistings", () => {
  assert.equal(asOf(store, "2026-02-13").security("sz000040"), undefined);
  assert.equal(asOf(store, "2026-02-13").security("sh600050")?.delistDate, null);
  assert.equal(asOf(store, "2026-02-26").security("sh600050")?.delistDate, "2026-02-26");
});

test("tradingDaysSinceListing counts the listing day as 1", () => {
  assert.equal(asOf(store, "2026-02-24").tradingDaysSinceListing("sz000040"), 1);
  assert.equal(asOf(store, "2026-02-26").tradingDaysSinceListing("sz000040"), 3);
  assert.equal(asOf(store, "2026-02-13").tradingDaysSinceListing("sz000040"), 0);
});

test("a listing before the calendar start is seasoned, not new", () => {
  const s = storeFromBars([bar("sh600010", "2026-02-10", { o: 1000, h: 1010, l: 990, c: 1005, pc: 1000 })],
    [sec("sh600010", "2009-01-05"), sec("sh600011", "2026-02-10")], ["2026-02-10", "2026-02-11"]);
  const v = asOf(s, "2026-02-10");
  assert.equal(v.tradingDaysSinceListing("sh600010"), Number.MAX_SAFE_INTEGER);
  assert.equal(v.tradingDaysSinceListing("sh600011"), 1);
  assert.deepEqual(isEntryEligible({ security: v.security("sh600010"), bar: v.bar("sh600010"), tradingDaysSinceListing: v.tradingDaysSinceListing("sh600010"), date: "2026-02-10" }), { ok: true });
});

test("snapshotId embeds the dataset hash prefix and asOf", () => {
  assert.equal(asOf(store, "2026-02-13").snapshotId, `snap:d1:${store.datasetHash.slice(0, 16)}:2026-02-13`);
});

test("asOf rejects dates beyond lastDate", () => {
  assert.throws(() => asOf(store, "2026-03-02"), FutureDataAccessError);
});

test("history and tradingDays reject invalid n", () => {
  const v = asOf(store, "2026-02-13");
  for (const n of [NaN, -1, 1.5]) {
    assert.throws(() => v.history("sh600010", n), RangeError);
    assert.throws(() => v.tradingDays(n), RangeError);
  }
  assert.deepEqual(v.history("sh600010", 0), []);
  assert.deepEqual(v.tradingDays(0), []);
});

test("security returns a copy, not the store's object", () => {
  const v = asOf(store, "2026-02-13");
  assert.notEqual(v.security("sh600010"), store.security("sh600010"));
  assert.deepEqual(v.security("sh600010"), store.security("sh600010"));
});
