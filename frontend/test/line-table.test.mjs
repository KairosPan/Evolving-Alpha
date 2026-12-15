import test from "node:test";
import assert from "node:assert/strict";
import { alertsOf, cellOfTable, columnsOf, tableOf } from "../line-table.mjs";

const day = (date, over = {}) => ({ date, known: true, sealed: false, one: false, touched: false, down: false, downIntraday: false,
  first: null, last: null, broken: null, streak: 0, previousStreak: 0, change: 0, volume: 1000, previousVolume: 1000, gain: null, turnover: null, seal: null, ...over });
const sealed = (date, streak, over = {}) => day(date, { sealed: true, streak, previousStreak: streak - 1, first: 93000, last: 93000, broken: 0, change: 10, ...over });

test("a cell says what the day was", () => {
  assert.deepEqual(cellOfTable(sealed("d", 3, { first: 93400, last: 134300, broken: 6, turnover: 19.2, seal: 8.7e6 })),
    { k: "up", streak: 3, first: 93400, last: 134300, broken: 6, type: null, turnover: 19.2, seal: 8.7e6 });
  assert.equal(cellOfTable(sealed("d", 2, { one: true })).type, "一字");
  assert.equal(cellOfTable(sealed("d", 2, { boardType: "T字板" })).type, "T字");
  assert.equal(cellOfTable(sealed("d", 2, { boardType: "换手板" })).type, "换手");
  assert.deepEqual(cellOfTable(day("d", { touched: true, change: 3.1 })), { k: "touch", change: 3.1 });
  assert.deepEqual(cellOfTable(day("d", { down: true, change: -10 })), { k: "down", change: -10 });
  assert.deepEqual(cellOfTable(day("d", { change: -1.3, volume: 2500, previousVolume: 1000 })), { k: "none", change: -1.3, volumeTimes: 2.5 });
  assert.equal(cellOfTable(day("d", { change: 1, previousVolume: null })).volumeTimes, null);
  assert.deepEqual(cellOfTable(day("d", { known: false })), { k: "gap" });
});

test("the columns are the stocks with an identity and those that were highest or first by gain, eight at most", () => {
  const m = (symbol, short) => ({ symbol, name: symbol, short, days: [] });
  const members = [m("a", "总龙"), m("b", ""), m("c", "跟风"), m("d", ""), m("e", "")];
  const events = new Map([["b", [{ kind: "highest" }]], ["d", [{ kind: "firstBoard" }]], ["e", [{ kind: "gainTop" }]]]);
  assert.deepEqual(columnsOf(members, events).map((x) => x.symbol), ["a", "b", "c", "e"]);
  assert.deepEqual(columnsOf([m("x", ""), m("y", ""), m("z", ""), m("w", "")], new Map()).map((x) => x.symbol), ["x", "y", "z"]);
  const many = Array.from({ length: 12 }, (_, i) => m(`s${i}`, "跟风"));
  assert.equal(columnsOf(many, new Map()).length, 8);
});

test("the table runs from the ignition day to today, with the market's counts, forty rows at most", () => {
  const dates = ["2026-11-27", "2026-11-30", "2026-12-01"];
  const columns = [{ symbol: "a", name: "电科网安", short: "总龙", days: [day(dates[0], { change: 9.2 }), sealed(dates[1], 1, { gain: 10 }), day(dates[2], { change: -1.3, gain: 8.6 })] },
    { symbol: "b", name: "格尔软件", short: "", days: [sealed(dates[1], 1, { gain: 10 })] }];
  const records = new Map([[dates[1], { totals: { up: 221, broken: 20, down: 0 } }], [dates[2], { totals: { up: 64, broken: 9, down: 16 } }]]);
  const table = tableOf({ columns, records, from: "2026-11-30", dates });
  assert.equal(table.from, "2026-11-30");
  assert.deepEqual(table.rows.map((row) => [row.date, row.marketUp, row.marketDown, row.cells.map((cell) => cell.k)]),
    [["2026-11-30", 221, 0, ["up", "up"]], ["2026-12-01", 64, 16, ["none", "gap"]]]);
  assert.deepEqual(table.gains, [{ symbol: "a", percent: 8.6 }, null]);
  const long = Array.from({ length: 50 }, (_, i) => `d${String(i).padStart(2, "0")}`);
  assert.equal(tableOf({ columns: [], records: new Map(), dates: long }).rows.length, 40);
  assert.equal(tableOf({ columns: [], records: new Map(), dates: long }).rows[0].date, "d10");
  assert.equal(tableOf({ columns, records, dates }).from, "2026-11-27");
});

test("alerts: a dragon that did not seal or hit the limit-down, and a change at the top; none on a stale day", () => {
  const dragon = { symbol: "a", name: "电科网安", short: "总龙", days: [sealed("d1", 5, { gain: 110 }), day("d2", { down: true, change: -10, gain: 89 })] };
  const other = { symbol: "b", name: "东信和平", short: "补涨龙", days: [sealed("d1", 3, { gain: 60 }), sealed("d2", 4, { gain: 95 })] };
  const got = alertsOf({ members: [dragon, other], live: false, fresh: true });
  assert.deepEqual(got.map((x) => x.kind), ["dragonDown", "gainTopChanged", "highestChanged"]);
  assert.equal(got[0].text, "电科网安（总龙）今天跌停。");
  assert.equal(got[1].text, "起爆以来涨幅第一从电科网安换成了东信和平。");
  assert.deepEqual(alertsOf({ members: [dragon, other], live: false, fresh: false }), []);
  const waiting = { ...dragon, days: [sealed("d1", 5), day("d2", { change: 2 })] };
  assert.equal(alertsOf({ members: [waiting], live: true, fresh: true })[0].text, "电科网安（总龙）昨天 5 板，今天还没封板。");
  assert.equal(alertsOf({ members: [waiting], live: false, fresh: true })[0].text, "电科网安（总龙）今天断板。");
  const dipped = { ...dragon, days: [sealed("d1", 5), day("d2", { downIntraday: true })] };
  assert.equal(alertsOf({ members: [dipped], live: true, fresh: true })[0].text, "电科网安（总龙）今天盘中跌停过。");
  const plain = { symbol: "c", name: "某股", short: "跟风", days: [sealed("d1", 2), day("d2", { down: true })] };
  assert.deepEqual(alertsOf({ members: [plain], live: false, fresh: true }), []);
});
