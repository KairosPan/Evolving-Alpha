import { test } from "node:test";
import assert from "node:assert/strict";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { FutureDataAccessError, asOf } from "#data/as-of-view.ts";
import {
  adjustedCloses, closeToMa, consecutiveBoards, drawdownFromPeak, historyUntil, isBrokenBoard, isLimitDownClose,
  isLimitUpClose, isOneWordLimitUp, limitsAt, maxBoardsWithin, nDayReturn, pctChange, relStrength, upperShadowPct,
} from "#features/stock.ts";
import { bar, sec } from "../../data/test/helpers.ts";
import { scenario } from "../../replay/test/fixtures.ts";

const DAYS: IsoDate[] = ["2025-02-24", "2025-02-25", "2025-02-26", "2025-02-27", "2025-02-28"];
const S: DailyBar[] = [
  bar("sh600010", "2025-02-24", { o: 1000, h: 1100, l: 995, c: 1100, pc: 1000 }),
  bar("sh600010", "2025-02-25", { o: 1150, h: 1210, l: 1140, c: 1210, pc: 1100 }),
  bar("sh600010", "2025-02-26", { o: 1331, h: 1331, l: 1331, c: 1331, pc: 1210 }),
  bar("sh600010", "2025-02-27", { o: 1350, h: 1464, l: 1340, c: 1400, pc: 1331 }),
  bar("sh600010", "2025-02-28", { o: 1380, h: 1390, l: 1260, c: 1260, pc: 1400 }),
];

test("limit flags follow the daily limits", () => {
  const v = asOf(scenario(S, { days: DAYS }), "2025-02-28");
  assert.deepEqual(limitsAt(v, "sh600010", "2025-02-27"), { up: 1464, down: 1198 });
  assert.equal(isLimitUpClose(v, "sh600010", "2025-02-26"), true);
  assert.equal(isOneWordLimitUp(v, "sh600010", "2025-02-26"), true);
  assert.equal(isOneWordLimitUp(v, "sh600010", "2025-02-25"), false);
  assert.equal(isBrokenBoard(v, "sh600010", "2025-02-27"), true);
  assert.equal(isLimitDownClose(v, "sh600010", "2025-02-28"), true);
  assert.equal(consecutiveBoards(v, "sh600010", "2025-02-26"), 3);
  assert.equal(consecutiveBoards(v, "sh600010", "2025-02-27"), 0);
  assert.equal(maxBoardsWithin(v, "sh600010", "2025-02-28", 5), 3);
  assert.equal(maxBoardsWithin(v, "sh600010", "2025-02-28", 2), 0);
  assert.ok(Math.abs(upperShadowPct(v, "sh600010", "2025-02-27")! - 64 / 1331) < 1e-15);
  assert.ok(Math.abs(pctChange(v, "sh600010", "2025-02-27")! - (1400 / 1331 - 1)) < 1e-15);
  assert.deepEqual(historyUntil(v, "sh600010", "2025-02-26", 2).map((b) => b.date), ["2025-02-25", "2025-02-26"]);
});

test("a suspended day neither breaks nor extends a streak", () => {
  const cal: IsoDate[] = ["2025-02-24", "2025-02-25", "2025-02-26", "2025-02-27", "2025-02-28"];
  const rows = [
    S[0]!, S[1]!,
    bar("sh600010", "2025-02-26", { o: 1210, h: 1210, l: 1210, c: 1210, pc: 1210, v: 0, s: "SUSPENDED" }),
    bar("sh600010", "2025-02-27", { o: 1331, h: 1331, l: 1331, c: 1331, pc: 1210 }),
  ];
  const v = asOf(scenario(rows, { days: cal.slice(0, 4) }), "2025-02-27");
  assert.equal(consecutiveBoards(v, "sh600010", "2025-02-27"), 3);
  assert.equal(maxBoardsWithin(v, "sh600010", "2025-02-27", 4), 3);
  assert.equal(isLimitUpClose(v, "sh600010", "2025-02-26"), null);
});

