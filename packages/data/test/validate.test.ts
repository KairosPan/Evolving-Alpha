import { test } from "node:test";
import assert from "node:assert/strict";
import { storeFromBars } from "#data/store.ts";
import { compareBars, findMissingRows, parseTencentDayKline } from "#data/validate.ts";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { bar, sec } from "./helpers.ts";

const CAL: IsoDate[] = ["2026-02-24", "2026-02-25", "2026-02-26", "2026-02-27"];
const px = { o: 1000, h: 1010, l: 990, c: 1005, pc: 1000 };

test("missing rows are reported for listed stocks without a row", () => {
  const bars: DailyBar[] = [];
  for (const d of CAL) {
    bars.push(bar("sh600030", d, px)); // always present
    if (d !== "2026-02-25") bars.push(bar("sh600010", d, px)); // gap on 02-25
    bars.push(bar("sz000020", d, d === "2026-02-26" ? { ...px, v: 0, s: "SUSPENDED" } : px)); // suspended row is a row
    if (d <= "2026-02-25") bars.push(bar("sz000050", d, px)); // delists 02-25: gone afterwards
    if (d >= "2026-02-26") bars.push(bar("sz000060", d, px)); // lists 02-26: absent before
  }
  const store = storeFromBars(
    bars,
    [sec("sh600010"), sec("sh600030"), sec("sz000020"), sec("sz000050", "2010-01-04", "2026-02-25"), sec("sz000060", "2026-02-26")],
    CAL,
  );
  assert.deepEqual(findMissingRows(store), [{ date: "2026-02-25", codes: ["sh600010"] }]);
});

test("a stock missing on its delisting day is reported", () => {
  const bars = [bar("sh600030", "2026-02-24", px), bar("sh600030", "2026-02-25", px), bar("sz000050", "2026-02-24", px)];
  const store = storeFromBars(bars, [sec("sh600030"), sec("sz000050", "2010-01-04", "2026-02-25")], ["2026-02-24", "2026-02-25"]);
  assert.deepEqual(findMissingRows(store), [{ date: "2026-02-25", codes: ["sz000050"] }]);
});

test("compareBars counts exact cent matches and lists mismatches", () => {
  const ours = [bar("sh600010", "2025-03-03", { o: 1000, h: 1010, l: 990, c: 1005, pc: 1000 })];
  const res = compareBars(ours, [{ date: "2025-03-03", open: 1000, high: 1011, low: 990, close: 1005 }]);
  assert.deepEqual(res, { compared: 1, matched: 0, mismatches: [{ date: "2025-03-03", field: "high", ours: 1010, theirs: 1011 }] });
});

test("compareBars matches identical bars and flags a date we lack", () => {
  const ours = [bar("sh600010", "2025-03-03", px)];
  const res = compareBars(ours, [
    { date: "2025-03-03", open: 1000, high: 1010, low: 990, close: 1005 },
    { date: "2025-03-04", open: 1, high: 2, low: 1, close: 2 },
  ]);
  assert.equal(res.compared, 2);
  assert.equal(res.matched, 1);
  assert.deepEqual(res.mismatches, [{ date: "2025-03-04", field: "missing_row", ours: 0, theirs: 2 }]);
});

test("parseTencentDayKline reads [date, open, close, high, low, vol] into cents", () => {
  const body = JSON.stringify({ code: 0, msg: "", data: { sh600000: { day: [["2025-03-03", "10.190", "10.150", "10.220", "10.080", "430109.000"]] } } });
  assert.deepEqual(parseTencentDayKline(body, "sh600000"), [{ date: "2025-03-03", open: 1019, close: 1015, high: 1022, low: 1008 }]);
  assert.throws(() => parseTencentDayKline(JSON.stringify({ code: 0, data: { sh600000: { qfqday: [] } } }), "sh600000"), /no unadjusted/);
});

test("parseTencentDayKline parses prices exactly from the decimal string", () => {
  const one = (v: string) => parseTencentDayKline(JSON.stringify({ code: 0, data: { sh600000: { day: [["2025-03-03", v, v, v, v, "1"]] } } }), "sh600000")[0]?.open;
  assert.equal(one("10.190"), 1019);
  assert.equal(one("10.1900"), 1019);
  assert.equal(one("10"), 1000);
  assert.equal(one("0.01"), 1);
  assert.throws(() => one("10.195"), /bad price/);
  assert.throws(() => one("1e2"), /bad price/);
  assert.throws(() => one("-1.00"), /bad price/);
  assert.throws(() => one("0.00"), /bad price/);
});

test("parseTencentDayKline rejects error status and malformed rows", () => {
  assert.throws(() => parseTencentDayKline(JSON.stringify({ code: 1, data: {} }), "sh600000"), /error status/);
  assert.throws(() => parseTencentDayKline(JSON.stringify({ code: 0, data: { sh600000: { day: [["03/03/2025", "1", "1", "1", "1", "1"]] } } }), "sh600000"), /bad row/);
  assert.throws(() => parseTencentDayKline(JSON.stringify({ code: 0, data: { sh600000: { day: ["x"] } } }), "sh600000"), /bad row/);
  assert.throws(() => parseTencentDayKline("not json", "sh600000"), /not JSON/);
});
