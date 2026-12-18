import test from "node:test";
import assert from "node:assert/strict";
import { formatReplay, replayStages, todayOfReasons } from "../scripts/replay-line-stages.mjs";
import { foldLedger, planDecision } from "../line-ledger.mjs";

const up = (r, s = 1, n = null, f = 93000) => ({ s, b: 0, f, l: f, t: "换手板", n, r });
const day = (ups) => ({ up: ups, broken: [], down: [], totals: { up: Object.keys(ups).length, broken: 0, down: 0 }, truncated: false, reasons: true });
let counter = 0;
const ledger = (decisions) => {
  const records = [];
  for (const decision of decisions) {
    counter += 1;
    const planned = planDecision(foldLedger(records), decision, { id: `r${counter}`, at: "2026-12-14T01:00:00.000Z", by: "owner", run: null, why: "x", evidence: [] });
    assert.ok(planned.record, JSON.stringify(planned));
    records.push(planned.record);
  }
  return foldLedger(records);
};
const create = (id, name) => ({ kind: "line.create", line: { id, name, catalyst: "", events: [], links: [], pending: false } });
const STATE = ledger([
  create("q", "量子科技"), { kind: "tag.bind", tag: "量子科技", lineId: "q" },
  create("h", "海南自贸港"), { kind: "tag.bind", tag: "海南自贸港", lineId: "h" },
  create("e", "地产"),
]);
const five = (prefix, reason) => Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`${prefix}${i}`, up(reason, 1, `${prefix}${i}`)]));
const RECORDS = new Map([
  ["2026-12-07", day({ ...five("q", "量子科技+央企"), ...five("x", "DeepSeek概念") })],
  ["2026-12-08", day({ q1: up("量子科技", 2, "q1"), q2: up("量子科技", 2, "q2"), q3: up("量子科技", 2, "q3"), ...five("h", "海南自贸港") })],
  ["2026-12-09", day({ q1: up("量子科技", 3, "q1"), q2: up("量子科技", 3, "q2"), q9: up("量子科技", 1, "q9"), h1: up("海南自贸港", 2, "h1") })],
]);

test("each trading day of the window: the main line with its dragon, branch lines, confirming, launched, and the day after a launch", () => {
  const result = replayStages({ records: RECORDS, state: STATE, themes: [], last: 4 });
  assert.deepEqual(result.rows.map((row) => row.date), ["2026-12-04", "2026-12-07", "2026-12-08", "2026-12-09"]);
  const [none, first, second, third] = result.rows;
  assert.equal(none.read, false);
  assert.deepEqual(first.launched.map((x) => x.name), ["量子科技"]);
  assert.deepEqual(first.nameable.map((x) => [x.tag, x.limitUps]), [["DeepSeek概念", 5], ["央企", 5]], "the tags bound to no line, over the naming bar");
  assert.deepEqual([second.confirming.map((x) => [x.name, x.day, x.promoted]), second.launched.map((x) => x.name)], [[["量子科技", 2, 3]], ["海南自贸港"]]);
  assert.deepEqual([third.main?.name, third.main?.leader, third.main?.boards, third.main?.limitUps], ["量子科技", "q1", 3, 3]);
  assert.deepEqual(third.notes.map((x) => [x.name, x.note, x.promoted]), [["海南自贸港", "只留活口", 1]]);
  assert.deepEqual(result.unstaged, ["地产"], "a line with no tag and no agent theme's words cannot be counted");
});

test("the table says it reads the past by today's ledger, and how a line without tags is treated", () => {
  const text = formatReplay(replayStages({ records: RECORDS, state: STATE, themes: [], last: 4 }), { sources: ["role-days.json", "lines.jsonl", "themes.json"] });
  assert.match(text, /按现在的归法回看/);
  assert.match(text, /没有标签、也不是 agent 管的题材的线算不出档：地产/);
  assert.match(text, /^12-04 周五 没有逐日记录$/m);
  assert.match(text, /^12-09 周三 涨停 4 家$/m);
  assert.match(text, /^ {2}主线：量子科技（龙头 q1 3 板，涨停 3 家）$/m);
  assert.match(text, /^ {2}只留活口或没接上：海南自贸港（启动第 2 天，只留活口，涨停 1 家，晋级 1 只）$/m);
  assert.match(text, /^ {2}在确认：量子科技（启动第 2 天，在确认，涨停 3 家，晋级 3 只，龙头 q1 2 板）$/m);
  assert.match(text, /^ {2}启动：海南自贸港（当天启动，涨停 5 家，龙头 h1 首板）$/m);
  assert.match(text, /^ {2}支线：—$/m);
});

test("today's cell from the reason book: its stocks with their reasons, names from the days kept", () => {
  const today = todayOfReasons({ date: "2026-12-10", askedAt: 1797575772493, reasons: { q1: ["量子科技", "央企"], z9: ["海南自贸港"] } }, RECORDS);
  assert.equal(today.date, "2026-12-10");
  assert.deepEqual(today.record.up, { q1: { s: 1, f: null, n: "q1", r: "量子科技+央企" }, z9: { s: 1, f: null, n: null, r: "海南自贸港" } });
  assert.equal(today.record.reasons, true);
  assert.equal(today.askedAt, "2026-12-18 14:36");
});