test("unknown risk-warning makes limit features null", () => {
  const rows = S.map((b) => (b.date === "2025-02-26" ? { ...b, riskWarning: null } : b));
  const v = asOf(scenario(rows, { days: DAYS }), "2025-02-28");
  assert.equal(isLimitUpClose(v, "sh600010", "2025-02-26"), null);
  assert.equal(maxBoardsWithin(v, "sh600010", "2025-02-28", 5), null);
  assert.equal(consecutiveBoards(v, "sh600010", "2025-02-27"), 0);
});

test("index codes and missing rows have no limit features", () => {
  const rows = [...S, bar("sh000001", "2025-02-28", { o: 300000, h: 300000, l: 300000, c: 300000, pc: 300000 })];
  const v = asOf(scenario(rows, { days: DAYS, securities: [sec("sh600010"), sec("sh000001", "2010-01-04", null, "INDEX")] }), "2025-02-28");
  assert.equal(isLimitUpClose(v, "sh000001", "2025-02-28"), null);
  assert.equal(limitsAt(v, "sh600010", "2025-02-24") !== null, true);
  assert.equal(limitsAt(v, "sh600099", "2025-02-28"), null);
});

const E: IsoDate[] = ["2025-03-03", "2025-03-04", "2025-03-05", "2025-03-06", "2025-03-07", "2025-03-10"];
const [D1, D2, D3, D4] = E as [IsoDate, IsoDate, IsoDate, IsoDate, IsoDate, IsoDate];

function exDivStore(tail: [number, number] = [980, 990]) {
  const stock = [
    bar("sh600010", D1, { o: 1000, h: 1000, l: 1000, c: 1000, pc: 1000 }),
    bar("sh600010", D2, { o: 1020, h: 1020, l: 1020, c: 1020, pc: 1000 }),
    bar("sh600010", D3, { o: 960, h: 960, l: 960, c: 960, pc: 969 }),
    bar("sh600010", D4, { o: 972, h: 972, l: 972, c: 972, pc: 960 }),
    bar("sh600010", E[4]!, { o: tail[0], h: tail[0], l: tail[0], c: tail[0], pc: 972 }),
    bar("sh600010", E[5]!, { o: tail[1], h: tail[1], l: tail[1], c: tail[1], pc: tail[0] }),
  ];
  const idx = [300000, 303000, 306000, 309000, 310000, 311000].map((c, i, a) =>
    bar("sh000001", E[i]!, { o: c, h: c, l: c, c, pc: i === 0 ? c : a[i - 1]! }));
  return scenario([...stock, ...idx], {
    days: E,
    securities: [sec("sh600010"), sec("sh000001", "2010-01-04", null, "INDEX")],
  });
}

test("adjusted closes chain through the ex-dividend day", () => {
  const v = asOf(exDivStore(), D4);
  assert.deepEqual(adjustedCloses(v, "sh600010", D4, 4)!.map((x) => Math.round(x * 1e6) / 1e6), [950, 969, 960, 972]);
  assert.ok(Math.abs(closeToMa(v, "sh600010", D4, 4)! - (972 / 962.75 - 1)) < 1e-12);
  assert.ok(Math.abs(drawdownFromPeak(asOf(exDivStore(), D3), "sh600010", D3, 3)! - (960 / 969 - 1)) < 1e-12);
  assert.ok(Math.abs(nDayReturn(v, "sh600010", D4, 3)! - (972 / 950 - 1)) < 1e-12);
  assert.ok(Math.abs(relStrength(v, "sh600010", D4, 3)! - (972 / 950 - 1 - 0.03)) < 1e-12);
  assert.equal(closeToMa(v, "sh600010", D4, 5), null);
});

