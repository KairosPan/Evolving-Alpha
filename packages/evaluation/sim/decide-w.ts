// Spec revision 2026-11-28 §4 / §4.1 (pre-registered 2026-12-04): decide playbookWeightCap w from the zero-expectation
// playbook of the calibration-scenario world. Median over reps of cvar(day scores × 0.10, 0.05); below −0.009 → w = 7.5%.
import { generateWorld, dayScores } from "#evaluation/synth.ts";
import { cvar } from "#evaluation/screens.ts";
import { K, LAMBDA, PB, VAL_DAYS, playbook, worldConfig } from "./scenarios-stat.ts";

export interface WMagnitudes { signalSd: number; sameDayRho: number; tailDf: number }
export const W_SEED_BASE = 13_000_000;
export const W_REPS = 2000;
export const W_PROBE = 0.10;
export const ACCOUNT_TAIL_MIN = -0.009;
const EPS = 1e-12;

export interface WDecision {
  w: 0.10 | 0.075; shareCap: 0.33 | 0.25; medianCvar: number; q05: number; q95: number; reps: number; days: number;
}

function quantile(sorted: readonly number[], q: number): number {
  const i = (sorted.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (i - lo);
}

export function decideW(m: WMagnitudes, reps = W_REPS): WDecision {
  const cfg = worldConfig(m, VAL_DAYS, [playbook(m, PB, 0, LAMBDA)]);
  const values: number[] = [];
  for (let i = 0; i < reps; i++) {
    const world = generateWorld(cfg, W_SEED_BASE + i);
    const scores = dayScores(world, PB, K).flatMap((d) => (d.complete && d.score !== null ? [d.score * W_PROBE] : []));
    const c = cvar(scores, 0.05);
    if (c === null) throw new Error(`decideW: rep ${i} has no usable day scores`);
    values.push(c);
  }
  const sorted = [...values].sort((a, b) => a - b);
  const medianCvar = quantile(sorted, 0.5);
  const lower = medianCvar < ACCOUNT_TAIL_MIN - EPS;
  return {
    w: lower ? 0.075 : 0.10, shareCap: lower ? 0.25 : 0.33, medianCvar,
    q05: quantile(sorted, 0.05), q95: quantile(sorted, 0.95), reps, days: VAL_DAYS,
  };
}
