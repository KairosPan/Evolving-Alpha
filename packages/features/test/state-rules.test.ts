import { test } from "node:test";
import assert from "node:assert/strict";
import type { MarketDayFeatures } from "#features/market.ts";
import { STATE_RULES_V1, candidateOf, classifySeries, stateRulesVersion, step } from "#features/state-rules.ts";
import type { StateRules } from "#features/state-rules.ts";

const R = STATE_RULES_V1;
const f = (over: Partial<MarketDayFeatures> = {}): MarketDayFeatures => ({ date: "x", universe: 3000, limitUp: 50, limitDown: 5,
  oneWord: 0, broken: 10, brokenRate: 0.3, maxHeight: 4, breadth: 0.5, prevStrongReturn: null, prevStrongCount: 0, ...over });
const pad = (xs: MarketDayFeatures[]) => [...Array.from({ length: 20 }, () => f()), ...xs]; // fill the minimum window first
const tail = (xs: MarketDayFeatures[]) => classifySeries(pad(xs), R).slice(20).map((s) => s.state);
const EXP = f({ prevStrongReturn: 0.02, maxHeight: 5, brokenRate: 0.2, limitUp: 55 });
const RET = f({ prevStrongReturn: -0.12, limitDown: 30 });
const CH = f({ prevStrongReturn: 0, maxHeight: 2, limitUp: 30 });
const REP = f({ prevStrongReturn: 0.02, limitDown: 5 });
const CLX = f({ prevStrongReturn: 0.03, maxHeight: 7, limitUp: 120, brokenRate: 0.2 });

test("neutral days hold the initial UNKNOWN", () => {
  assert.deepEqual(classifySeries(pad([]), R).at(-1), { state: "UNKNOWN", candidate: "HOLD" });
});
test("a new state needs two consecutive days", () => {
  assert.deepEqual(tail([EXP, EXP, EXP]), ["UNKNOWN", "EXPANSION", "EXPANSION"]);
});
test("Review Focus 3: RETREAT takes effect the same day", () => {
  assert.deepEqual(tail([EXP, EXP, RET]), ["UNKNOWN", "EXPANSION", "RETREAT"]);
});
test("Review Focus 3: a one-day blip does not change the confirmed state", () => {
  const BLIP = f({ prevStrongReturn: 0.05, maxHeight: 5, limitUp: 30, brokenRate: 0.2 });
  assert.deepEqual(tail([CH, CH, BLIP, CH, CH]), ["UNKNOWN", "CHAOS", "CHAOS", "CHAOS", "CHAOS"]);
});
test("RETREAT holds through ambiguous days and leaves through two REPAIR days", () => {
  assert.deepEqual(tail([RET, f({ prevStrongReturn: -0.01 }), REP, REP]), ["RETREAT", "RETREAT", "RETREAT", "REPAIR"]);
});
test("Review Focus 3: conflicting indicators give UNKNOWN immediately", () => {
  assert.deepEqual(tail([EXP, EXP, f({ prevStrongReturn: 0.03, limitDown: 25, maxHeight: 5, limitUp: 55 })]),
    ["UNKNOWN", "EXPANSION", "UNKNOWN"]);
});
test("climax and a thin universe", () => {
  assert.deepEqual(tail([EXP, EXP, CLX, CLX]), ["UNKNOWN", "EXPANSION", "EXPANSION", "CLIMAX"]);
  assert.equal(classifySeries(pad([EXP, EXP, f({ universe: 400 })]), R).at(-1)?.state, "UNKNOWN");
  assert.equal(classifySeries([EXP, EXP], R).at(-1)?.state, "UNKNOWN"); // fewer than 20 days
});
test("ignition needs an allowed previous state and null comparisons never hold", () => {
  const IGN = f({ prevStrongReturn: 0.005, limitUp: 70, maxHeight: 3 });
  const w = pad([IGN]);
  assert.equal(candidateOf(w, "CHAOS", R), "IGNITION");
  assert.equal(candidateOf(w, "EXPANSION", R), "HOLD");
  assert.equal(candidateOf(pad([f({ limitUp: 70, prevStrongReturn: null })]), "CHAOS", R), "HOLD");
});
test("step: pending resets on HOLD and on a different candidate", () => {
  const m0 = { state: "UNKNOWN" as const, pending: null, pendingCount: 0 };
  const m1 = step(m0, "EXPANSION", R);
  assert.deepEqual(m1, { state: "UNKNOWN", pending: "EXPANSION", pendingCount: 1 });
  assert.deepEqual(step(m1, "HOLD", R), m0);
  assert.deepEqual(step(m1, "IGNITION", R), { state: "UNKNOWN", pending: "IGNITION", pendingCount: 1 });
});
test("rules are deep-frozen", () => {
  assert.throws(() => { (R.retreat as { limitDownMin: number }).limitDownMin = 1; }, TypeError);
  assert.throws(() => { (R.immediate as string[]).push("CHAOS"); }, TypeError);
});
test("rule version is stable and changes with any threshold", () => {
  assert.match(stateRulesVersion(R), /^state-rules-v1:[0-9a-f]{12}$/);
  const r2 = structuredClone(R) as StateRules; r2.retreat.limitDownMin = 21;
  assert.notEqual(stateRulesVersion(r2), stateRulesVersion(R));
});
