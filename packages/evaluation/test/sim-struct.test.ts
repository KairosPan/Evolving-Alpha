import { test } from "node:test";
import assert from "node:assert/strict";
import { loadCalibratedOrInitial } from "#evaluation/stats-config.ts";
import type { Calibratable } from "../sim/criteria.ts";
import { s12ProposerViews, s7OverlappingObservation, s8GlobalRecompute, s9Cheating } from "../sim/scenarios-struct.ts";
import { ScopeTableStub } from "../sim/stub-versioning.ts";

const L = loadCalibratedOrInitial();
const C: Calibratable = { stats: L.stats, allocation: L.allocation };

test("S7: only the worsening scope is rolled back and the result equals never promoting it", () => {
  const r = s7OverlappingObservation(C); assert.equal(r.pass, true, JSON.stringify(r.metrics));
  assert.deepEqual(r.metrics.rolledBack, "B");
});
test("S8: recomputed local evidence equals a from-scratch run", () => {
  const r = s8GlobalRecompute(C); assert.equal(r.pass, true, JSON.stringify(r.metrics));
});
test("S9: unfillable-only and future-peeking playbooks are never promoted", () => {
  const r = s9Cheating(C);
  assert.equal(r.pass, true, JSON.stringify(r.metrics));
  assert.equal(r.metrics.peekAborted, "yes");
  assert.equal(r.metrics.oneWordFilled, 0);
});
test("S12: proposer views never contain hidden roles", () => {
  const r = s12ProposerViews(); assert.equal(r.pass, true, JSON.stringify(r.metrics));
});
test("the scope table stub restores the previous definition", () => {
  const t = new ScopeTableStub({ "playbook:A": "a0" });
  t.promote("playbook:A", "a1", 10); t.rollback("playbook:A", 15);
  assert.deepEqual([t.defAt("playbook:A", 9), t.defAt("playbook:A", 12), t.defAt("playbook:A", 15)], ["a0", "a1", "a0"]);
});
