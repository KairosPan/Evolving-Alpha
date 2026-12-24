import test from "node:test";
import assert from "node:assert/strict";
import { belongsTo, countsOf, isLive, liveLinesOf, roundStart } from "../line-days.mjs";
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

test("the live lines: their themes, today's limit-ups first, eight at most", () => {
  const line = (id, name, over = {}) => [id, { id, name, mergedInto: null, ...over }];
  const lines = new Map([line("l-a", "量子"), line("l-b", "白酒"), line("l-c", "旧量子", { mergedInto: "l-a" }), line("l-d", "航天")]);
  for (let i = 0; i < 8; i += 1) lines.set(`l-x${i}`, { id: `l-x${i}`, name: `机器人${i}号`, mergedInto: null });
  const state = {
    lines,
    tags: new Map([[tagKey("抗量子密码"), { tag: "抗量子密码", lineId: "l-c" }]]),
    themes: new Map([["quantum", { lineId: "l-a", owner: "owner" }], ["quantum2", { lineId: "l-c", owner: "agent" }], ["space", { lineId: "l-d", owner: "agent" }]]),
  };
  const ups = {};
  for (let i = 0; i < 4; i += 1) ups[`q${i}`] = { ...up("抗量子密码"), n: `量子${i}` };
  for (let i = 0; i < 3; i += 1) ups[`d${i}`] = { ...up("商业航天"), n: `航天${i}` };
  for (let k = 0; k < 8; k += 1) for (let i = 0; i < 3; i += 1) ups[`r${k}${i}`] = { ...up(`机器人${k}号`), n: `机器人${k}${i}` };
  const records = new Map([["2026-12-01", day({ a: up("白酒") })], ["2026-12-02", day(ups)]]);
  const found = liveLinesOf({ state, records, dates: ["2026-12-01", "2026-12-02"] });
  assert.equal(found.length, 8);
  assert.deepEqual(Object.keys(found[0]), ["lineId", "lineName", "themeIds", "lineUp", "words", "stocks", "tagKeys", "tags", "lineWords"]);
  assert.deepEqual([found[0].tagKeys, found[0].tags], [[tagKey("抗量子密码")], ["抗量子密码"]], "the line's bound tags, for lineFactsOf");
  assert.equal(found[0].lineId, "l-a", "the most limit-ups first");
  assert.equal(found[0].lineUp, 4);
  assert.deepEqual(found[0].themeIds, ["quantum", "quantum2"], "a merged line's theme follows the line it went into");
  assert.deepEqual(found[0].words, ["量子", "抗量子密码", "量子0", "量子1", "量子2", "量子3"]);
  assert.equal(found[0].stocks.get("q0"), "量子0");
  assert.ok(!found.some((item) => item.lineId === "l-b" || item.lineId === "l-c"), "not live, or merged");
  const all = liveLinesOf({ state, records, dates: ["2026-12-01", "2026-12-02"], limit: Infinity });
  assert.equal(all.length, 10, "every live line when asked without the cap");
  assert.deepEqual(all.slice(0, 8), found);
  // The theme links can be given in the theme list's order.
  const ordered = liveLinesOf({ state, records, dates: ["2026-12-01", "2026-12-02"], themeLinks: [["quantum2", { lineId: "l-c" }], ["quantum", { lineId: "l-a" }]] });
  assert.deepEqual(ordered[0].themeIds, ["quantum2", "quantum"]);
});

test("a line's words bound by the word match whole words in the whole reason", () => {
  const belongs = belongsTo({ tagKeys: new Set(), words: [], lineWords: ["JEPA"] });
  assert.equal(belongs(up("WA-JEPA+物理AI")), true);
  assert.equal(belongs(up("JEPAX")), false);
  assert.equal(belongs(up("白酒")), false);
});

test("liveLinesOf counts a line's word bound by the word and hands the word on", async () => {
  const { foldLedger, planDecision } = await import("../line-ledger.mjs");
  const m = (n) => ({ id: `r${n}`, at: "2026-12-16T12:00:00.000Z", by: "owner" });
  let recs = [];
  for (const [n, d] of [[1, { kind: "line.create", line: { id: "lj", name: "世界模型" } }], [2, { kind: "tag.bind", tag: "JEPA", lineId: "lj", match: "word" }]]) {
    const p = planDecision(foldLedger(recs), d, m(n));
    recs = [...recs, p.record];
  }
  const state = foldLedger(recs);
  const records = new Map([["2026-12-16", day({ a: up("物理AI；JEPA"), b: up("参股考拉悠然（JEPA概念）"), c: up("JEPA世界模型") })]]);
  const live = liveLinesOf({ state, records, dates: ["2026-12-16"] });
  assert.equal(live.length, 1);
  assert.equal(live[0].lineUp, 3);
  assert.deepEqual(live[0].lineWords, ["JEPA"]);
});
