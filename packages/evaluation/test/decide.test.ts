import test from "node:test";
import assert from "node:assert/strict";
import {
  G1_INITIAL, G2_NO_REPLAY_INITIAL, G2_WITH_REPLAY_INITIAL, NON_INFERIORITY_INITIAL, OBSERVATION_INITIAL,
  g1Decide, g2Decide, nonInferiority, observationDecide,
} from "#evaluation/decide.ts";
import type { G1Input, Pair, Prediction } from "#evaluation/decide.ts";
import type { DailyScore } from "#evaluation/paired.ts";

function weekdays(start: string, n: number): string[] {
  const out: string[] = [];
  const d = new Date(`${start}T00:00:00Z`);
  while (out.length < n) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}
const ds = (xs: number[], start = "2026-01-05"): DailyScore[] => weekdays(start, xs.length).map((date, i) => ({ date, score: xs[i]!, complete: true }));
const rep = (v: number, n: number) => Array.from({ length: n }, () => v);
const PASS = { pass: true } as const;
const X = [0.01, -0.02, 0.03, 0, 0.02, -0.01, 0.015, 0.005, -0.005, 0.01];

test("NO_REPLAY: constant improvement promotes at the first look after the minimum", () => {
  const g = (n: number) => g2Decide({ challenger: ds(rep(0.01, n)), incumbent: ds(rep(0, n)), diffSignals: 99, screens: PASS }, G2_NO_REPLAY_INITIAL);
  assert.equal(g(17).verdict, "CONTINUE");
  assert.equal(g(15).reason, "MIN_DURATION");
  assert.deepEqual([g(20).verdict, g(20).look], ["PROMOTE", 4]);
});
test("NO_REPLAY: the boundary depends on the horizon", () => {
  const input = { challenger: ds([...X, ...X]), incumbent: ds(rep(0, 20)), diffSignals: 99, screens: PASS };
  assert.equal(g2Decide(input, { ...G2_NO_REPLAY_INITIAL, maxDays: 60 }).verdict, "PROMOTE");   // z 4.05 ≥ 3.2397
  assert.equal(g2Decide(input, G2_NO_REPLAY_INITIAL).verdict, "CONTINUE");                       // z 4.05 < 4.6641
});
test("harm rejects; zero differences run out as insufficient; failed screens never promote", () => {
  assert.equal(g2Decide({ challenger: ds(rep(-0.01, 20)), incumbent: ds(rep(0, 20)), diffSignals: 99, screens: PASS }, G2_NO_REPLAY_INITIAL).verdict, "REJECT");
  assert.equal(g2Decide({ challenger: ds(rep(0, 120)), incumbent: ds(rep(0, 120)), diffSignals: 0, screens: PASS }, G2_NO_REPLAY_INITIAL).verdict, "INSUFFICIENT");
  assert.equal(g2Decide({ challenger: ds(rep(0.01, 120)), incumbent: ds(rep(0, 120)), diffSignals: 99,
    screens: { pass: false, failed: "TAIL", detail: "" } }, G2_NO_REPLAY_INITIAL).verdict, "INSUFFICIENT");
});
test("Review Focus 3: too many excluded days pause the gate", () => {
  const a = ds(rep(0.01, 20)).map((d, i) => (i < 3 ? { ...d, complete: false } : d));
  assert.equal(g2Decide({ challenger: a, incumbent: ds(rep(0, 20)), diffSignals: 99, screens: PASS }, G2_NO_REPLAY_INITIAL).verdict, "PAUSED");
});
test("WITH_REPLAY: promotes on a non-negative estimate inside the prediction, rejects on behaviour mismatch", () => {
  const P: Prediction = { mean: [-0.001, 0.004], signalsPerDay: [1, 3], fillRate: [0.6, 0.9] };
  const base = { challenger: ds(rep(0.002, 10)), incumbent: ds(rep(0, 10)), screens: PASS, prediction: P };
  assert.equal(g2Decide({ ...base, diffSignals: 14, observed: { signalsPerDay: 2, fillRate: 0.8 } }, G2_WITH_REPLAY_INITIAL).reason, "MIN_DURATION");
  assert.equal(g2Decide({ ...base, diffSignals: 15, observed: { signalsPerDay: 2, fillRate: 0.8 } }, G2_WITH_REPLAY_INITIAL).verdict, "PROMOTE");
  assert.equal(g2Decide({ ...base, diffSignals: 15, observed: { signalsPerDay: 2, fillRate: 0.5 } }, G2_WITH_REPLAY_INITIAL).reason, "BEHAVIOR_MISMATCH");
  assert.equal(g2Decide({ ...base, challenger: ds(rep(0.005, 10)), diffSignals: 15, observed: { signalsPerDay: 2, fillRate: 0.8 } }, G2_WITH_REPLAY_INITIAL).verdict, "CONTINUE");
});
test("WITH_REPLAY without a prediction throws", () => {
  assert.throws(() => g2Decide({ challenger: ds(rep(0, 10)), incumbent: ds(rep(0, 10)), diffSignals: 99, screens: PASS }, G2_WITH_REPLAY_INITIAL));
});
test("G1 lists every failed check and tightens with the trial index", () => {
  const good: Pair = { challenger: ds([...X, ...X].map((x) => x + 0.005)), incumbent: ds(rep(0, 20)) };
  const input: G1Input = { val: good, valConservative: good, sealed: [good], trialIndex: 1, neighborMeans: [0.001],
    byState: [], screens: PASS, valCounts: { days: 20, signals: 40, filled: 30, unfillable: 10 } };
  const r = g1Decide(input, G1_INITIAL);
  assert.deepEqual([r.verdict, r.reasons, r.alphaUsed], ["PASS", [], 0.05]);
  assert.ok(r.prediction!.fillRate[0] < 0.75 && 0.75 < r.prediction!.fillRate[1]);
  const bad = g1Decide({ ...input, val: { challenger: ds([...X, ...X]), incumbent: ds(rep(0, 20)) }, trialIndex: 1e6,
    sealed: [{ challenger: ds(rep(-0.001, 20)), incumbent: ds(rep(0, 20)) }], neighborMeans: [-0.001] }, G1_INITIAL);
  assert.deepEqual(bad.reasons, ["VAL_NOT_SIGNIFICANT", "SEALED_DIRECTION", "NEIGHBOR_SIGN"]);   // z 4.05 < 5.33 = −normInv(5e-8)
});
test("G1 vetoes on state harm, failed screens, conservative-negative and a paused validation segment", () => {
  const good: Pair = { challenger: ds([...X, ...X].map((x) => x + 0.005)), incumbent: ds(rep(0, 20)) };
  const input: G1Input = { val: good, valConservative: good, sealed: [good], trialIndex: 1, neighborMeans: [],
    byState: [{ state: "CLIMAX", challenger: ds(rep(-0.01, 10)), incumbent: ds(rep(0, 10)) }],
    screens: { pass: false, failed: "TAIL", detail: "x" }, valCounts: { days: 20, signals: 40, filled: 30, unfillable: 10 } };
  const r = g1Decide({ ...input, valConservative: { challenger: ds(rep(-0.01, 20)), incumbent: ds(rep(0, 20)) } }, G1_INITIAL);
  assert.deepEqual([r.verdict, r.reasons, r.prediction], ["VETO", ["CONSERVATIVE_NEGATIVE", "STATE_HARM:CLIMAX", "SCREEN:TAIL"], null]);
  const paused = g1Decide({ ...input, val: { challenger: ds(rep(0.01, 20)).map((d, i) => (i < 5 ? { ...d, complete: false } : d)), incumbent: ds(rep(0, 20)) } }, G1_INITIAL);
  assert.ok(paused.reasons.includes("VAL_PAUSED") && !paused.reasons.includes("VAL_NOT_SIGNIFICANT"));
});
test("non-inferiority and observation", () => {
  assert.equal(nonInferiority(ds(rep(0, 30)), ds(rep(0, 30)), NON_INFERIORITY_INITIAL).verdict, "NONINFERIOR");   // upper 0 < 0.0005
  assert.equal(nonInferiority(ds(rep(0.001, 30)), ds(rep(0, 30)), NON_INFERIORITY_INITIAL).verdict, "NOT_SHOWN");
  assert.equal(nonInferiority(ds(rep(0, 10)), ds(rep(0, 10)), NON_INFERIORITY_INITIAL).verdict, "INSUFFICIENT");
  // minLookDays 10: a clear worsening is not rolled back at the day-5 look, only from the day-10 look (look 2) on.
  assert.equal(OBSERVATION_INITIAL.minLookDays, 10);
  assert.deepEqual([observationDecide(ds(rep(-0.01, 5)), ds(rep(0, 5)), OBSERVATION_INITIAL).verdict,
    observationDecide(ds(rep(-0.01, 5)), ds(rep(0, 5)), OBSERVATION_INITIAL).look], ["CONTINUE", 1]);
  assert.deepEqual([observationDecide(ds(rep(-0.01, 10)), ds(rep(0, 10)), OBSERVATION_INITIAL).verdict,
    observationDecide(ds(rep(-0.01, 10)), ds(rep(0, 10)), OBSERVATION_INITIAL).look], ["ROLLBACK", 2]);
  // minLookDays 5 restores the day-5 look; out-of-range values throw.
  const early = { ...OBSERVATION_INITIAL, minLookDays: 5 };
  assert.deepEqual([observationDecide(ds(rep(-0.01, 5)), ds(rep(0, 5)), early).verdict,
    observationDecide(ds(rep(-0.01, 5)), ds(rep(0, 5)), early).look], ["ROLLBACK", 1]);
  for (const bad of [0, 21, 7.5]) {
    assert.throws(() => observationDecide(ds(rep(0, 5)), ds(rep(0, 5)), { ...OBSERVATION_INITIAL, minLookDays: bad }), RangeError);
  }
  assert.equal(observationDecide(ds(rep(0, 20)), ds(rep(0, 20)), OBSERVATION_INITIAL).verdict, "PASSED");
  assert.equal(observationDecide(ds(rep(0, 7)), ds(rep(0, 7)), OBSERVATION_INITIAL).verdict, "CONTINUE");
});
test("boundaries are compared with tolerance: a statistic exactly on its boundary does not flip on rounding", () => {
  // non-inferiority: upper == margin exactly (mean 0.0005, se 0 -> upper 0.0005) is NOT_SHOWN, however the mean rounds
  const mk = (m: number) => nonInferiority(ds(rep(m, 30)), ds(rep(0, 30)), NON_INFERIORITY_INITIAL).verdict;
  assert.equal(mk(0.0005), "NOT_SHOWN");
  assert.equal(mk(0.0005 * (1 - 1e-15)), "NOT_SHOWN");
  assert.equal(mk(0.0004), "NONINFERIOR");
  // WITH_REPLAY: estimate on the prediction edge (0.1 + 0.2 style rounding) stays inside
  const P: Prediction = { mean: [0, 0.3], signalsPerDay: [1, 3], fillRate: [0.6, 0.9] };
  const r = g2Decide({ challenger: ds(rep(0.1 + 0.2, 10)), incumbent: ds(rep(0, 10)), diffSignals: 15, screens: PASS, prediction: P,
    observed: { signalsPerDay: 3 + 1e-15, fillRate: 0.9 } }, G2_WITH_REPLAY_INITIAL);
  assert.equal(r.verdict, "PROMOTE");
  // an all-zero difference is never harm nor "mean < 0" by rounding
  const z = g2Decide({ challenger: ds(rep(0.1, 10)), incumbent: ds(rep(0.1, 10)), diffSignals: 15, screens: PASS, prediction: P,
    observed: { signalsPerDay: 2, fillRate: 0.8 } }, G2_WITH_REPLAY_INITIAL);
  assert.equal(z.verdict, "PROMOTE");
});