test("Review Focus 1: features ignore bars after the as-of date", () => {
  const a = asOf(exDivStore(), D4);
  const b = asOf(exDivStore([5000, 10]), D4);
  const all = (v: typeof a) => [
    limitsAt(v, "sh600010", D4), isLimitUpClose(v, "sh600010", D4), isOneWordLimitUp(v, "sh600010", D4),
    isBrokenBoard(v, "sh600010", D4), isLimitDownClose(v, "sh600010", D4), consecutiveBoards(v, "sh600010", D4),
    maxBoardsWithin(v, "sh600010", D4, 4), pctChange(v, "sh600010", D4), upperShadowPct(v, "sh600010", D4),
    adjustedCloses(v, "sh600010", D4, 4), closeToMa(v, "sh600010", D4, 4), drawdownFromPeak(v, "sh600010", D4, 4),
    nDayReturn(v, "sh600010", D4, 3), relStrength(v, "sh600010", D4, 3), historyUntil(v, "sh600010", D4, 3),
  ];
  assert.deepEqual(all(a), all(b));
  const early = asOf(exDivStore(), D3);
  for (const f of [limitsAt, isLimitUpClose, isOneWordLimitUp, isBrokenBoard, isLimitDownClose, consecutiveBoards, pctChange, upperShadowPct]) {
    assert.throws(() => f(early, "sh600010", D4), FutureDataAccessError);
  }
  assert.throws(() => historyUntil(early, "sh600010", D4, 2), FutureDataAccessError);
  assert.throws(() => adjustedCloses(early, "sh600010", D4, 2), FutureDataAccessError);
  assert.throws(() => closeToMa(early, "sh600010", D4, 2), FutureDataAccessError);
  assert.throws(() => maxBoardsWithin(early, "sh600010", D4, 2), FutureDataAccessError);
  assert.throws(() => relStrength(early, "sh600010", D4, 2), FutureDataAccessError);
});

test("long history with asOf after date matches asOf = date and reads history once", () => {
  const days: IsoDate[] = [];
  const rows: DailyBar[] = [];
  let prev = 1000;
  for (let i = 0; i < 30; i++) {
    const d = `2025-04-${String(i + 1).padStart(2, "0")}` as IsoDate;
    days.push(d);
    const c = i % 7 === 3 ? Math.round(prev * 1.1) : prev + 3;
    rows.push(bar("sh600010", d, { o: c, h: c, l: c, c, pc: prev }));
    prev = c;
  }
  const idx = days.map((d, i) => bar("sh000001", d, { o: 300000 + i * 100, h: 300000 + i * 100, l: 300000 + i * 100, c: 300000 + i * 100, pc: 300000 + Math.max(0, i - 1) * 100 }));
  const store = scenario([...rows, ...idx], { days, securities: [sec("sh600010"), sec("sh000001", "2010-01-04", null, "INDEX")] });
  const date = days[24] as IsoDate;
  const at = asOf(store, date);
  const later = asOf(store, days[29] as IsoDate);
  let calls = 0;
  const counted = { ...later, history: (c: string, n: number) => (calls++, later.history(c, n)) };
  assert.deepEqual(adjustedCloses(counted, "sh600010", date, 22), adjustedCloses(at, "sh600010", date, 22));
  assert.equal(calls, 1);
  assert.equal(maxBoardsWithin(counted, "sh600010", date, 21), maxBoardsWithin(at, "sh600010", date, 21));
  assert.equal(calls, 2);
  assert.equal(nDayReturn(later, "sh600010", date, 20), nDayReturn(at, "sh600010", date, 20));
  assert.deepEqual(historyUntil(later, "sh600010", date, 21), historyUntil(at, "sh600010", date, 21));
  assert.notEqual(adjustedCloses(at, "sh600010", date, 22), null);
});

test("no calendar read when date equals asOf; bounded reads otherwise", () => {
  const v = asOf(exDivStore(), D4);
  let tdCalls = 0;
  const spy = { ...v, tradingDays: (n: number) => (tdCalls++, v.tradingDays(n)) };
  adjustedCloses(spy, "sh600010", D4, 3);
  maxBoardsWithin(spy, "sh600010", D4, 3);
  assert.equal(tdCalls, 0);
  const later = asOf(exDivStore(), E[5] as IsoDate);
  assert.deepEqual(historyUntil(later, "sh600010", D2, 5).map((b) => b.date), [D1, D2]);
  assert.deepEqual(historyUntil(later, "sh600010", E[5] as IsoDate, 2).map((b) => b.date), [E[4], E[5]]);
});
