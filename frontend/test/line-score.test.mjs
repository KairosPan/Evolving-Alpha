import test from "node:test";
import assert from "node:assert/strict";
import {
  CURRENT_RUBRIC, MAX_MEMBERS, MEMBER_DAYS, MIN_QUOTED_SHARE, RUBRICS,
  belongsOf, dayCloses, dragonFor, hitRate, judge, lineUpOn, membersBefore, ruleDragon, runsOf,
} from "../line-score.mjs";
import { tagKey } from "../line-ledger.mjs";
import { previousTradingDates } from "../market-calendar.mjs";

const up = (r, s = 1, f = 93000, n = null) => ({ s, b: 0, f, l: f, t: "换手板", n, r });
const day = (ups, { broken = [], down = [], reasons = true } = {}) =>
  ({ up: ups, broken, down, totals: { up: 60, broken: 10, down: 5 }, truncated: false, ...(reasons ? { reasons: true } : {}) });
const frozen = { tagKeys: [tagKey("量子科技")], words: ["量子科技", "密码"] };
const T = "2026-12-14"; // T−1 12-11, T−2 12-10, T−3 12-09, T−4 12-08

test("the frozen belongs reads the line's tags and words", () => {
  const belongs = belongsOf(frozen);
  assert.equal(belongs(up("量子 科技+央企")), true, "a tag as the ledger keys it");
  assert.equal(belongs(up("抗量子密码")), true, "a word inside a tag");
  assert.equal(belongs(up("白酒")), false);
  assert.equal(MEMBER_DAYS, 3);
  assert.equal(MIN_QUOTED_SHARE, 0.5);
});

test("members are the line's limit-ups of the three trading days before, thirty at most, highest board first", () => {
  const small = new Map([
    ["2026-12-08", day({ old: up("量子科技", 6) })],
    ["2026-12-09", day({ p: up("抗量子密码", 1, 93000, "早一"), wine: up("白酒") })],
    ["2026-12-10", day({ h: up("量子科技", 4, 100000, "高"), m: up("量子科技", 1, 93100) })],
    ["2026-12-11", day({ late: up("量子科技", 1, 140000, "晚封"), early: up("量子科技", 1, 93500, "早封"), h: up("量子科技", 5, 101000, "高标") })],
    ["2026-12-14", day({ today: up("量子科技", 1) })],
  ]);
  const { members, read, missing } = membersBefore({ day: T, records: small, frozen });
  assert.deepEqual(members.map((m) => m.symbol), ["h", "early", "late", "m", "p"], "board, then the latest limit-up, then its first seal");
  assert.deepEqual(members[0], { symbol: "h", name: "高标", top: 5, lastUp: "2026-12-11", firstSeal: 101000 });
  assert.deepEqual(members.at(-1), { symbol: "p", name: "早一", top: 1, lastUp: "2026-12-09", firstSeal: 93000 });
  assert.equal(members.find((m) => m.symbol === "m").name, null, "no name kept is null");
  assert.deepEqual(read, ["2026-12-09", "2026-12-10", "2026-12-11"]);
  assert.deepEqual(missing, []);

  const many = Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`q${String(i).padStart(2, "0")}`, up("量子科技", 1, 93000 + i)]));
  const big = new Map([["2026-12-09", day({})], ["2026-12-10", day({})], ["2026-12-11", day(many)]]);
  const capped = membersBefore({ day: T, records: big, frozen }).members;
  assert.equal(MAX_MEMBERS, 30);
  assert.equal(capped.length, 30);
  assert.deepEqual(capped.at(-1).symbol, "q29");
});

test("a run is counted over the day book, not only by the pool's own count", () => {
  // Tonghuashun says "7天6板" for a stock that sealed 12-03..12-09 after a break: the pool's count reads 1.
  const records = new Map([
    ["2026-12-03", day({ a: up("量子科技", 1, 143500, "电科网安") })],
    ["2026-12-04", day({ a: up("量子科技", 1) })],
    ["2026-12-07", day({ a: up("量子科技", 1) }, { reasons: false })],
    ["2026-12-08", day({ a: up("量子科技", 1), b: up("量子科技", 4, 93000, "长虹美菱") })],
    ["2026-12-09", day({ a: up("量子科技", 1), b: up("量子科技", 1) })],
    ["2026-12-11", day({ a: up("量子科技", 1), c: up("量子科技", 3) })],
  ]);
  const run = runsOf(records);
  assert.deepEqual(["2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08", "2026-12-09"].map((d) => run(d, "a")), [1, 2, 3, 4, 5], "a day without reasons still carries its seals");
  assert.equal(run("2026-12-09", "b"), 5, "the pool's 4 the day before, chained");
  assert.equal(run("2026-12-11", "a"), 1, "12-10 is not kept: no chaining across it");
  assert.equal(run("2026-12-11", "c"), 3, "the pool's own count when it says more");
  assert.equal(run("2026-12-10", "a"), null);
  assert.equal(run("2026-12-11", "b"), null);
  const { members } = membersBefore({ day: "2026-12-10", records, frozen });
  assert.deepEqual(members.map((m) => [m.symbol, m.top]), [["a", 5], ["b", 5]]);
  assert.deepEqual(ruleDragon({ day: "2026-12-10", records, frozen }), { symbol: "a", name: "电科网安" }, "same height, same day: the earlier first seal");
});

