import test from "node:test";
import assert from "node:assert/strict";
import { NAMING_BAR, groupByLines, meetsNamingBar, lineCounts, familyHead } from "../line-groups.mjs";
import { tagKey, foldLedger, planDecision, planUndo } from "../line-ledger.mjs";

const stock = (symbol, name, streak, firstSealTime = 93000, industry = "IT服务Ⅱ") => ({ symbol, name, streak, firstSealTime, industry, changePercent: 10, brokenCount: 0 });
const POOL = [stock("sh600797", "浙大网新", 3, 92500), stock("sz000409", "云鼎科技", 2, 93000), stock("sh600126", "杭钢股份", 2, 92500, "普钢"), stock("sz000818", "航锦科技", 2, 92500, "化学原料"), stock("sz000721", "西安饮食", 6, 92500, "酒店餐饮")];
const REASONS = new Map([["sh600797", ["DeepSeek概念", "智算云服务", "华为昇腾"]], ["sz000409", ["DeepSeek概念", "华为昇腾", "智能矿山"]], ["sh600126", ["DeepSeek概念", "杭钢云算力", "浙江国资"]], ["sz000818", ["DeepSeek概念", "算力服务", "超擎数智"]]]);
const reasonsOf = (symbol) => REASONS.get(symbol) ?? [];

const meta = (n) => ({ id: `r${n}`, at: `2026-12-14T01:4${n}:00.000Z`, by: "owner", run: null, why: "", evidence: [] });
const apply = (records, decision, m) => { const p = planDecision(foldLedger(records), decision, m); assert.ok(p.record, JSON.stringify(p)); return [...records, p.record]; };
const line = (id, name) => ({ kind: "line.create", line: { id, name, catalyst: "", events: [], links: [], pending: false } });
function ledger() {
  let r = apply([], line("l1", "国产算力"), meta(1));
  r = apply(r, { kind: "tag.bind", tag: "华为昇腾", lineId: "l1" }, meta(2));
  r = apply(r, { kind: "tag.generic", tag: "浙江国资" }, meta(3));
  return r;
}
const state = foldLedger(ledger());

test("the naming bar: the old main-line threshold, renamed (a line's stage is line-stages.mjs's)", () => {
  assert.deepEqual({ ...NAMING_BAR }, { minLimitUps: 5, ladderLimitUps: 3, ladderStreak: 3 });
  assert.ok(Object.isFrozen(NAMING_BAR));
});

test("bound tags gather a line, unbound ones a candidate, generic ones nothing", () => {
  const { basis, groups, unlabelled } = groupByLines(POOL, reasonsOf, state);
  assert.equal(basis, "reason");
  assert.equal(unlabelled, 1);
  const lineGroup = groups.find((g) => g.key === "line:l1");
  assert.deepEqual(lineGroup.members.map((m) => m.name), ["浙大网新", "云鼎科技"]);
  assert.equal(lineGroup.name, "国产算力");
  assert.equal(lineGroup.lineId, "l1");
  assert.equal(lineGroup.candidate, false);
  assert.equal(lineGroup.limitUpCount, 2);
  const candidate = groups.find((g) => g.key === `tag:${tagKey("DeepSeek概念")}`);
  assert.equal(candidate.name, "DeepSeek概念");
  assert.equal(candidate.tag, "DeepSeek概念");
  assert.equal(candidate.lineId, null);
  assert.equal(candidate.candidate, true);
  assert.equal(candidate.limitUpCount, 4);
  assert.equal(candidate.leader.name, "浙大网新");
  assert.equal(groups.some((g) => g.name === "浙江国资"), false);
  // biggest group first
  assert.equal(groups[0].key, `tag:${tagKey("DeepSeek概念")}`);
});

test("a stock counts once per group even with two tags into the same group", () => {
  const twice = (symbol) => (symbol === "sh600797" ? ["华为昇腾", "华为 昇腾"] : []);
  const { groups } = groupByLines([POOL[0]], twice, state);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].limitUpCount, 1);
});

