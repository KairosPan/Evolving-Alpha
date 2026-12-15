import test from "node:test";
import assert from "node:assert/strict";
import { belongsTo, countsOf, isLive, roundStart } from "../line-days.mjs";
import { tagKey } from "../line-ledger.mjs";

const up = (reason, s = 1) => ({ s, b: 0, f: 93000, l: 93000, t: "换手板", n: "x", r: reason });
const day = (ups, totals = { up: 60, broken: 10, down: 5 }, reasons = true) => ({ up: ups, broken: [], down: [], totals, truncated: false, ...(reasons ? { reasons: true } : {}) });

test("a limit-up is the line's by a bound tag or by one of the theme's words", () => {
  const belongs = belongsTo({ tagKeys: new Set([tagKey("华为昇腾")]), words: ["量子"] });
  assert.equal(belongs(up("DeepSeek概念+华为昇腾")), true);
  assert.equal(belongs(up("抗量子密码+央企")), true, "a word inside a tag");
  assert.equal(belongs(up("华为 昇腾")), true, "the tag as the ledger keys it");
  assert.equal(belongs(up("白酒")), false);
  assert.equal(belongs({ ...up("x"), r: null }), false);
  assert.equal(belongsTo({ tagKeys: new Set(), words: [] })(up("华为昇腾")), false);
});

test("the days are counted: the line's limit-ups, its first boards, the market's", () => {
  const records = new Map([
    ["2026-11-27", day({ a: up("量子通信"), b: up("白酒"), c: up("稳市") }, { up: 413, broken: 30, down: 0 })],
    ["2026-11-30", day({ a: up("抗量子密码"), b: up("抗量子密码"), c: up("量子科技", 2), d: up("商业航天") }, { up: 221, broken: 20, down: 0 })],
    ["2026-12-01", day({ a: up("抗量子密码") }, { up: 64, broken: 9, down: 16 }, false)],
  ]);
  const counts = countsOf({ dates: ["2026-11-26", "2026-11-27", "2026-11-30", "2026-12-01"], records, belongs: belongsTo({ tagKeys: new Set(), words: ["量子"] }) });
  assert.deepEqual(counts.map((c) => [c.date, c.read, c.lineUp, c.firstBoards, c.marketUp]), [
    ["2026-11-26", false, null, null, null],
    ["2026-11-27", true, 1, 1, 413],
    ["2026-11-30", true, 3, 2, 221],
    ["2026-12-01", false, null, null, null],
  ]);
  assert.deepEqual(counts[2].symbols, ["a", "b", "c"]);
});

test("a round starts after five quiet trading days", () => {
  const c = (lineUp, i) => ({ date: `d${String(i).padStart(2, "0")}`, read: lineUp !== null, lineUp });
  assert.equal(roundStart([3, 0, 0, 0, 0, 0, 1, 4, 0, 2].map(c)), "d06");
  assert.equal(roundStart([3, 0, 0, null, 0, 0, 0, 2].map(c)), "d07", "an unread day is neither quiet nor a break");
  assert.equal(roundStart([2, 0, 0, 1].map(c)), "d00");
  assert.equal(roundStart([0, 0, 0].map(c)), null);
});

test("a line is live when it was a main line in the last five read days or had three limit-ups on the last", () => {
  const c = (lineUp, i) => ({ date: `d${i}`, read: true, lineUp });
  assert.equal(isLive([5, 0, 0, 0, 0].map(c), { leaderStreakOf: () => 1 }), true);
  assert.equal(isLive([5, 0, 0, 0, 0, 0].map(c), { leaderStreakOf: () => 1 }), false, "six days ago");
  assert.equal(isLive([3, 0, 0].map(c), { leaderStreakOf: (d) => (d === "d0" ? 3 : 0) }), true, "three with a three-board leader");
  assert.equal(isLive([3, 0, 0].map(c), { leaderStreakOf: () => 2 }), false);
  assert.equal(isLive([0, 0, 3].map(c), { leaderStreakOf: () => 1 }), true, "three on the last day");
});