test("a day not read keeps the members it has and says so", () => {
  const records = new Map([
    ["2026-12-09", day({ a: up("量子科技") })],
    ["2026-12-10", day({ b: up("量子科技") }, { reasons: false })],
    ["2026-12-11", day({ c: up("量子科技") })],
  ]);
  const out = membersBefore({ day: T, records, frozen });
  assert.deepEqual(out.members.map((m) => m.symbol), ["c", "a"]);
  assert.deepEqual(out.read, ["2026-12-09", "2026-12-11"]);
  assert.deepEqual(out.missing, ["2026-12-10"]);
});

test("the line's limit-ups on a day, null when the day was not read", () => {
  const records = new Map([["2026-12-11", day({ a: up("量子科技"), b: up("密码芯片"), c: up("白酒") })], ["2026-12-10", day({ a: up("量子科技") }, { reasons: false })]]);
  assert.equal(lineUpOn({ date: "2026-12-11", records, frozen }), 2);
  assert.equal(lineUpOn({ date: "2026-12-10", records, frozen }), null);
  assert.equal(lineUpOn({ date: "2026-12-09", records, frozen }), null);
});

test("the dragon is the owner's, else the model's, else the round's highest board", () => {
  const owner = { symbol: "sz002268", name: "电科网安" };
  const model = { symbol: "sh603232", name: "格尔软件" };
  const rule = { symbol: "sz002017", name: "东信和平" };
  assert.deepEqual(dragonFor({ owner, model, rule }), { ...owner, by: "owner" });
  assert.deepEqual(dragonFor({ owner: null, model, rule }), { ...model, by: "model" });
  assert.deepEqual(dragonFor({ owner: null, model: null, rule }), { ...rule, by: "rule" });

  // An older round (a 7-board before five quiet days) does not count.
  const records = new Map([
    ["2026-11-27", day({ old: up("量子科技", 7, 93000, "旧龙") })],
    ["2026-11-30", day({})], ["2026-12-01", day({})], ["2026-12-02", day({})], ["2026-12-03", day({})], ["2026-12-04", day({})],
    ["2026-12-07", day({ a: up("量子科技", 1) })],
    ["2026-12-08", day({ a: up("量子科技", 2, 93000, "甲"), b: up("量子科技", 2, 94000, "乙") })],
    ["2026-12-09", day({ c: up("量子科技", 2, 95000, "丙"), d: up("量子科技", 2, 92000, "丁") })],
    ["2026-12-10", day({})],
    ["2026-12-11", day({ e: up("量子科技", 1) })],
    ["2026-12-14", day({ f: up("量子科技", 9, 93000, "当天") })],
  ]);
  // Highest board 2: a, b (12-08) and c, d (12-09); the latest is 12-09; there d sealed first.
  assert.deepEqual(ruleDragon({ day: T, records, frozen }), { symbol: "d", name: "丁" });
});

test("no dragon when nothing is known", () => {
  assert.equal(dragonFor({ owner: null, model: null, rule: null }), null);
  assert.equal(dragonFor({}), null);
  const records = new Map([["2026-12-11", day({ x: up("白酒") })]]);
  assert.equal(ruleDragon({ day: T, records, frozen }), null);
});

const members = (n) => Array.from({ length: n }, (_, i) => ({ symbol: `m${i}`, name: `成员${i}`, top: 1, lastUp: "2026-12-11", firstSeal: 93000 }));
const closesOf = (changes) => new Map(changes.map((change, i) => [`m${i}`, { change }]));

test("the rubric starts at v0", () => {
  assert.equal(RUBRICS.v0.up, 2);
  assert.equal(RUBRICS.v0.down, -2);
  assert.equal(RUBRICS.v0.half, 0.5);
  assert.equal(RUBRICS.v0.thinBelow, null);
  assert.ok(RUBRICS[CURRENT_RUBRIC]);
});

test("v1 is the replayed rubric", () => {
  assert.equal(CURRENT_RUBRIC, "v1");
  const { up, down, half, thinBelow } = RUBRICS.v1;
  assert.deepEqual({ up, down, half, thinBelow }, { up: 2, down: -2, half: 0.5, thinBelow: 2 });
  assert.match(RUBRICS.v1.note, /重放/);
});