test("three limit-ups led by a three-board stock are over the naming bar; four first boards are not", () => {
  assert.equal(meetsNamingBar({ limitUpCount: 3, leader: { streak: 3 } }), true);
  assert.equal(meetsNamingBar({ limitUpCount: 4, leader: { streak: 1 } }), false);
  assert.equal(meetsNamingBar({ limitUpCount: 5, leader: { streak: 1 } }), true);
  assert.equal(meetsNamingBar({ limitUpCount: 2, leader: { streak: 9 } }), false);
});

test("a pool with no reasons at all is grouped by industry, for show only", () => {
  const { basis, groups, unlabelled } = groupByLines(POOL, () => [], state);
  assert.equal(basis, "industry");
  assert.equal(unlabelled, 5);
  assert.ok(groups.length > 0);
  assert.ok(groups.every((g) => g.lineId === null && g.tag === null && g.candidate === false && g.key.startsWith("industry:")));
  assert.equal(groups[0].key, "industry:IT服务Ⅱ");
  assert.equal(groups[0].name, "IT服务Ⅱ");
});

test("the industry named 其他 is left out of the industry basis", () => {
  const { groups } = groupByLines([stock("sh600001", "甲", 1, 93000, "其他"), stock("sh600002", "乙", 1)], () => [], state);
  assert.deepEqual(groups.map((g) => g.name), ["IT服务Ⅱ"]);
});

test("a tag bound to a merged line counts for the line it went into", () => {
  let r = ledger();
  r = apply(r, line("l2", "算力租赁"), meta(4));
  r = apply(r, { kind: "tag.bind", tag: "算力服务", lineId: "l2" }, meta(5));
  r = apply(r, { kind: "line.merge", from: "l2", into: "l1" }, meta(6));
  const { groups } = groupByLines(POOL, reasonsOf, foldLedger(r));
  const merged = groups.find((g) => g.key === "line:l1");
  assert.equal(merged.name, "国产算力");
  assert.deepEqual(merged.members.map((m) => m.name), ["浙大网新", "航锦科技", "云鼎科技"]);
  assert.equal(groups.some((g) => g.key === "line:l2"), false);
});

test("a tag whose line was undone is a candidate again, not a crash", () => {
  let r = ledger();
  r = apply(r, line("l2", "算力租赁"), meta(4));
  r = apply(r, { kind: "tag.bind", tag: "算力服务", lineId: "l2" }, meta(5));
  const s = foldLedger(r);
  // a state where the line is gone but the tag still points at it
  s.lines.delete("l2");
  const { groups } = groupByLines(POOL, reasonsOf, s);
  const g = groups.find((x) => x.key === `tag:${tagKey("算力服务")}`);
  assert.equal(g.candidate, true);
  assert.equal(g.name, "算力服务");
});

test("lineCounts counts a closed day's limit-ups per line", () => {
  const counts = lineCounts({ sh600797: { r: ["华为昇腾", "华为 昇腾"] }, sz000721: {}, sz000409: { r: ["浙江国资"] } }, state);
  assert.deepEqual([...counts], [["l1", 1]]);
});

// The day book keeps Tonghuashun's whole reason ("a+b+c"), not a list: read
// a letter at a time, no tag was ever found, every tagged line looked quiet.
test("lineCounts reads the whole reason the day book keeps, tag by tag", () => {
  const counts = lineCounts({
    sh600797: { r: "DeepSeek概念+华为昇腾+智算云服务" },
    sz000409: { r: "华为 昇腾＋智能矿山" },
    sh600126: { r: "浙江国资+杭钢云算力" },
    sz000721: { r: null },
  }, state);
  assert.deepEqual([...counts], [["l1", 2]]);
});

