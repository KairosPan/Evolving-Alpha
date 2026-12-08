import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPlaybookDefs } from "../playbook-defs.mjs";
import { BOOK_NOTES } from "../playbook-book-notes.mjs";

const file = (content) => {
  const path = join(mkdtempSync(join(tmpdir(), "pb-defs-")), "batch.json");
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
};
const def = (over = {}) => ({ id: "S01-D-core-repair", title: "核心分歧后的日线修复", allowedStates: ["REPAIR", "EXPANSION"],
  when: { cmp: "gte", left: { feature: "pct_change" }, right: { const: 0.02 } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: { base: "SIGNAL_CLOSE", bps: 500 } }, exit: { maxHoldDays: 2, stopLossPct: -0.05, takeProfitPct: null }, ...over });

test("the repo's own playbook definitions: each with its title, the modes it is allowed in, and its rules", () => {
  const { playbooks, problem } = readPlaybookDefs();
  assert.equal(problem, null);
  assert.deepEqual(playbooks.map((p) => [p.id, p.modes.join("/")]), [
    ["S01-D-core-repair", "REPAIR/EXPANSION"], ["R05-D-first-yin", "REPAIR/EXPANSION"],
    ["R05-D-upper-shadow", "IGNITION/REPAIR/EXPANSION"], ["R06-D-old-dragon-platform", "IGNITION/REPAIR/EXPANSION"]]);
  assert.equal(playbooks[0].title, "核心分歧后的日线修复");
  assert.deepEqual(playbooks[0].entry, { mode: "OPEN_MARKETABLE", upperBound: { base: "SIGNAL_CLOSE", bps: 500 } });
  for (const playbook of playbooks) {
    assert.ok(Array.isArray(playbook.when.all), `${playbook.id} carries its conditions`);
    assert.equal(typeof playbook.params, "object");
    assert.ok(playbook.notes.length > 0, `${playbook.id} carries its own note`);
    assert.equal(typeof playbook.book, "string", `${playbook.id} has its note against the book`);
  }
  assert.equal(playbooks[0].params.minCoreBoards, 3);
  assert.equal(playbooks[0].priority.feature, "max_boards_within");
});

test("a definition without its conditions is left out; what it may leave unsaid reads as nothing", () => {
  const { playbooks, problem } = readPlaybookDefs(file({ playbooks: [def(), def({ id: "W", when: undefined }), def({ id: "P", params: 5 })] }));
  assert.deepEqual(playbooks.map((p) => p.id), ["S01-D-core-repair"]);
  assert.equal(problem, "有 2 条打法定义读不出来，下面只列读得出来的。");
  assert.deepEqual([playbooks[0].params, playbooks[0].priority, playbooks[0].notes], [{}, null, ""]);
});

test("a playbook the notes against the book do not cover has none", () => {
  const { playbooks } = readPlaybookDefs(file({ playbooks: [def(), def({ id: "X-NEW" })] }));
  assert.equal(playbooks[0].book, BOOK_NOTES["S01-D-core-repair"]);
  assert.equal(playbooks[1].book, null);
});

test("the notes against the book cover the repo's playbooks, cite the book, and carry no number of the rules", () => {
  assert.deepEqual(Object.keys(BOOK_NOTES), ["S01-D-core-repair", "R05-D-first-yin", "R05-D-upper-shadow", "R06-D-old-dragon-platform"]);
  for (const [id, note] of Object.entries(BOOK_NOTES)) {
    assert.match(note, /P\d{4}/, `${id} cites its passages`);
    assert.doesNotMatch(note, /%/, `${id} carries no percent of the rules`);
  }
  assert.ok(Object.isFrozen(BOOK_NOTES));
  // As the approved design words it, so the line after "对照原书：" has no second colon.
  assert.ok(BOOK_NOTES["S01-D-core-repair"].startsWith("书里这是主升期大分歧时的做法，分歧当天低吸、拿先手博次日修复（P0264、P0273）"));
});

test("a definition that is not one is left out; a file that cannot be read gives none and says why", () => {
  const { playbooks, problem } = readPlaybookDefs(file({ playbooks: [def(), def({ id: 3 }), def({ id: "X", allowedStates: ["SOMEWHERE"] }), def({ id: "Y", exit: null })] }));
  assert.deepEqual(playbooks.map((p) => p.id), ["S01-D-core-repair"]);
  assert.equal(problem, "有 3 条打法定义读不出来，下面只列读得出来的。", "a dropped definition is said, so 'none allowed' is never read as certain");
  for (const bad of [file("{oops"), file({ nothing: true }), join(tmpdir(), "no-such-dir-here", "batch.json")]) {
    const answer = readPlaybookDefs(bad);
    assert.deepEqual(answer.playbooks, []);
    assert.match(answer.problem, /打法定义读不出来/);
  }
});
