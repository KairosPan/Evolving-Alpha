import test from "node:test";
import assert from "node:assert/strict";
import { mulberry32 } from "#evaluation/prng.ts";
import { pairedDailyDiff } from "#evaluation/paired.ts";
import type { DailyScore } from "#evaluation/paired.ts";

const opts = { alpha: 0.05, blockLength: 5, resamples: 10_000, seed: 20261127, maxExcludedRatio: 0.1 };

function series(n: number, f: (i: number) => number): DailyScore[] {
  const out: DailyScore[] = [];
  const d = new Date(Date.UTC(2025, 0, 2));
  while (out.length < n) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) {
      out.push({ date: d.toISOString().slice(0, 10), score: f(out.length), complete: true });
    }
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

test("identical series give a zero interval", () => {
  const a = series(30, (i) => (i % 3) * 0.01);
  assert.deepEqual(pairedDailyDiff(a, a, opts), { status: "OK", n: 30, excluded: 0, mean: 0, lower: 0, upper: 0 });
});
test("a constant difference gives a degenerate interval at that value", () => {
  const r = pairedDailyDiff(series(30, () => 0.02), series(30, () => 0.01), opts);
  for (const v of [r.mean, r.lower, r.upper]) assert.ok(Math.abs((v ?? 0) - 0.01) < 1e-15);
});
test("more than 10% excluded days pauses the comparison", () => {
  const a = series(30, () => 0.01).map((d, i) => (i < 4 ? { ...d, complete: false } : d));
  const r = pairedDailyDiff(a, series(30, () => 0), opts);
  assert.equal(r.status, "PAUSED");
  assert.equal(r.excluded, 4);
  assert.equal(r.mean, null);
});
test("days present on one side only are excluded", () => {
  const r = pairedDailyDiff(series(31, () => 0.01), series(30, () => 0), opts);
  assert.equal(r.status, "OK");
  assert.equal(r.n, 30);
  assert.equal(r.excluded, 1);
});
test("no pairs is empty", () => {
  assert.equal(pairedDailyDiff([], [], opts).status, "EMPTY");
});
test("fewer pairs than one block is insufficient", () => {
  const r = pairedDailyDiff(series(4, () => 0.01), series(4, () => 0), opts);
  assert.equal(r.status, "INSUFFICIENT");
  assert.equal(r.lower, null);
  assert.ok(Math.abs((r.mean ?? 0) - 0.01) < 1e-15);
});
test("results are reproducible for a seed and the interval brackets the mean", () => {
  const a = series(60, (i) => Math.sin(i) * 0.02), b = series(60, () => 0);
  const r1 = pairedDailyDiff(a, b, opts), r2 = pairedDailyDiff(a, b, opts);
  assert.deepEqual(r1, r2);
  assert.ok(r1.lower! <= r1.mean! && r1.mean! <= r1.upper!);
  assert.notDeepEqual(pairedDailyDiff(a, b, { ...opts, seed: 1 }).lower, r1.lower);
});
test("mulberry32 is deterministic and uniform enough", () => {
  const g1 = mulberry32(7), g2 = mulberry32(7);
  const xs = Array.from({ length: 10_000 }, () => g1());
  assert.deepEqual(Array.from({ length: 5 }, () => g2()), xs.slice(0, 5));
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  assert.ok(Math.abs(mean - 0.5) < 0.02);
});
