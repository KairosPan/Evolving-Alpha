import test from "node:test";
import assert from "node:assert/strict";
import {
  STAGE_RULES, dayOfPool, lineBelongsOf, lineStages, stageHeadline, stageLabel, stageRuleWords, stageSentence,
} from "../line-stages.mjs";
import { belongsTo } from "../line-days.mjs";
import { foldLedger, planDecision, tagKey } from "../line-ledger.mjs";

// A day record's limit-up entry, as role-days.mjs keeps it.
const up = (r, { s = 1, f = 93000, n = null } = {}) => ({ s, b: 0, f, l: f, t: "换手板", n, r });
const day = (ups, { reasons = true } = {}) =>
  ({ up: ups, broken: [], down: [], totals: { up: Object.keys(ups).length, broken: 0, down: 0 }, truncated: false, ...(reasons ? { reasons: true } : {}) });
// A line counted by its tags alone (as a ledger line with those tags bound).
const lineOfTags = (id, ...tags) => ({ id, name: id, belongs: belongsTo({ tagKeys: new Set(tags.map(tagKey)) }) });
// `n` limit-ups of the reason `r`, symbols `${prefix}1`…; the first `boards` of them carry those streaks.
const ups = (prefix, r, n, streaks = []) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i + 1}`, up(r, { s: streaks[i] ?? 1, f: 93000 + i, n: `${prefix}${i + 1}` })]));
const stagesOn = (records, lines, date) => lineStages({ records: new Map(records), lines }).get(date) ?? new Map();

test("the numbers the stages are counted by, in one place", () => {
  assert.deepEqual({ ...STAGE_RULES }, {
    launchLimitUps: 5, mainBoards: 3, mainLimitUps: 3, confirmPromoted: 2, risingBoards: 5, risingLadder: 2, ladderBoards: 2, quietDays: 5,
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

test("a line's limit-ups: its tags and words bound by the word, and its agent themes' own words; not an owner's theme's words, not a generic tag", () => {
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
  const themes = [{ id: "mine", reasonWords: ["密码"] }, { id: "agent-j", reasonWords: ["世界模型"] }, { id: "elsewhere", reasonWords: ["量子"] }];
  const lines = lineBelongsOf(state, themes);
  assert.deepEqual(lines.map((line) => [line.id, line.name]), [["q", "量子科技"], ["j", "JEPA"]], "a line merged away is not one");
  const [q, j] = lines;
  assert.equal(q.belongs(up("量子 科技+央企")), true, "a bound tag as the ledger keys it");
  assert.equal(q.belongs(up("抗量子密码+军工")), true, "the tags of a line merged into it");
  assert.equal(q.belongs(up("央企")), false, "a generic tag is nobody's");
  assert.equal(q.belongs(up("商用密码")), false, "an owner's theme's words do not count");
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

test("the four facts: limit-ups, the dragon on its own count of boards, how many went on, and the day the round launched", () => {
  const q = lineOfTags("q", "量子科技");
  const records = [
    ["2026-12-01", day({ ...ups("a", "量子科技", 5), other: up("白酒") })],
    ["2026-12-02", day({ a1: up("量子科技", { s: 2 }), a2: up("量子科技", { s: 2, f: 92000 }), a9: up("白酒") })],
    // Tonghuashun writes a run that broke once ("7天6板") as 1: the dragon's boards are counted day by day.
    ["2026-12-03", day({ a1: up("量子科技", { s: 1, n: "电科网安" }), a2: up("量子科技", { s: 3, f: 91000 }), b1: up("量子科技") })],
  ];
  const first = stagesOn(records, [q], "2026-12-01").get("q");
  assert.deepEqual([first.limitUps, first.launch, first.day, first.promoted], [5, "2026-12-01", 1, null], "no day before kept: how many went on is not known");
  const third = stagesOn(records, [q], "2026-12-03").get("q");
  assert.equal(third.limitUps, 3);
  assert.deepEqual(third.leader, { symbol: "a2", name: null, boards: 3 }, "a tie on boards goes to the earlier first seal");
  assert.deepEqual(third.members.map((m) => [m.symbol, m.boards]), [["a2", 3], ["a1", 3], ["b1", 1]]);
  assert.equal(third.promoted, 2, "of the day before's two, both sealed again");
  assert.deepEqual([third.launch, third.day], ["2026-12-01", 3]);
  assert.equal(third.ladder, 1, "below the dragon, one more on two boards or more");
});

test("a round ends after five trading days without a limit-up; the launch is the round's first day with five", () => {
  const q = lineOfTags("q", "量子科技");
  const records = [
    ["2026-11-23", day(ups("a", "量子科技", 6))],
    ...["2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-30"].map((d) => [d, day({ x: up("白酒") })]),
    ["2026-12-01", day(ups("b", "量子科技", 2))],
    ["2026-12-02", day(ups("c", "量子科技", 4))],
    ["2026-12-03", day(ups("d", "量子科技", 5))],
    ["2026-12-04", day(ups("e", "量子科技", 1))],
  ];
  const lineOn = (date) => stagesOn(records, [q], date).get("q");
  assert.equal(lineOn("2026-11-23").launch, "2026-11-23");
  assert.equal(lineOn("2026-12-02").launch, null, "a new round that has not had five yet");
  assert.deepEqual([lineOn("2026-12-03").launch, lineOn("2026-12-03").tier], ["2026-12-03", "启动"]);
  assert.deepEqual([lineOn("2026-12-04").launch, lineOn("2026-12-04").day], ["2026-12-03", 2]);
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
    ["2026-12-07", day({ ...ups("x", "机器人", 5), a0: up("量子科技"), b0: up("机器人") })],
    ["2026-12-08", day({ ...ups("y", "量子科技", 5), a0: up("量子科技", { s: 2 }), b0: up("机器人", { s: 2 }) })],
    ["2026-12-09", both(3)],
  ];
  // Same boards, same limit-ups, no main line the day before: the earlier launch (b, 12-07).
  assert.equal(stagesOn(records, lines, "2026-12-09").get("b").tier, "主线");
  assert.equal(stagesOn(records, lines, "2026-12-09").get("a").tier, "支线");
  // a is yesterday's main line (one more limit-up then): it keeps it on a tie.
  const kept = [...records.slice(0, 2), ["2026-12-09", day({ ...both(3).up, a5: up("量子科技") })], ["2026-12-10", both(4)]];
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
  const next = stagesOn(records, lines, "2026-12-15").get("a");
  assert.deepEqual([next.tier, next.rising, next.ladder], ["主线", false, 1], "one below on two boards is not a ladder");
});

test("confirmation: after the launch day, two that go on; the day after the launch, one is 只留活口 and none is 启动没接上", () => {
  const q = lineOfTags("q", "量子科技");
  const launch = ["2026-12-07", day(ups("a", "量子科技", 6))];
  const next = (n, others) => ["2026-12-08", day({ ...ups("a", "量子科技", n, Array(n).fill(2)), ...ups("z", "量子科技", others) })];
  const on = (records) => stagesOn(records, [q], "2026-12-08").get("q");
  assert.deepEqual([on([launch, next(2, 0)]).tier, on([launch, next(2, 0)]).day, on([launch, next(2, 0)]).note], ["确认", 2, null]);
  assert.deepEqual([on([launch, next(1, 2)]).tier, on([launch, next(1, 2)]).note], [null, "只留活口"]);
  assert.deepEqual([on([launch, next(0, 3)]).tier, on([launch, next(0, 3)]).note], [null, "启动没接上"]);
  const gone = stagesOn([launch, ["2026-12-08", day({ x: up("白酒") })]], [q], "2026-12-08").get("q");
  assert.deepEqual([gone.limitUps, gone.tier, gone.note, gone.promoted], [0, null, "启动没接上", 0], "a line with no limit-up the day after its launch is still said");
  // Five again the day after, one going on: 启动 by the count, and 只留活口 all the same.
  const again = on([launch, next(1, 5)]);
  assert.deepEqual([again.tier, again.note], ["启动", "只留活口"]);
  // A later day with two going on, its dragon below three boards: 确认 on day N.
  const later = stagesOn([launch, next(2, 0), ["2026-12-09", day({ a1: up("量子科技", { s: 3 }), a2: up("量子科技", { s: 3 }) })]], [q], "2026-12-09").get("q");
  assert.deepEqual([later.tier, later.day, later.leader.boards, later.limitUps], ["确认", 3, 3, 2], "three boards with two limit-ups is not the main tier");
});

test("the launch day is 启动 even with two going on; a day before a launch, and a day without a record, have no stage", () => {
  const q = lineOfTags("q", "量子科技");
  const records = [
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
  lineId: "q", name: "量子科技", tier: "主线", rising: false, note: null, limitUps: 5, promoted: 2, day: 4, launch: "2026-12-03", roundTop: 4, ladder: 1,
  leader: { symbol: "sz002268", name: "电科网安", boards: 4 }, members: [], ...over,
});

test("the words of each stage", () => {
  assert.equal(stageLabel(stage({})), "主线 · 涨停 5 家");
  assert.equal(stageLabel(stage({ rising: true })), "主线，主升 · 涨停 5 家");
  assert.equal(stageLabel(stage({ tier: "支线" })), "支线 · 涨停 5 家");
  assert.equal(stageLabel(stage({ tier: "确认", day: 2 })), "启动第 2 天，在确认 · 涨停 5 家，晋级 2 只");
  assert.equal(stageLabel(stage({ tier: "确认", day: 5, roundTop: 2 })), "启动第 5 天，还没走出 3 板 · 涨停 5 家，晋级 2 只");
  assert.equal(stageLabel(stage({ tier: "确认", day: 5, roundTop: 4 })), "启动第 5 天，在确认 · 涨停 5 家，晋级 2 只");
  assert.equal(stageLabel(stage({ tier: "启动", day: 1, promoted: null })), "启动 · 涨停 5 家");
  assert.equal(stageLabel(stage({ tier: "启动", day: 6, promoted: 1 })), "启动第 6 天 · 涨停 5 家，晋级 1 只");
  assert.equal(stageLabel(stage({ tier: "启动", day: 2, promoted: 1, note: "只留活口" })), "启动第 2 天，只留活口 · 涨停 5 家，晋级 1 只");
  assert.equal(stageLabel(stage({ tier: null, day: 2, promoted: 0, note: "启动没接上", limitUps: 1 })), "启动第 2 天，启动没接上 · 涨停 1 家，晋级 0 只");
  assert.equal(stageSentence(stage({})), "主线。龙头 电科网安 4 板，涨停 5 家。");
  assert.equal(stageSentence(stage({ tier: "启动", day: 1, promoted: null, leader: { symbol: "x", name: "海马汽车", boards: 1 } })), "启动。龙头 海马汽车 首板，涨停 5 家。");
  assert.equal(stageSentence(stage({ tier: null, day: 2, promoted: 0, note: "启动没接上", limitUps: 0, leader: null })), "启动第 2 天，启动没接上。涨停 0 家，晋级 0 只。");
  assert.equal(stageRuleWords(), "主线：龙头 3 板以上、当天涨停 3 家以上的线里最强的一条，其余够这一档的叫支线；主线龙头 5 板以上、下面还有 2 只以上 2 板的叫主升；在确认：启动之后晋级 2 只以上；启动：当天涨停满 5 家");
});

test("the headline's stages: the main line with its dragon, then the branch lines, the ones confirming and the ones launched", () => {
  assert.equal(stageHeadline([]), "没有主线");
  assert.equal(stageHeadline([
    stage({ tier: "启动", name: "海南自贸港" }), stage({ tier: "支线", name: "网络安全" }), stage({ rising: true }),
    stage({ tier: "确认", name: "机器人" }), stage({ tier: null, note: "只留活口", name: "JEPA" }), stage({ tier: "支线", name: "端侧AI" }),
  ]), "主线：量子科技（龙头 电科网安 4 板，涨停 5 家，主升）；支线：网络安全、端侧AI；在确认：机器人；启动：海南自贸港");
  assert.equal(stageHeadline([stage({ tier: "启动", name: "海南自贸港" })]), "没有主线；启动：海南自贸港");
});