test("a word bound by the word gathers every limit-up whose whole reason holds it, once a line", () => {
  let r = apply([], line("lj", "JEPA·世界模型"), meta(1));
  r = apply(r, { kind: "tag.bind", tag: "JEPA", lineId: "lj", match: "word" }, meta(2));
  r = apply(r, { kind: "tag.bind", tag: "算力调度", lineId: "lj" }, meta(3));
  const s = foldLedger(r);
  const pool = [stock("sz600410", "思特奇", 2), stock("sh601777", "千里科技", 1), stock("sz000001", "某某", 1), stock("sz000002", "另一只", 1)];
  const tags = new Map([["sz600410", ["参股考拉悠然（JEPA概念）", "算力调度"]], ["sh601777", ["JEPA世界模型", "智能驾驶"]], ["sz000001", ["MATCHING"]], ["sz000002", ["WA-JEPA"]]]);
  const { groups } = groupByLines(pool, (symbol) => tags.get(symbol) ?? [], s);
  const jepa = groups.find((g) => g.lineId === "lj");
  assert.deepEqual(jepa.members.map((m) => m.name).sort(), ["千里科技", "另一只", "思特奇"].sort());
  assert.equal(jepa.limitUpCount, 3);
  // A plain bind (no match) takes the tag as it is written only.
  const plain = foldLedger(apply(apply([], line("lj", "JEPA"), meta(1)), { kind: "tag.bind", tag: "JEPA", lineId: "lj" }, meta(2)));
  assert.equal(groupByLines(pool, (symbol) => tags.get(symbol) ?? [], plain).groups.find((g) => g.lineId === "lj"), undefined);
  // Counted the same on a closed day.
  const counts = lineCounts({ a: { r: "参股考拉悠然（JEPA概念）+算力调度" }, b: { r: "MATCHING" }, c: { r: "JEPA" } }, s);
  assert.equal(counts.get("lj"), 2);
});

// 2026-12-18: one direction written three ways by Tonghuashun.
const HAINAN = [
  ["sz000955", "欣龙控股", "海南自贸港+非织造材料"], ["sz002693", "双成药业", "海南自贸区+药品出海+辅助生殖"],
  ["sz300086", "康芝药业", "儿童药+海南自贸港"], ["sz000572", "海马汽车", "海南自贸港+氢能汽车"],
  ["sz002320", "海峡股份", "海南自贸区+客滚运输+封关红利"], ["sz000796", "凯撒旅业", "海南自贸港+海洋文旅"],
  ["sz002163", "海南发展", "海南自贸港+国企改革"], ["sh603069", "海汽集团", "海南国资+免税重组+道路客运"],
];
const hainanPool = HAINAN.map(([symbol, name], i) => stock(symbol, name, 1, 93000 + i));
const hainanTags = new Map(HAINAN.map(([symbol, , r]) => [symbol, r.split("+")]));
const hainanOf = (symbol) => hainanTags.get(symbol) ?? [];
const EMPTY = foldLedger([]);

test("the head of a tag: its first four characters when all four are Han", () => {
  assert.equal(familyHead("海南自贸港"), "海南自贸");
  assert.equal(familyHead(" 海南 自贸区"), "海南自贸");
  assert.equal(familyHead("海南国资"), "海南国资");
  assert.equal(familyHead("端侧AI"), null);
  assert.equal(familyHead("AI眼镜"), null);
  assert.equal(familyHead("5G应用"), null);
  assert.equal(familyHead("储能"), null);
  assert.equal(familyHead(null), null);
});

test("unbound tags whose first four Han characters agree go as one candidate, not chained, written nowhere", () => {
  const { groups } = groupByLines(hainanPool, hainanOf, EMPTY);
  const family = groups.find((g) => g.key === "fam:海南自贸");
  assert.equal(family.name, "海南自贸港");
  assert.equal(family.tag, "海南自贸港");
  assert.deepEqual(family.tags, ["海南自贸港", "海南自贸区"]);
  assert.equal(family.candidate, true);
  assert.equal(family.lineId, null);
  assert.equal(family.limitUpCount, 7);
  assert.equal(groups.some((g) => g.key === `tag:${tagKey("海南自贸港")}` || g.key === `tag:${tagKey("海南自贸区")}`), false);
  // 海南国资 shares only two characters: its own candidate.
  const guozi = groups.find((g) => g.key === `tag:${tagKey("海南国资")}`);
  assert.equal(guozi.limitUpCount, 1);
  assert.equal(guozi.tags, undefined);
  assert.equal(groups[0].key, "fam:海南自贸", "the biggest group first");
  // Off: as before.
  const off = groupByLines(hainanPool, hainanOf, EMPTY, { families: false }).groups;
  assert.equal(off.find((g) => g.key === `tag:${tagKey("海南自贸港")}`).limitUpCount, 5);
  assert.equal(off.some((g) => g.key.startsWith("fam:")), false);
});

