// Scenario seeds, repetition counts and pass-condition helpers for the design §17 scenarios.
// Seeds enter the calibration report; repetition i of scenario id uses seed SEEDS[id] + i.
import type { AllocationConfig } from "#evaluation/allocation.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";

export type Profile = "quick" | "full";
export interface ScenarioResult { id: string; pass: boolean; metrics: Record<string, number | string>; seed: number; reps: number }
export interface Calibratable { stats: StatsConfig; allocation: AllocationConfig }

export const SEEDS: Readonly<Record<string, number>> = Object.freeze({
  S1: 1_000_000, S2: 2_000_000, S3: 3_000_000, S4: 4_000_000, S5: 5_000_000, S6: 6_000_000,
  S7: 7_000_000, S8: 8_000_000, S9: 9_000_000, S10: 10_000_000, S11: 11_000_000, S12: 12_000_000,
});

/**
 * S1: per mode; S1_literal: literal A/A per mode; S2: per trial index j (× 8 proposals); S3: per power cell;
 * S4: per effect level; S5: runs of S5_days decision days per series type; S6: flip runs; S10: per effect level; S11: runs.
 */
export const REPS: Readonly<Record<Profile, Readonly<Record<string, number>>>> = Object.freeze({
  quick: Object.freeze({ S1: 1_000, S1_literal: 100, S2: 25, S3: 200, S4: 200, S5: 20, S5_days: 5_000, S6: 100, S10: 500, S11: 200 }),
  full: Object.freeze({ S1: 10_000, S1_literal: 1_000, S2: 2_000, S3: 2_000, S4: 2_000, S5: 200, S5_days: 5_000, S6: 1_000, S10: 5_000, S11: 2_000 }),
});

export const BASE_MAGNITUDES: { signalSd: number; sameDayRho: number; tailDf: number } = Object.freeze({ signalSd: 0.06, sameDayRho: 0.3, tailDf: 5 });

/** The design's target false-promotion rate (design §17 A/A); a fixed target, not the configured gate alpha. */
export const TARGET_ALPHA = 0.05;

/** Simulation tolerance on an estimated rate α̂ from R repetitions: 2·√(α(1−α)/R). */
export function rateTolerance(alpha: number, reps: number): number {
  return 2 * Math.sqrt((alpha * (1 - alpha)) / reps);
}

/** S2: expected false promotions per quarter must not exceed this (design appendix C target; pinned, not calibratable). */
export const FALSE_PROMOTIONS_PER_QUARTER_MAX = 0.5;
/** S2: local scopes per quarter in the batch-null budget (decision 10; pinned independently of concurrency.local). */
export const SCOPES_PER_QUARTER = 12;
/** S5: false triggers per armed decision day must not exceed this (design §13.2; pinned, not calibratable). */
export const MONITOR_FALSE_TRIGGER_PER_ARMED_DAY_MAX = 1 / 500;

/** Allowed simulation error when checking that power does not decrease with the effect (S3). */
export const POWER_MONOTONE_SLACK = 0.02;
/** S6: the cell must close / reopen within this many signals of a flip, in at least FLIP_MIN_SUCCESS of the runs. */
export const FLIP_WITHIN_SIGNALS = 40;
export const FLIP_MIN_SUCCESS = 0.9;
/** S11: PAUSED must be at least this share of all verdicts. */
export const MISSING_MIN_PAUSED_SHARE = 0.95;