test("under v1 fewer limit-ups with the dragon down is not 走弱 when the members rose by the 走强 average", () => {
  // 12-01, 量子科技: members +7.4% on average, limit-ups 4 -> 1, the dragon -1.3%.
  const closes = new Map([...closesOf([7.4, 7.4]), ["d", { change: -1.3 }]]);
  const day = { members: members(2), closes, lineUp: 1, lineUpBefore: 4, dragon: { symbol: "d", name: "总龙", by: "owner" } };
  assert.equal(judge({ ...day, rubric: "v0" }).actual, "走弱");
  assert.equal(judge({ ...day, rubric: "v1" }).actual, "分歧");
  const lower = new Map([...closesOf([1.9, 1.9]), ["d", { change: -1.3 }]]);
  assert.equal(judge({ ...day, closes: lower, rubric: "v1" }).actual, "走弱", "under +2% the thinning still counts");
});

test("走强 needs an average of +2% and no fewer limit-ups than the day before", () => {
  const base = { rubric: "v0", members: members(2), lineUpBefore: 3, dragon: null };
  const strong = judge({ ...base, closes: closesOf([1, 3]), lineUp: 3 });
  assert.equal(strong.actual, "走强");
  assert.deepEqual(strong.figures, { avg: 2, quoted: 2, members: 2, lineUp: 3, lineUpBefore: 3, dragonChange: null });
  assert.equal(judge({ ...base, closes: closesOf([1, 2.98]), lineUp: 3 }).actual, "分歧", "+1.99");
  assert.equal(judge({ ...base, closes: closesOf([3, 3]), lineUp: 2 }).actual, "分歧", "one limit-up fewer");
  assert.equal(judge({ ...base, members: members(1), closes: closesOf([0.7 + 0.6 + 0.7]), lineUp: 3 }).actual, "走强", "float noise at the edge is the edge");
});

test("走弱 is an average of -2% or less", () => {
  const out = judge({ rubric: "v0", members: members(3), closes: closesOf([-1, -2, -3]), lineUp: 9, lineUpBefore: 3, dragon: null });
  assert.equal(out.actual, "走弱");
  assert.equal(out.figures.avg, -2);
});

test("走弱 is also fewer than half the limit-ups with the dragon closing down", () => {
  const closes = new Map([...closesOf([0, 0]), ["d", { change: -0.5 }]]);
  const dragon = { symbol: "d", name: "总龙", by: "owner" };
  const base = { rubric: "v0", members: members(2), lineUp: 2, lineUpBefore: 5 };
  const weak = judge({ ...base, closes, dragon });
  assert.equal(weak.actual, "走弱");
  assert.equal(weak.figures.dragonChange, -0.5);
  assert.equal(judge({ ...base, closes: new Map([...closesOf([0, 0]), ["d", { change: 0.1 }]]), dragon }).actual, "分歧", "the dragon closed up");
  assert.equal(judge({ ...base, closes, dragon: null }).actual, "分歧", "no dragon: the average alone");
  assert.equal(judge({ ...base, closes: closesOf([0, 0]), dragon }).actual, "分歧", "the dragon has no close");
  assert.equal(judge({ ...base, lineUp: 3, closes, dragon }).actual, "分歧", "3 is not fewer than half of 5");
});

test("fewer than half of the members quoted is not scored", () => {
  const out = judge({ rubric: "v0", members: members(10), closes: closesOf([1, 1, 1, 1]), lineUp: 1, lineUpBefore: 1, dragon: null });
  assert.deepEqual(out, { unscored: "成员报到收盘价的不到一半（4/10）" });
  assert.equal(judge({ rubric: "v0", members: members(10), closes: closesOf([1, 1, 1, 1, 1]), lineUp: 1, lineUpBefore: 1, dragon: null }).actual, "分歧", "half is enough");
});

test("a close that is not a number is not a quote", () => {
  const closes = new Map([["m0", { change: 3 }], ["m1", { change: null }], ["m2", { change: Number.NaN }]]);
  assert.deepEqual(judge({ rubric: "v0", members: members(3), closes, lineUp: 1, lineUpBefore: 1, dragon: null }), { unscored: "成员报到收盘价的不到一半（1/3）" });
});

test("no members at all is not scored", () => {
  assert.deepEqual(judge({ rubric: "v0", members: [], closes: new Map(), lineUp: 0, lineUpBefore: 0, dragon: null }), { unscored: "这条线前三个交易日没有涨停的成员" });
});

test("a day without its record is not scored", () => {
  const base = { rubric: "v0", members: members(2), closes: closesOf([5, 5]), dragon: null };
  assert.deepEqual(judge({ ...base, lineUp: null, lineUpBefore: 3 }), { unscored: "这一天还没进逐日记录" });
  assert.deepEqual(judge({ ...base, lineUp: 3, lineUpBefore: null }), { unscored: "前一个交易日没进逐日记录，涨停家数比不了" });
});

