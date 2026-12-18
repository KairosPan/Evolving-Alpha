import test from "node:test";
import assert from "node:assert/strict";
import {
  STAGE_RULES, dayOfPool, lineBelongsOf, lineStages, stageHeadline, stageLabel, stageRuleWords, stageSaid, stageSentence,
} from "../line-stages.mjs";
import { belongsTo } from "../line-days.mjs";
import { foldLedger, planDecision, tagKey } from "../line-ledger.mjs";

// A day record's limit-up entry, as role-days.mjs keeps it.
const up = (r, { s = 1, f = 93000, n = null } = {}) => ({ s, b: 0, f, l: f, t: "换手板", n, r });
const day = (ups, { reasons = true } = {}) =>
  ({ up: ups, broken: [], down: [], totals: { up: Object.keys(ups).length, broken: 0, down: 0 }, truncated: false, ...(reasons ? { reasons: true } : {}) });
// A line counted by its tags alone (as a ledger line with those tags bound).
const lineOfTags = (id, ...tags) => ({ id, name: id, belongs: belongsTo({ tagKeys: new Set(tags.map(tagKey)) }) });
// `n` limit-ups of the reason `r`, symbols `${prefix}1`…; the first ones carry the streaks given.
const ups = (prefix, r, n, streaks = []) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i + 1}`, up(r, { s: streaks[i] ?? 1, f: 93000 + i, n: `${prefix}${i + 1}` })]));
const stagesOn = (records, lines, date) => lineStages({ records: new Map(records), lines }).get(date) ?? new Map();
// Kept days with nothing of the lines tested: the five trading days before a launch must be known.
const quiet = (...dates) => dates.map((date) => [date, day({ [`x${date}`]: up("白酒") })]);
const BEFORE_1201 = ["2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-30"];
const BEFORE_1207 = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"];

test("the numbers the stages are counted by, in one place", () => {
  assert.deepEqual({ ...STAGE_RULES }, {
    launchLimitUps: 5, mainBoards: 3, mainLimitUps: 3, confirmPromoted: 2, risingBoards: 5, risingLadder: 2, ladderBoards: 2, waveGapDays: 5,
  });
  assert.ok(Object.isFrozen(STAGE_RULES));
});

let counter = 0;
const meta = (by = "owner") => ({ id: `r${++counter}`, at: `2026-12-14T01:${String(counter % 60).padStart(2, "0")}:00.000Z`, by, run: null, why: "x", evidence: [] });
const ledger = (decisions) => {
  const records = [];
  for (const [decision, by] of decisions) {
    const planned = planDecision(foldLedger(records), decision, meta(by));
    assert.ok(planned.record, JSON.stringify(planned));
    records.push(planned.record);
  }
  return foldLedger(records);
};
const create = (id, name) => [{ kind: "line.create", line: { id, name, catalyst: "", events: [], links: [], pending: false } }];

test("a line's limit-ups: its tags and words bound by the word, its agent themes' own words, and the stocks listed on any theme linked to it; not an owner's theme's words, not a generic tag", () => {
  const state = ledger([
    create("q", "量子科技"), create("j", "JEPA"), create("old", "抗量子"),
    [{ kind: "tag.bind", tag: "量子科技", lineId: "q" }],
    [{ kind: "tag.bind", tag: "抗量子密码", lineId: "old" }],
    [{ kind: "line.merge", from: "old", into: "q" }],
    [{ kind: "tag.generic", tag: "央企" }],
    [{ kind: "tag.bind", tag: "JEPA", lineId: "j", match: "word" }],
    [{ kind: "theme.link", themeId: "mine", lineId: "q", owner: "owner" }],
    [{ kind: "theme.link", themeId: "agent-j", lineId: "j", owner: "agent" }],
  ]);
  const listed = (...symbols) => symbols.map((symbol) => ({ symbol, name: symbol, role: "领涨" }));
  const themes = [
    { id: "mine", reasonWords: ["密码"], cores: listed("sz000001"), followers: listed("sz000002") },
    { id: "agent-j", reasonWords: ["世界模型"], cores: listed("sz000003"), followers: [] },
    { id: "elsewhere", reasonWords: ["量子"], cores: listed("sz000009"), followers: [] },
  ];
  const lines = lineBelongsOf(state, themes);
  assert.deepEqual(lines.map((line) => [line.id, line.name]), [["q", "量子科技"], ["j", "JEPA"]], "a line merged away is not one");
  const [q, j] = lines;
  assert.equal(q.belongs(up("量子 科技+央企")), true, "a bound tag as the ledger keys it");
  assert.equal(q.belongs(up("抗量子密码+军工")), true, "the tags of a line merged into it");
  assert.equal(q.belongs(up("央企")), false, "a generic tag is nobody's");
  assert.equal(q.belongs(up("商用密码")), false, "an owner's theme's words do not count");
  assert.equal(q.belongs(up("量子通信")), false, "nor a theme not linked to the line");
  assert.deepEqual([...q.listed].sort(), ["sz000001", "sz000002"], "the owner's theme's leaders and followers are the line's when they seal");
  assert.deepEqual([...j.listed], ["sz000003"]);
  assert.equal(j.belongs(up("WA-JEPA+算力")), true, "a word bound by the word");
  assert.equal(j.belongs(up("JEPAX")), false);
  assert.equal(j.belongs(up("世界模型概念")), true, "an agent theme's own word, anywhere in the reason");
  assert.equal(j.belongs(up(null)), false);
});

test("today's cell from the pool: the reasons joined, the streak, the first seal and the name without the padding", () => {
  const pool = [
    { symbol: "sz000001", name: "甲", streak: 3, firstSealTime: 92500 },
    { symbol: "sz000002", name: null, streak: 1, firstSealTime: null },
    { symbol: "sz000003", name: "竞 业 达", streak: 0 },
  ];
  const tags = new Map([["sz000001", ["量子科技", "央企"]], ["sz000003", []]]);
  assert.deepEqual(dayOfPool(pool, (symbol) => tags.get(symbol)), {
    up: {
      sz000001: { s: 3, f: 92500, n: "甲", r: "量子科技+央企" },
      sz000002: { s: 1, f: null, n: null, r: null },
      sz000003: { s: 1, f: null, n: "竞业达", r: null },
    },
    reasons: true,
  });
});

test("the facts: limit-ups, the dragon on its own count of boards, how many went on, and the day the wave launched", () => {
  const q = lineOfTags("q", "量子科技");
  const records = [
    ...quiet(...BEFORE_1201),
    ["2026-12-01", day({ ...ups("a", "量子科技", 5), other: up("白酒") })],
    ["2026-12-02", day({ a1: up("量子科技", { s: 2 }), a2: up("量子科技", { s: 2, f: 92000 }), a9: up("白酒") })],
    // Tonghuashun writes a run that broke once ("7天6板") as 1: the dragon's boards are counted day by day.
    ["2026-12-03", day({ a1: up("量子科技", { s: 1, n: "电科网安" }), a2: up("量子科技", { s: 3, f: 91000 }), b1: up("量子科技") })],
  ];
  const first = stagesOn(records, [q], "2026-12-01").get("q");
  assert.deepEqual([first.tier, first.limitUps, first.launch, first.day, first.promoted], ["启动", 5, "2026-12-01", 1, 0]);
  const third = stagesOn(records, [q], "2026-12-03").get("q");
  assert.equal(third.limitUps, 3);
  assert.deepEqual(third.leader, { symbol: "a2", name: null, boards: 3 }, "a tie on boards goes to the earlier first seal");
  assert.deepEqual(third.members.map((m) => [m.symbol, m.boards]), [["a2", 3], ["a1", 3], ["b1", 1]]);
  assert.equal(third.promoted, 2, "of the day before's two, both sealed again");
  assert.deepEqual([third.launch, third.day], ["2026-12-01", 3]);
  assert.equal(third.ladder, 1, "below the dragon, one more on two boards or more");
});

test("a stock the line had the trading day before counts for it again today, whatever today's reason says; day after day, on several lines; a day not kept breaks it", () => {
  const q = lineOfTags("q", "量子科技");
  const r = lineOfTags("r", "商业航天");
  const records = [
    ["2026-12-01", day({ a1: up("量子科技", { n: "甲" }), b1: up("白酒") })],
    ["2026-12-02", day({ a1: up(null, { s: 2 }), b1: up("白酒", { s: 2 }) })],
    ["2026-12-03", day({ a1: up("商业航天+央企", { s: 3 }) })],
    // 12-04 is not kept: 12-07 cannot be chained to 12-03.
    ["2026-12-07", day({ a1: up("白酒") })],
  ];
  const on = (date) => lineStages({ records: new Map(records), lines: [q, r] }).get(date);
  assert.deepEqual(on("2026-12-02").get("q").members.map((m) => [m.symbol, m.boards]), [["a1", 2]], "no reason today: carried over");
  assert.deepEqual(on("2026-12-03").get("q").members.map((m) => [m.symbol, m.boards]), [["a1", 3]], "another reason today: carried over again");
  assert.deepEqual(on("2026-12-03").get("r").members.map((m) => m.symbol), ["a1"], "and it is also the line its reason names");
  assert.equal(on("2026-12-03").get("q").promoted, 1);
  assert.equal(on("2026-12-07").has("q"), false, "the trading day before was not kept");
});

test("a stock listed on a theme of the line counts for it the day it seals, whatever its reason; then it is carried over", () => {
  const q = { ...lineOfTags("q", "量子科技"), listed: new Set(["L1"]) };
  const records = [
    ["2026-12-01", day({ L1: up("房地产开发+北京国资"), b1: up("白酒") })],
    ["2026-12-02", day({ L1: up(null, { s: 2 }) })],
  ];
  const on = (date) => lineStages({ records: new Map(records), lines: [q] }).get(date).get("q");
  assert.deepEqual(on("2026-12-01").members.map((m) => m.symbol), ["L1"], "listed, its reason not the line's");
  assert.deepEqual([on("2026-12-02").members.map((m) => m.symbol), on("2026-12-02").promoted], [["L1"], 1]);
  assert.equal(lineStages({ records: new Map(records), lines: [lineOfTags("q", "量子科技")] }).get("2026-12-01").has("q"), false, "not listed: not the line's");
});

test("a wave starts on a day of five when none of the five trading days before had five; those days must be known", () => {
  const q = lineOfTags("q", "量子科技");
  const records = [
    ...quiet(...BEFORE_1201),
    ["2026-12-01", day(ups("a", "量子科技", 6))],
    ["2026-12-02", day(ups("c", "量子科技", 3))],
    ["2026-12-03", day(ups("d", "量子科技", 5, [2]))],
    ...quiet("2026-12-04", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"),
    ["2026-12-11", day(ups("e", "量子科技", 5))],
  ];
  const lineOn = (list, date) => stagesOn(list, [q], date).get("q");
  assert.deepEqual([lineOn(records, "2026-12-01").tier, lineOn(records, "2026-12-01").launch, lineOn(records, "2026-12-01").day], ["启动", "2026-12-01", 1]);
  const second = lineOn(records, "2026-12-02");
  assert.deepEqual([second.tier, second.waveEnd, second.day], [null, "启动没接上", 2], "none of the launch day's went on");
  const third = lineOn(records, "2026-12-03");
  assert.deepEqual([third.tier, third.crowd, third.waveEnd, third.launch], [null, true, null, "2026-12-01"], "five again two days after a launch is no new wave");
  assert.equal(stageLabel(third), "涨停 5 家，最高 2 板，没到主线档");
  assert.deepEqual([lineOn(records, "2026-12-11").tier, lineOn(records, "2026-12-11").launch], ["启动", "2026-12-11"], "five trading days without five: a new wave");
  const gap = records.filter(([date]) => date !== "2026-12-08");
  assert.deepEqual([lineOn(gap, "2026-12-11").tier, lineOn(gap, "2026-12-11").crowd, lineOn(gap, "2026-12-11").launch], [null, true, "2026-12-01"],
    "a day before it not kept: not known to be a new wave");
  assert.equal(lineOn([["2026-12-11", day(ups("e", "量子科技", 5))]], "2026-12-11").tier, null, "no days before kept at all");
});

test("one main line a day: the dragon's boards first, then the limit-ups; the rest on the main tier are branch lines", () => {
  const lines = [lineOfTags("a", "量子科技"), lineOfTags("b", "机器人"), lineOfTags("c", "算力"), lineOfTags("d", "白酒")];
  const records = [
    ["2026-12-08", day({ a1: up("量子科技"), b1: up("机器人"), b2: up("机器人"), c1: up("算力"), c2: up("算力") })],
    ["2026-12-09", day({ a1: up("量子科技", { s: 2 }), b1: up("机器人", { s: 2 }), b2: up("机器人", { s: 2 }), c1: up("算力", { s: 2 }) })],
    ["2026-12-10", day({
      a1: up("量子科技", { s: 3 }), ...ups("ax", "量子科技", 2),
      b1: up("机器人", { s: 3 }), ...ups("bx", "机器人", 5),
      c1: up("算力", { s: 3 }), ...ups("cx", "算力", 1),
      ...ups("dx", "白酒", 2),
    })],
  ];
  const on = stagesOn(records, lines, "2026-12-10");
  assert.deepEqual([...on.values()].map((s) => [s.lineId, s.tier]), [["a", "支线"], ["b", "主线"], ["c", null], ["d", null]],
    "a and b on three boards: b has more limit-ups; c has two, too few for the main tier");
  // A four-board dragon with three limit-ups: d is higher than b, so d is the main line.
  const higher = stagesOn([...records.slice(0, 2), ["2026-12-10", day({ ...records[2][1].up, d9: up("白酒", { s: 4 }) })]], lines, "2026-12-10");
  assert.deepEqual([...higher.values()].map((s) => [s.lineId, s.tier]), [["a", "支线"], ["b", "支线"], ["c", null], ["d", "主线"]]);
  assert.equal(higher.get("d").leader.boards, 4);
});

test("a tie for the main line stays with yesterday's main line; failing that, with the earlier launch", () => {
  const lines = [lineOfTags("a", "量子科技"), lineOfTags("b", "机器人")];
  const both = (s, n = 3) => day({ ...Object.fromEntries([...Array(n).keys()].map((i) => [`a${i}`, up("量子科技", { s: i === 0 ? s : 1 })])),
    ...Object.fromEntries([...Array(n).keys()].map((i) => [`b${i}`, up("机器人", { s: i === 0 ? s : 1 })])) });
  const records = [
    ...quiet(...BEFORE_1207),
    ["2026-12-07", day({ ...ups("x", "机器人", 5), a0: up("量子科技"), b0: up("机器人") })],
    ["2026-12-08", day({ ...ups("y", "量子科技", 5), a0: up("量子科技", { s: 2 }), b0: up("机器人", { s: 2 }) })],
    ["2026-12-09", both(3)],
  ];
  // Same boards, same limit-ups, no main line the day before: the earlier launch (b, 12-07).
  assert.deepEqual([stagesOn(records, lines, "2026-12-08").get("a").launch, stagesOn(records, lines, "2026-12-08").get("b").launch], ["2026-12-08", "2026-12-07"]);
  assert.equal(stagesOn(records, lines, "2026-12-09").get("b").tier, "主线");
  assert.equal(stagesOn(records, lines, "2026-12-09").get("a").tier, "支线");
  // a is yesterday's main line (one more limit-up then): it keeps it on a tie.
  const kept = [...records.slice(0, 7), ["2026-12-09", day({ ...both(3).up, a5: up("量子科技") })], ["2026-12-10", both(4)]];
  assert.equal(stagesOn(kept, lines, "2026-12-09").get("a").tier, "主线");
  assert.equal(stagesOn(kept, lines, "2026-12-10").get("a").tier, "主线");
  assert.equal(stagesOn(kept, lines, "2026-12-10").get("b").tier, "支线");
});

test("主升: the main line's dragon on five boards or more with two more on two boards or more below it", () => {
  const lines = [lineOfTags("a", "量子科技"), lineOfTags("b", "机器人")];
  const records = [
    ["2026-12-14", day({ a1: up("量子科技", { s: 5 }), a2: up("量子科技", { s: 2 }), a3: up("量子科技", { s: 2 }), b1: up("机器人", { s: 5 }), b2: up("机器人", { s: 2 }), b3: up("机器人", { s: 2 }) })],
    ["2026-12-15", day({ a1: up("量子科技", { s: 6 }), a2: up("量子科技", { s: 3 }), a8: up("量子科技"), a9: up("量子科技") })],
  ];
  const first = stagesOn(records, lines, "2026-12-14");
  // A full tie (boards, limit-ups, no main line the day before, neither launched): the line's id decides, so it is the same each time.
  assert.deepEqual([first.get("a").tier, first.get("a").rising], ["主线", true]);
  assert.deepEqual([first.get("b").tier, first.get("b").rising], ["支线", false], "only the main line is marked");
  const next = stagesOn(records, lines, "2026-12-15");
  assert.deepEqual([next.get("a").tier, next.get("a").rising, next.get("a").ladder], ["主线", false, 1], "one below on two boards is not a ladder");
  assert.deepEqual([next.get("b").tier, next.get("b").limitUps, next.get("b").fell?.tier], [null, 0, "支线"], "yesterday's branch line with none today is still said");
});

test("confirmation: from the day after the launch, two going on every day; the day it breaks says 只留活口 or 启动没接上, and no 确认 after", () => {
  const q = lineOfTags("q", "量子科技");
  const launch = [...quiet(...BEFORE_1207), ["2026-12-07", day(ups("a", "量子科技", 6))]];
  const next = (n, others) => ["2026-12-08", day({ ...ups("a", "量子科技", n, Array(n).fill(2)), ...ups("z", "量子科技", others) })];
  const on = (records, date = "2026-12-08") => stagesOn(records, [q], date).get("q");
  assert.deepEqual([on([...launch, next(2, 0)]).tier, on([...launch, next(2, 0)]).day, on([...launch, next(2, 0)]).waveEnd], ["确认", 2, null]);
  assert.deepEqual([on([...launch, next(1, 2)]).tier, on([...launch, next(1, 2)]).waveEnd], [null, "只留活口"]);
  assert.deepEqual([on([...launch, next(0, 3)]).tier, on([...launch, next(0, 3)]).waveEnd], [null, "启动没接上"]);
  const gone = on([...launch, ["2026-12-08", day({ x: up("白酒") })]]);
  assert.deepEqual([gone.limitUps, gone.tier, gone.waveEnd, gone.promoted], [0, null, "启动没接上", 0], "a line with no limit-up the day after its launch is still said");
  const again = on([...launch, next(1, 5)]);
  assert.deepEqual([again.tier, again.waveEnd, again.crowd], [null, "只留活口", true], "six the day after with one going on: no new wave, the wave broken");
  // Day after day: 12-08 and 12-09 two going on, 12-10 one, 12-11 two again.
  const days = [...launch, next(2, 0),
    ["2026-12-09", day({ a1: up("量子科技", { s: 3 }), a2: up("量子科技", { s: 3 }) })],
    ["2026-12-10", day({ a1: up("量子科技", { s: 4 }), z1: up("量子科技") })],
    ["2026-12-11", day({ a1: up("量子科技", { s: 5 }), z1: up("量子科技", { s: 2 }) })]];
  const third = on(days, "2026-12-09");
  assert.deepEqual([third.tier, third.day, third.leader.boards, third.limitUps], ["确认", 3, 3, 2], "three boards with two limit-ups is not the main tier");
  assert.equal(stageLabel(third), "启动第 3 天，在确认 · 涨停 2 家，晋级 2 只");
  assert.deepEqual([on(days, "2026-12-10").tier, on(days, "2026-12-10").waveEnd, on(days, "2026-12-10").day], [null, "只留活口", 4]);
  const after = on(days, "2026-12-11");
  assert.deepEqual([after.tier, after.waveEnd, after.promoted, stageSaid(after)], [null, null, 2, false], "the wave is over: two going on is no 确认 until the next launch");
});

test("a wave breaks on a main-tier day too; the day after, a line that was the main line says so, with yesterday's dragon", () => {
  const q = lineOfTags("q", "量子科技");
  const days = [...quiet(...BEFORE_1207), ["2026-12-07", day(ups("a", "量子科技", 6))],
    ["2026-12-08", day({ a1: up("量子科技", { s: 2, n: "格尔软件" }), a2: up("量子科技", { s: 2 }) })],
    ["2026-12-09", day({ a1: up("量子科技", { s: 3, n: "格尔软件" }), z1: up("量子科技"), z2: up("量子科技") })],
    ["2026-12-10", day({ a1: up("量子科技", { s: 4, n: "格尔软件" }), z1: up("量子科技", { s: 2 }) })],
    ["2026-12-11", day({ y1: up("量子科技") })]];
  const on = (date) => stagesOn(days, [q], date).get("q");
  assert.deepEqual([on("2026-12-09").tier, on("2026-12-09").waveEnd], ["主线", null], "one going on, but the main tier: 主线, the wave over");
  const fell = on("2026-12-10");
  assert.deepEqual([fell.tier, fell.fell, fell.promoted], [null, { tier: "主线", leader: { symbol: "a1", name: "格尔软件", boards: 3 }, today: 4 }, 2],
    "two going on, but the wave broke the day before: no 确认");
  assert.equal(stageLabel(fell), "昨天是主线，今天不够了 · 昨天的龙头 格尔软件 今天涨停，4 板，这条线今天涨停 2 家");
  assert.equal(stageSentence(fell), "昨天是主线，今天不够了：昨天的龙头 格尔软件 今天涨停，4 板，这条线今天涨停 2 家。");
  const next = on("2026-12-11");
  assert.deepEqual([next.tier, next.fell, stageSaid(next)], [null, null, false], "the day after that, nothing to say: 12-10 was no main line");
});

test("the launch day is 启动 even with two going on; a day before a launch, and a day without a record, have no stage", () => {
  const q = lineOfTags("q", "量子科技");
  const records = [
    ...quiet("2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"),
    ["2026-12-07", day(ups("a", "量子科技", 3))],
    ["2026-12-08", day({ ...ups("a", "量子科技", 2, [2, 2]), ...ups("b", "量子科技", 3) })],
    ["2026-12-09", day(ups("a", "量子科技", 2, [3, 3]), { reasons: false })],
  ];
  assert.equal(stagesOn(records, [q], "2026-12-07").get("q").tier, null);
  const launch = stagesOn(records, [q], "2026-12-08").get("q");
  assert.deepEqual([launch.tier, launch.promoted, launch.launch], ["启动", 2, "2026-12-08"]);
  assert.equal(lineStages({ records: new Map(records), lines: [q] }).has("2026-12-09"), false, "a day kept without reasons is not read");
  const lone = stagesOn([["2026-12-10", day(ups("a", "量子科技", 2, [2, 2]))]], [q], "2026-12-10").get("q");
  assert.deepEqual([lone.tier, lone.promoted], [null, null]);
});

test("a line with no limit-up and nothing to say is left out", () => {
  const records = [["2026-12-07", day({ x: up("白酒") })]];
  assert.equal(stagesOn(records, [lineOfTags("q", "量子科技")], "2026-12-07").has("q"), false);
});

// The words of a stage, as the review and the page show them.
const stage = (over) => ({
  lineId: "q", name: "量子科技", tier: "主线", rising: false, waveEnd: null, fell: null, crowd: false, limitUps: 5, promoted: 2, day: 4, launch: "2026-12-03", ladder: 1,
  leader: { symbol: "sz002268", name: "电科网安", boards: 4 }, members: [], ...over,
});

test("the words of each stage", () => {
  assert.equal(stageLabel(stage({})), "主线 · 涨停 5 家");
  assert.equal(stageLabel(stage({ rising: true })), "主线，主升 · 涨停 5 家");
  assert.equal(stageLabel(stage({ tier: "支线" })), "支线 · 涨停 5 家");
  assert.equal(stageLabel(stage({ tier: "确认", day: 2 })), "启动第 2 天，在确认 · 涨停 5 家，晋级 2 只");
  assert.equal(stageLabel(stage({ tier: "确认", day: 5 })), "启动第 5 天，在确认 · 涨停 5 家，晋级 2 只");
  assert.equal(stageLabel(stage({ tier: "启动", day: 1, promoted: 0 })), "启动 · 涨停 5 家");
  const alive = stage({ tier: null, day: 3, promoted: 1, waveEnd: "只留活口", limitUps: 2, leader: { symbol: "x", name: "甲", boards: 2 } });
  assert.equal(stageLabel(alive), "启动第 3 天，只留活口 · 涨停 2 家，最高 2 板，晋级 1 只");
  assert.equal(stageSentence(alive), "启动第 3 天，只留活口：涨停 2 家，最高 2 板，晋级 1 只。");
  const missed = stage({ tier: null, day: 2, promoted: 0, waveEnd: "启动没接上", limitUps: 0, leader: null });
  assert.equal(stageLabel(missed), "启动第 2 天，启动没接上 · 涨停 0 家，晋级 0 只");
  const crowd = stage({ tier: null, crowd: true, limitUps: 11, leader: { symbol: "x", name: "浙江荣泰", boards: 2 } });
  assert.equal(stageLabel(crowd), "涨停 11 家，最高 2 板，没到主线档");
  assert.equal(stageSentence(crowd), "涨停 11 家，最高 2 板，没到主线档。");
  const fell = { tier: "主线", leader: { symbol: "sh603370", name: "华新精科", boards: 4 }, today: null };
  assert.equal(stageSentence(stage({ tier: null, fell, crowd: true, limitUps: 8, leader: { symbol: "x", name: "兆威机电", boards: 3 } })),
    "昨天是主线，今天不够了：昨天的龙头 华新精科 今天没涨停，这条线今天涨停 8 家，最高 3 板，没到主线档。");
  assert.equal(stageLabel(stage({ tier: null, fell: { ...fell, tier: "支线", today: 5 }, waveEnd: "只留活口", day: 4, promoted: 1, limitUps: 2 })),
    "昨天是支线，今天不够了；启动第 4 天，只留活口 · 昨天的龙头 华新精科 今天涨停，5 板，这条线今天涨停 2 家，最高 4 板，晋级 1 只");
  assert.equal(stageSentence(stage({})), "主线。龙头 电科网安 4 板，涨停 5 家。");
  assert.equal(stageSentence(stage({ tier: "确认", day: 2 })), "启动第 2 天，在确认。龙头 电科网安 4 板，涨停 5 家，晋级 2 只。");
  assert.equal(stageSentence(stage({ tier: "启动", day: 1, promoted: 0, leader: { symbol: "x", name: "海马汽车", boards: 1 } })), "启动。龙头 海马汽车 首板，涨停 5 家。");
  assert.equal(stageRuleWords(), "主线：龙头 3 板以上、当天涨停 3 家以上的线里最强的一条，其余够这一档的叫支线；主线龙头 5 板以上、下面还有 2 只以上 2 板的叫主升；" +
    "在确认：启动之后天天晋级 2 只以上；启动：当天涨停满 5 家，之前 5 个交易日没有哪天满 5 家");
  assert.deepEqual([stageSaid(stage({})), stageSaid(crowd), stageSaid(alive), stageSaid(stage({ tier: null }))], [true, true, true, false]);
});

test("the headline's stages: the main line with its dragon, then the branch lines, the ones confirming and the ones launched; nothing else", () => {
  assert.equal(stageHeadline([]), "没有主线");
  assert.equal(stageHeadline([
    stage({ tier: "启动", name: "海南自贸港" }), stage({ tier: "支线", name: "网络安全" }), stage({ rising: true }),
    stage({ tier: "确认", name: "机器人" }), stage({ tier: null, waveEnd: "只留活口", name: "JEPA" }), stage({ tier: "支线", name: "端侧AI" }),
    stage({ tier: null, crowd: true, name: "白酒" }),
  ]), "主线：量子科技（龙头 电科网安 4 板，涨停 5 家，主升）；支线：网络安全、端侧AI；在确认：机器人；启动：海南自贸港");
  assert.equal(stageHeadline([stage({ tier: "启动", name: "海南自贸港" })]), "没有主线；启动：海南自贸港");
});
