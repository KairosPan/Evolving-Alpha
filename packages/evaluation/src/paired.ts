import type { IsoDate } from "#data/types.ts";
import { mulberry32 } from "#evaluation/prng.ts";

export interface DailyScore { date: IsoDate; score: number | null; complete: boolean }
export interface PairedOptions { alpha: number; blockLength: number; resamples: number; seed: number; maxExcludedRatio: number }
export interface PairedResult {
  status: "OK" | "PAUSED" | "INSUFFICIENT" | "EMPTY";
  n: number;
  excluded: number;
  mean: number | null;
  lower: number | null;
  upper: number | null;
}

function usable(d: DailyScore | undefined): number | null {
  return d !== undefined && d.complete && d.score !== null ? d.score : null;
}

/** Moving-block bootstrap means of `values` (length-preserving resamples); returned unsorted. */
export function blockBootstrapMeans(values: readonly number[], blockLength: number, resamples: number, seed: number): Float64Array {
  const n = values.length;
  const rand = mulberry32(seed);
  const means = new Float64Array(resamples);
  for (let r = 0; r < resamples; r++) {
    let sum = 0, count = 0;
    while (count < n) {
      const start = Math.floor(rand() * (n - blockLength + 1));
      for (let k = 0; k < blockLength && count < n; k++, count++) sum += values[start + k]!;
    }
    means[r] = sum / n;
  }
  return means;
}

/** Paired a-minus-b daily differences with a moving-block bootstrap interval of the mean. */
export function pairedDailyDiff(a: readonly DailyScore[], b: readonly DailyScore[], opts: PairedOptions): PairedResult {
  const byA = new Map(a.map((d) => [d.date, d] as const));
  const byB = new Map(b.map((d) => [d.date, d] as const));
  const dates = [...new Set([...byA.keys(), ...byB.keys()])].sort();
  const diffs: number[] = [];
  for (const date of dates) {
    const x = usable(byA.get(date)), y = usable(byB.get(date));
    if (x !== null && y !== null) diffs.push(x - y);
  }
  const n = diffs.length;
  const excluded = dates.length - n;
  const none = { lower: null, upper: null, mean: null };
  if (dates.length > 0 && excluded / dates.length > opts.maxExcludedRatio) return { status: "PAUSED", n, excluded, ...none };
  if (n === 0) return { status: "EMPTY", n, excluded, ...none };
  const mean = diffs.reduce((s, v) => s + v, 0) / n;
  const L = opts.blockLength;
  if (n < L) return { status: "INSUFFICIENT", n, excluded, mean, lower: null, upper: null };

  const means = blockBootstrapMeans(diffs, L, opts.resamples, opts.seed);
  const B = opts.resamples;
  means.sort();
  const lower = means[Math.floor(opts.alpha * B)]!;
  const upper = means[Math.ceil((1 - opts.alpha) * B) - 1]!;
  return { status: "OK", n, excluded, mean, lower, upper };
}