test("fix round 1: empty sealed, short validation, zero fill denominators, terminal verdicts beyond the horizon", () => {
  const good: Pair = { challenger: ds([...X, ...X].map((x) => x + 0.005)), incumbent: ds(rep(0, 20)) };
  const input: G1Input = { val: good, valConservative: good, sealed: [good], trialIndex: 1, neighborMeans: [],
    byState: [], screens: PASS, valCounts: { days: 20, signals: 40, filled: 30, unfillable: 10 } };
  assert.deepEqual(g1Decide({ ...input, sealed: [] }, G1_INITIAL).reasons, ["SEALED_MISSING"]);
  const short: Pair = { challenger: ds(rep(0.01, 9)), incumbent: ds(rep(0, 9)) };   // se 0 -> z +Infinity must not pass
  const s = g1Decide({ ...input, val: short }, G1_INITIAL);
  assert.deepEqual([s.verdict, s.reasons], ["VETO", ["VAL_TOO_SHORT"]]);
  assert.equal(g1Decide({ ...input, val: { challenger: ds(rep(0.01, 10)), incumbent: ds(rep(0, 10)) } }, G1_INITIAL).verdict, "PASS");
  const none = g1Decide({ ...input, valCounts: { days: 20, signals: 40, filled: 0, unfillable: 0 } }, G1_INITIAL);
  assert.deepEqual(none.prediction!.fillRate, [0, 1]);
  const beyond = g2Decide({ challenger: ds(rep(0.01, 130)), incumbent: ds(rep(0, 130)), diffSignals: 99, screens: PASS }, G2_NO_REPLAY_INITIAL);
  assert.deepEqual([beyond.verdict, beyond.reason], ["INSUFFICIENT", "BEYOND_HORIZON"]);
  assert.equal(g2Decide({ challenger: ds(rep(-0.01, 130)), incumbent: ds(rep(0, 130)), diffSignals: 99, screens: PASS }, G2_NO_REPLAY_INITIAL).verdict, "INSUFFICIENT");
  assert.equal(observationDecide(ds(rep(-0.01, 25)), ds(rep(0, 25)), OBSERVATION_INITIAL).verdict, "PASSED");
});
