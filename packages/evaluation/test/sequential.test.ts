import test from "node:test";
import assert from "node:assert/strict";
import { alignPaired, boundarySchedule, neweyWestSe, obfSpent, seqStat } from "#evaluation/sequential.ts";
import { blockBootstrapMeans, pairedDailyDiff } from "#evaluation/paired.ts";
import type { DailyScore } from "#evaluation/paired.ts";

const near = (a: number, b: number, tol: number) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);

function days(n: number, f: (i: number) => number): DailyScore[] {
  const out: DailyScore[] = [];
  const d = new Date(Date.UTC(2025, 0, 2));
  while (out.length < n) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push({ date: d.toISOString().slice(0, 10), score: f(out.length), complete: true });
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

test("spending reaches alpha at t = 1 and is tiny early", () => {
  near(obfSpent(1, 0.05), 0.05, 1e-12);
  near(obfSpent(0.5, 0.05), 0.0055745967, 1e-9);
  assert.ok(Math.abs(obfSpent(1 / 12, 0.05) / 1.125116e-11 - 1) < 1e-5);
});
test("60-day schedule at 5% one-sided", () => {
  const s = boundarySchedule(60, 5, 0.05);
  assert.equal(s.length, 12);
  assert.deepEqual(s.map((l) => l.day), [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60]);
  const z = [6.68879, 4.66021, 3.754062, 3.23968, 2.927661, 2.72861, 2.596606, 2.506737, 2.444609, 2.401431, 2.371581, 2.351328];
  s.forEach((l, i) => near(l.z, z[i]!, 1e-5));
  near(s.at(-1)!.spent, 0.05, 1e-12);
});
test("20-day observation schedule at 10%", () => {
  boundarySchedule(20, 5, 0.10).forEach((l, i) => near(l.z, [3.089367, 2.074718, 1.780293, 1.722641][i]!, 1e-5));
});
test("Review Focus 1: the first look of a 120-day schedule does not underflow", () => {
  const first = boundarySchedule(120, 5, 0.05)[0]!;
  assert.ok(Math.abs(first.increment / 7.854249730328354e-22 - 1) < 1e-5);
  near(first.z, 9.5301309, 1e-5);
  assert.equal(boundarySchedule(120, 5, 0.05).length, 24);
  assert.deepEqual(boundarySchedule(22, 5, 0.05).map((l) => l.day), [5, 10, 15, 20, 22]);
});
test("Newey-West standard error on a reference series", () => {
  const x = [0.01, -0.02, 0.03, 0, 0.02, -0.01, 0.015, 0.005, -0.005, 0.01];
  const st = seqStat(x, 4);
  near(st.mean, 0.0055, 1e-15);
  near(st.se, 0.0018560711193270577, 1e-15);
  near(st.z, 2.9632485214220106, 1e-12);
  near(seqStat([...x, ...x], 4).z, 4.051902077760665, 1e-12);
  assert.equal(neweyWestSe([1], 4), 0);
});
test("Review Focus 2: constant differences give zero or infinite z, never NaN", () => {
  assert.equal(seqStat([0, 0, 0, 0], 4).z, 0);
  assert.equal(seqStat([0.01, 0.01, 0.01], 4).z, Infinity);
  assert.equal(seqStat([-0.01, -0.01, -0.01], 4).z, -Infinity);
});
test("alignment excludes incomplete and one-sided days and pauses above the ratio", () => {
  const a = days(10, (i) => i * 0.01);
  const b = days(10, () => 0).filter((_, i) => i !== 2);
  a[6] = { ...a[6]!, complete: false };
  const r = alignPaired(a, b, 0.1);
  assert.equal(r.excluded, 2);
  assert.equal(r.total, 10);
  assert.equal(r.diffs.length, 8);
  assert.equal(r.dates.length, 8);
  assert.equal(r.paused, true);
  assert.equal(alignPaired(a, b, 0.2).paused, false);
  near(r.diffs[2]!, 0.03, 1e-15);
});
test("block bootstrap refactor keeps E0 results", () => {
  const a = days(60, (i) => Math.sin(i) * 0.02), b = days(60, () => 0);
  const opts = { alpha: 0.05, blockLength: 5, resamples: 10_000, seed: 20261127, maxExcludedRatio: 0.1 };
  const r = pairedDailyDiff(a, b, opts);
  assert.equal(r.lower, -0.0017467807017608591);
  assert.equal(r.upper, 0.0016396428326810673);
  const means = blockBootstrapMeans(a.map((d) => d.score!), 5, 100, 1);
  assert.equal(means.length, 100);
  assert.deepEqual(means, blockBootstrapMeans(a.map((d) => d.score!), 5, 100, 1));
});
