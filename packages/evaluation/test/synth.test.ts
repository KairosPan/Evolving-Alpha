import { test } from "node:test";
import assert from "node:assert/strict";
import { dayScores, generateWorld, normalDraw, pairedVariant, poisson, unitT } from "#evaluation/synth.ts";
import type { SynthConfig, SynthWorld } from "#evaluation/synth.ts";
import { mulberry32 } from "#evaluation/prng.ts";

const ONE: SynthConfig = { days: 4000, startDate: "2030-01-01", states: ["EXPANSION"], transition: [[1]], initialState: "EXPANSION",
  playbooks: [{ id: "p", family: "R05", signalsPerDay: 50, cells: { EXPANSION: { mean: 0.01, sd: 0.06 } }, unfillableShare: 0.3,
    missingShare: 0, decayHalfLifeDays: null, reversal: null }], tailDf: 5, sameDayRho: 0.3, k: 2 };

function mean(x: readonly number[]): number { return x.reduce((a, b) => a + b, 0) / x.length; }
function sd(x: readonly number[]): number { const m = mean(x); return Math.sqrt(x.reduce((a, b) => a + (b - m) ** 2, 0) / (x.length - 1)); }
function excessKurtosis(x: readonly number[]): number {
  const m = mean(x), v = x.reduce((a, b) => a + (b - m) ** 2, 0) / x.length;
  return x.reduce((a, b) => a + (b - m) ** 4, 0) / x.length / (v * v) - 3;
}
/** Average product of de-meaned filled returns over same-day pairs, over the variance. */
function sameDayPairCorrelation(w: SynthWorld): number {
  const filled = w.signals.filter((s) => s.status === "FILLED");
  const m = mean(filled.map((s) => s.r!)), v = sd(filled.map((s) => s.r!)) ** 2;
  const byDay = new Map<number, number[]>();
  for (const s of filled) { const l = byDay.get(s.day) ?? []; l.push(s.r! - m); byDay.set(s.day, l); }
  let prod = 0, pairs = 0;
  for (const l of byDay.values()) {
    const sum = l.reduce((a, b) => a + b, 0), sq = l.reduce((a, b) => a + b * b, 0);
    prod += (sum * sum - sq) / 2; pairs += (l.length * (l.length - 1)) / 2;
  }
  return prod / pairs / v;
}

test("primitives: normal, unit t, poisson moments", () => {
  const rng = mulberry32(3);
  const z = Array.from({ length: 50000 }, () => normalDraw(rng));
  assert.ok(Math.abs(mean(z)) < 0.02 && Math.abs(sd(z) - 1) < 0.02);
  const t = Array.from({ length: 100000 }, () => unitT(rng, 5));
  assert.ok(Math.abs(sd(t) - 1) < 0.05 && excessKurtosis(t) > 1.5);
  const p = Array.from({ length: 50000 }, () => poisson(rng, 4));
  assert.ok(Math.abs(mean(p) - 4) < 0.05 && Math.abs(sd(p) ** 2 - 4) < 0.15);
  assert.throws(() => unitT(rng, 2));
});

test("same seed, same world; different seed, different world", () => {
  assert.deepEqual(generateWorld(ONE, 1), generateWorld(ONE, 1));
  assert.notDeepEqual(generateWorld(ONE, 1).signals[0], generateWorld(ONE, 2).signals[0]);
});

test("cell moments, fat tails, same-day correlation and unfillable share are recovered", () => {
  const w = generateWorld(ONE, 7), r = w.signals.filter((s) => s.status === "FILLED").map((s) => s.r!);
  assert.ok(Math.abs(mean(r) - 0.01) < 0.002);
  assert.ok(Math.abs(sd(r) / 0.06 - 1) < 0.03);
  assert.ok(excessKurtosis(r) > 1.5); // t(5) has theory 6; the common factor mixes it down
  assert.ok(Math.abs(sameDayPairCorrelation(w) - 0.3) < 0.04);
  assert.ok(Math.abs(w.signals.filter((s) => s.status === "UNFILLABLE").length / w.signals.length - 0.3) < 0.01);
});

test("weekday dates and day scores", () => {
  const w = generateWorld({ ...ONE, days: 10 }, 1);
  assert.equal(w.dates[0], "2030-01-01");
  assert.equal(w.dates[4], "2030-01-07"); // Tue..Mon skips the weekend
  assert.equal(dayScores(w, "p", 2).length, 10);
});

test("state transitions follow the stationary distribution", () => {
  const cfg: SynthConfig = { ...ONE, days: 20000, states: ["EXPANSION", "RETREAT"], transition: [[0.9, 0.1], [0.2, 0.8]],
    playbooks: [{ ...ONE.playbooks[0]!, signalsPerDay: 0.1, cells: { EXPANSION: { mean: 0, sd: 0.05 }, RETREAT: { mean: 0, sd: 0.05 } } }] };
  const w = generateWorld(cfg, 11);
  const share = w.states.filter((s) => s === "EXPANSION").length / w.states.length;
  assert.ok(Math.abs(share - 2 / 3) < 0.02, `share ${share}`);
});

test("decay halves the mean at the half-life and reversal flips it", () => {
  const pb = { ...ONE.playbooks[0]!, signalsPerDay: 5, decayHalfLifeDays: 1000 };
  const w = generateWorld({ ...ONE, playbooks: [pb] }, 5);
  const m = mean(w.signals.filter((s) => s.day >= 950 && s.day <= 1050).map((s) => s.trueMean));
  assert.ok(Math.abs(m - 0.005) < 0.0002, `m ${m}`);
  const rev = generateWorld({ ...ONE, playbooks: [{ ...ONE.playbooks[0]!, signalsPerDay: 5, reversal: { day: 2000, factor: -1 } }] }, 5);
  assert.ok(rev.signals.filter((s) => s.day >= 2000).every((s) => s.trueMean < 0));
  assert.ok(rev.signals.filter((s) => s.day < 2000).every((s) => s.trueMean > 0));
});

test("a paired variant with zero delta has zero-mean differences; identical variants have exact zero", () => {
  const cfg: SynthConfig = { ...ONE, playbooks: [{ ...ONE.playbooks[0]!, signalsPerDay: 8 }] };
  const w = generateWorld(cfg, 9);
  const v = pairedVariant(w, "p", cfg, { diffSlotShare: 0.5, deltaPerSignal: 0, seed: 1 });
  const d = v.incumbent.map((x, i) => x.score! - v.challenger[i]!.score!);
  assert.ok(Math.abs(mean(d)) < 3 * sd(d) / Math.sqrt(d.length), `mean ${mean(d)}`);
  assert.ok(v.diffSignals > 0 && v.diffSignals % 2 === 0);
  const same = pairedVariant(w, "p", cfg, { diffSlotShare: 0, deltaPerSignal: 0.01, seed: 1 });
  assert.deepEqual(same.challenger, same.incumbent);
  assert.equal(same.diffSignals, 0);
  const better = pairedVariant(w, "p", cfg, { diffSlotShare: 1, deltaPerSignal: 0.01, seed: 1 });
  const bd = better.challenger.map((x, i) => x.score! - better.incumbent[i]!.score!);
  assert.ok(mean(bd) > 0.005, `mean ${mean(bd)}`);
  assert.deepEqual(pairedVariant(w, "p", cfg, { diffSlotShare: 0.5, deltaPerSignal: 0, seed: 1 }), v);
});
