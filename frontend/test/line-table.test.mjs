import test from "node:test";
import assert from "node:assert/strict";
import { alertsOf, cellOfTable, columnsOf, conclusionAlertsOf, tableOf } from "../line-table.mjs";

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

// The last conclusion (12-14) against today's facts (12-15).
const CONCLUSION = { day: "2026-12-14", stocks: [
  { symbol: "a", name: "电科网安", identity: "总龙", suffix: null },
  { symbol: "b", name: "东信和平", identity: "补涨龙", suffix: null },
  { symbol: "c", name: "格尔软件", identity: "前龙头", suffix: "被卡位" },
  { symbol: "d", name: "吉大正元", identity: "助攻", suffix: null },
] };

test("a conclusion alert names the day of the conclusion", () => {
  const a = { symbol: "a", name: "电科网安", short: "", days: [sealed("2026-12-14", 5, { gain: 110 }), day("2026-12-15", { down: true, change: -10, gain: 89 })] };
  const b = { symbol: "b", name: "东信和平", short: "", days: [sealed("2026-12-14", 3, { gain: 60 }), sealed("2026-12-15", 4, { gain: 95 })] };
  const c = { symbol: "c", name: "格尔软件", short: "", days: [sealed("2026-12-14", 1, { gain: 20 }), day("2026-12-15", { down: true, gain: 8 })] };
  const d = { symbol: "d", name: "吉大正元", short: "", days: [sealed("2026-12-14", 1, { gain: 30 }), day("2026-12-15", { down: true, gain: 17 })] };
  const got = conclusionAlertsOf({ answer: CONCLUSION, members: [a, b, c, d], live: false, fresh: true });
  assert.deepEqual(got.map((x) => [x.kind, x.text]), [
    ["conclusionDragon", "12-14 的结论里电科网安是总龙；今天它跌停。结论收盘后重出。"],
    ["conclusionGainTop", "12-14 的结论里起爆以来涨幅第一是电科网安；今天换成了东信和平。结论收盘后重出。"],
    ["conclusionHighest", "12-14 的结论里身位最高是电科网安；今天换成了东信和平。结论收盘后重出。"],
  ]);
  assert.equal(got[0].symbol, "a");
  // A 龙 that broke its run; during the session, one that has not sealed yet, or touched the limit-down.
  const broke = { ...b, days: [sealed("2026-12-14", 3), day("2026-12-15", { change: 2 })] };
  assert.deepEqual(conclusionAlertsOf({ answer: CONCLUSION, members: [broke], live: false, fresh: true }).map((x) => x.text),
    ["12-14 的结论里东信和平是补涨龙；今天它断板。结论收盘后重出。"]);
  assert.deepEqual(conclusionAlertsOf({ answer: CONCLUSION, members: [broke], live: true, fresh: true }).map((x) => x.text),
    ["12-14 的结论里东信和平是补涨龙；今天它还没封板。结论收盘后重出。"]);
  const dipped = { ...a, days: [sealed("2026-12-14", 5), day("2026-12-15", { downIntraday: true })] };
  assert.deepEqual(conclusionAlertsOf({ answer: CONCLUSION, members: [dipped], live: true, fresh: true }).map((x) => x.text),
    ["12-14 的结论里电科网安是总龙；今天它盘中跌停过。结论收盘后重出。"]);
  // A conclusion of today already saw today; a member the answer does not name as a 龙 raises nothing.
  assert.deepEqual(conclusionAlertsOf({ answer: { ...CONCLUSION, day: "2026-12-15" }, members: [a, b], live: false, fresh: true }), []);
  assert.deepEqual(conclusionAlertsOf({ answer: null, members: [a, b], live: false, fresh: true }), []);
});

test("no conclusion alert when today's facts are not today's", () => {
  const a = { symbol: "a", name: "电科网安", short: "", days: [sealed("2026-12-14", 5, { gain: 110 }), day("2026-12-15", { down: true, gain: 89 })] };
  const b = { symbol: "b", name: "东信和平", short: "", days: [sealed("2026-12-14", 3, { gain: 60 }), sealed("2026-12-15", 4, { gain: 95 })] };
  assert.deepEqual(conclusionAlertsOf({ answer: CONCLUSION, members: [a, b], live: true, fresh: false }), []);
});

test("alerts: a core is told of at the limit-down whatever the owner calls it; a 中军, the agent's 领涨 and a follower are not", () => {
  const at = (short, over, core = true) => ({ symbol: "a", name: "大业股份", short, core, days: [sealed("d1", 2), day("d2", over)] });
  const textsOf = (member, live = false) => alertsOf({ members: [member], live, fresh: true }).map((x) => x.text);
  assert.deepEqual(textsOf(at("淘汰", { down: true })), ["大业股份（淘汰）今天跌停。"]);
  assert.deepEqual(textsOf(at("用户关注核心", { downIntraday: true }), true), ["大业股份（用户关注核心）今天盘中跌停过。"]);
  // Its broken run is not told: only a 龙's is.
  assert.deepEqual(textsOf(at("淘汰", { change: -3 })), []);
  for (const short of ["中军", "容量参照", "领涨"]) assert.deepEqual(textsOf(at(short, { down: true })), [], short);
  assert.deepEqual(textsOf(at("淘汰", { down: true }, false)), []);
  // A core kept as 同题材观察 has no label: its name alone, no empty brackets.
  assert.deepEqual(textsOf(at("", { down: true })), ["大业股份今天跌停。"]);
});