test("an unknown rubric is refused", () => {
  assert.throws(() => judge({ rubric: "v9", members: members(1), closes: closesOf([1]), lineUp: 1, lineUpBefore: 1, dragon: null }), RangeError);
});

test("hit rate over the last twenty trading days, by direction, trial under thirty", () => {
  const end = "2026-12-14";
  const window = [end, ...previousTradingDates(end, 19)];
  const outside = previousTradingDates(end, 20).at(-1);
  const scores = [
    { day: end, rubric: CURRENT_RUBRIC, direction: "走弱", hit: true },
    { day: end, rubric: CURRENT_RUBRIC, direction: "走弱", hit: false },
    { day: window.at(-1), rubric: CURRENT_RUBRIC, direction: "走强", hit: true },
    { day: window[3], rubric: CURRENT_RUBRIC, direction: "分歧", hit: false },
    { day: outside, rubric: CURRENT_RUBRIC, direction: "走强", hit: true },
    { day: "2026-12-15", rubric: CURRENT_RUBRIC, direction: "走强", hit: true },
  ];
  const rate = hitRate(scores, { endDay: end });
  assert.equal(rate.from, window.at(-1));
  assert.equal(rate.to, end);
  assert.equal(rate.total, 4);
  assert.equal(rate.hits, 2);
  assert.deepEqual(rate.byDirection, { 走强: { total: 1, hits: 1 }, 分歧: { total: 1, hits: 0 }, 走弱: { total: 2, hits: 1 } });
  assert.equal(rate.trial, true);
  assert.equal(rate.other, 0);
  const thirty = Array.from({ length: 30 }, () => ({ day: end, rubric: CURRENT_RUBRIC, direction: "走强", hit: true }));
  assert.equal(hitRate(thirty, { endDay: end }).trial, false);
});

test("a score under another rubric is counted apart", () => {
  const end = "2026-12-14";
  const scores = [
    { day: end, rubric: "old", direction: "走弱", hit: true },
    { day: end, rubric: "old", direction: "走强", hit: false },
    { day: end, rubric: "new", direction: "走弱", hit: true },
  ];
  const rate = hitRate(scores, { endDay: end, rubric: "new" });
  assert.equal(rate.total, 1);
  assert.equal(rate.hits, 1);
  assert.equal(rate.other, 2);
});

test("a hit rate ending on a day off counts the trading days before it", () => {
  const rate = hitRate([{ day: "2026-12-11", rubric: CURRENT_RUBRIC, direction: "走强", hit: true }], { endDay: "2026-12-13" });
  assert.equal(rate.to, "2026-12-11");
  assert.equal(rate.total, 1);
});

// The day's closes: the list's daily bars first, the quotes kept for the day
// (quote-days.mjs) for a member the bars do not give, else not known.
const bar = (date, close) => ({ date, close });

test("a member without the list's daily bars takes the close kept from the quotes", () => {
  const bars = new Map([["m0", [bar("2026-12-10", 9), bar("2026-12-11", 10), bar("2026-12-14", 11)]]]);
  const quotes = new Map([["m0", { change: -50 }], ["m1", { change: -4 }]]);
  const closes = dayCloses({ date: T, bars, quotes });
  assert.deepEqual([...closes.keys()].sort(), ["m0", "m1"]);
  assert.ok(Math.abs(closes.get("m0").change - 10) < 1e-9, "the list's bar comes first");
  assert.equal(closes.get("m0").from, "bars");
  assert.deepEqual(closes.get("m1"), { change: -4, from: "quotes" });
  const out = judge({ rubric: "v1", members: members(3), closes, lineUp: 1, lineUpBefore: 1, dragon: null });
  assert.equal(out.figures.quoted, 2, "m2 is in neither: not known");
  assert.ok(Math.abs(out.figures.avg - 3) < 1e-9);
});

test("the list's bar is a close only against the trading day before; else the quote", () => {
  const bars = new Map([["m0", [bar("2026-12-10", 9), bar("2026-12-14", 11)]], ["m1", [bar("2026-12-14", 11)]]]);
  const closes = dayCloses({ date: T, bars, quotes: new Map([["m0", { change: 1.5 }]]) });
  assert.deepEqual(closes.get("m0"), { change: 1.5, from: "quotes" }, "no bar of 12-11");
  assert.equal(closes.has("m1"), false);
});

test("a kept change that is not a number is no close", () => {
  const closes = dayCloses({ date: T, quotes: new Map([["m0", { change: null }], ["m1", { change: Number.NaN }], ["m2", { change: 0 }]]) });
  assert.deepEqual([...closes.keys()], ["m2"]);
  assert.equal(dayCloses({ date: T }).size, 0);
});
