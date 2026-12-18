import test from "node:test";
import assert from "node:assert/strict";
import { NAMING_BAR, groupByLines, meetsNamingBar, lineCounts } from "../line-groups.mjs";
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
