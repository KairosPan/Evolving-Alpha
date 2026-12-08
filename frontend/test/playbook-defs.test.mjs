import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPlaybookDefs } from "../playbook-defs.mjs";

const file = (content) => {
  const path = join(mkdtempSync(join(tmpdir(), "pb-defs-")), "batch.json");
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
};
const def = (over = {}) => ({ id: "S01-D-core-repair", title: "核心分歧后的日线修复", allowedStates: ["REPAIR", "EXPANSION"],
  entry: { mode: "OPEN_MARKETABLE", upperBound: { base: "SIGNAL_CLOSE", bps: 500 } }, exit: { maxHoldDays: 2, stopLossPct: -0.05, takeProfitPct: null }, ...over });

test("the repo's own playbook definitions: each with its title, the modes it is allowed in, and its rules", () => {
  const { playbooks, problem } = readPlaybookDefs();
  assert.equal(problem, null);
  assert.deepEqual(playbooks.map((p) => [p.id, p.modes.join("/")]), [
    ["S01-D-core-repair", "REPAIR/EXPANSION"], ["R05-D-first-yin", "REPAIR/EXPANSION"],
    ["R05-D-upper-shadow", "IGNITION/REPAIR/EXPANSION"], ["R06-D-old-dragon-platform", "IGNITION/REPAIR/EXPANSION"]]);
  assert.equal(playbooks[0].title, "核心分歧后的日线修复");
  assert.deepEqual(playbooks[0].entry, { mode: "OPEN_MARKETABLE", upperBound: { base: "SIGNAL_CLOSE", bps: 500 } });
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