test("a stock carrying two tags of a family counts once; the name goes to the tag with more stocks, then by its text", () => {
  const pool = [stock("a1", "甲", 1), stock("a2", "乙", 1)];
  const tags = new Map([["a1", ["海南自贸区", "海南自贸港"]], ["a2", ["海南自贸区"]]]);
  const family = groupByLines(pool, (s) => tags.get(s) ?? [], EMPTY).groups.find((g) => g.key === "fam:海南自贸");
  assert.equal(family.limitUpCount, 2);
  assert.deepEqual(family.tags, ["海南自贸区", "海南自贸港"]);
  const even = new Map([["a1", ["海南自贸区"]], ["a2", ["海南自贸港"]]]);
  assert.deepEqual(groupByLines(pool, (s) => even.get(s) ?? [], EMPTY).groups.find((g) => g.key === "fam:海南自贸").tags, ["海南自贸区", "海南自贸港"].sort());
});

test("a tag the owner undid, a generic tag and a bound tag stay out of a family", () => {
  let r = apply([], line("l9", "海南"), meta(1));
  r = apply(r, { kind: "tag.bind", tag: "海南自贸区", lineId: "l9" }, meta(2));
  const undo = planUndo(foldLedger(r), r, r.at(-1).id, { ...meta(3), id: "u3" });
  r = [...r, undo.record];
  const s = foldLedger(r);
  assert.ok(s.fixed.has(tagKey("海南自贸区")));
  const { groups } = groupByLines(hainanPool, hainanOf, s);
  assert.equal(groups.find((g) => g.key === `tag:${tagKey("海南自贸港")}`).limitUpCount, 5);
  assert.equal(groups.find((g) => g.key === `tag:${tagKey("海南自贸区")}`).limitUpCount, 2);
  assert.equal(groups.some((g) => g.key.startsWith("fam:")), false);
});

test("an unbound tag whose head is a line's tag's is a candidate near that line; the line counts as before", () => {
  let r = apply([], line("l9", "海南自贸"), meta(1));
  r = apply(r, { kind: "tag.bind", tag: "海南自贸港", lineId: "l9" }, meta(2));
  const s = foldLedger(r);
  const { groups } = groupByLines(hainanPool, hainanOf, s);
  assert.equal(groups.find((g) => g.key === "line:l9").limitUpCount, 5);
  const near = groups.find((g) => g.key === `tag:${tagKey("海南自贸区")}`);
  assert.equal(near.candidate, true);
  assert.equal(near.limitUpCount, 2);
  assert.deepEqual(near.nearLine, [{ lineId: "l9", name: "海南自贸" }]);
  assert.equal(groups.find((g) => g.key === `tag:${tagKey("海南国资")}`).nearLine, undefined);
  // The owner undid it: no nearness.
  const undo = planUndo(s, r, r.at(-1).id, { ...meta(3), id: "u3" });
  const fixedState = foldLedger([...r, undo.record]);
  const again = groupByLines(hainanPool, hainanOf, fixedState).groups;
  assert.equal(again.find((g) => g.key === "fam:海南自贸")?.nearLine, undefined);
});

test("lineCounts and the lines' groups are the same with families on and off", () => {
  let r = apply([], line("l9", "海南自贸"), meta(1));
  r = apply(r, { kind: "tag.bind", tag: "海南自贸港", lineId: "l9" }, meta(2));
  const s = foldLedger(r);
  const on = groupByLines(hainanPool, hainanOf, s).groups.filter((g) => !g.candidate);
  const off = groupByLines(hainanPool, hainanOf, s, { families: false }).groups.filter((g) => !g.candidate);
  assert.deepEqual(on, off);
  const day = Object.fromEntries(HAINAN.map(([symbol, name, r2]) => [symbol, { n: name, r: r2 }]));
  assert.deepEqual([...lineCounts(day, s)], [["l9", 5]]);
});
