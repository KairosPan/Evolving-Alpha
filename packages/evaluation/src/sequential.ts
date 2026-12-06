import type { IsoDate } from "#data/types.ts";
import { normInv, normSf } from "#evaluation/normal.ts";
import type { DailyScore } from "#evaluation/paired.ts";

/** O'Brien-Fleming-type alpha spending: 2·(1 − Φ(z_{1−α/2} / √t)), t in (0, 1]. */
export function obfSpent(t: number, alpha: number): number {
  return 2 * normSf(normInv(1 - alpha / 2) / Math.sqrt(t));
}

export interface Look { look: number; day: number; t: number; spent: number; increment: number; z: number }

/** Sequential looks every `interval` days (plus the final day); each z is the boundary for that look's spent increment. */
export function boundarySchedule(maxDays: number, interval: number, alpha: number): Look[] {
  const days: number[] = [];
  for (let d = interval; d < maxDays; d += interval) days.push(d);
  days.push(maxDays);
  const looks: Look[] = [];
  let previous = 0;
  days.forEach((day, i) => {
    const t = day / maxDays;
    const spent = obfSpent(t, alpha);
    const increment = spent - previous;
    // -normInv(Δ) rather than normInv(1 - Δ): 1 - Δ rounds to 1 for tiny Δ.
    looks.push({ look: i + 1, day, t, spent, increment, z: increment > 0 ? -normInv(increment) : Infinity });
    previous = spent;
  });
  return looks;
}

export interface Aligned { diffs: number[]; dates: IsoDate[]; excluded: number; total: number; paused: boolean }

function usable(d: DailyScore | undefined): number | null {
  return d !== undefined && d.complete && d.score !== null ? d.score : null;
}

/** Aligns two daily score series on the union of dates; one-sided or incomplete days are excluded. */
export function alignPaired(a: readonly DailyScore[], b: readonly DailyScore[], maxExcludedRatio: number): Aligned {
  const byA = new Map(a.map((d) => [d.date, d] as const));
  const byB = new Map(b.map((d) => [d.date, d] as const));
  const all = [...new Set([...byA.keys(), ...byB.keys()])].sort();
  const diffs: number[] = [];
  const dates: IsoDate[] = [];
  for (const date of all) {
    const x = usable(byA.get(date)), y = usable(byB.get(date));
    if (x !== null && y !== null) {
      diffs.push(x - y);
      dates.push(date);
    }
  }
  const total = all.length;
  const excluded = total - diffs.length;
  return { diffs, dates, excluded, total, paused: total > 0 && excluded / total > maxExcludedRatio };
}

/** Newey-West (Bartlett kernel) standard error of the mean. */
export function neweyWestSe(x: readonly number[], lag: number): number {
  const n = x.length;
  if (n < 2) return 0;
  const mean = x.reduce((s, v) => s + v, 0) / n;
  const d = x.map((v) => v - mean);
  const gamma = (j: number): number => {
    let s = 0;
    for (let i = j; i < n; i++) s += d[i]! * d[i - j]!;
    return s / n;
  };
  let variance = gamma(0);
  for (let j = 1; j <= lag; j++) variance += 2 * (1 - j / (lag + 1)) * gamma(j);
  return Math.sqrt(Math.max(variance, 0) / n);
}

export interface SeqStat { n: number; mean: number; se: number; z: number }

export function seqStat(diffs: readonly number[], lag: number): SeqStat {
  const n = diffs.length;
  const mean = n === 0 ? 0 : diffs.reduce((s, v) => s + v, 0) / n;
  const se = neweyWestSe(diffs, lag);
  let z: number;
  if (se > 1e-12) z = mean / se;
  else if (Math.abs(mean) <= 1e-12) z = 0;
  else z = Math.sign(mean) * Infinity;
  return { n, mean, se, z };
}
