// Pure gate decisions for G1 (validation), G2 (shadow), non-inferiority and the observation period.
// E3 的闸门、观察期与减法挑战者直接调用本文件的函数，不得另写统计。
//
// Floating point: every statistic-versus-boundary comparison goes through the helpers below, which allow a small
// tolerance in the direction of the mathematically exact reading of the rule (z ≥ c includes equality, mean < 0 and
// "upper < margin" exclude it). A decision therefore cannot flip on float rounding of representable inputs.
import type { MarketState } from "#ledger/types.ts";
import { normInv } from "#evaluation/normal.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import type { ScreenResult } from "#evaluation/screens.ts";
import { alignPaired, boundarySchedule, seqStat } from "#evaluation/sequential.ts";
import type { Look, SeqStat } from "#evaluation/sequential.ts";

const Z_TOL = 1e-9;     // relative, for z statistics and boundaries
const MEAN_TOL = 1e-12; // absolute, for score-scale means
const RATE_TOL = 1e-9;  // absolute, for rates inside prediction intervals

/** z ≥ c (equality included). A non-finite boundary never promotes. */
const zAtLeast = (z: number, c: number): boolean => Number.isFinite(c) && z >= c - Z_TOL * Math.max(1, Math.abs(c));
/** z ≤ −h (equality included). A non-finite boundary never rejects. */
const zAtMostNeg = (z: number, h: number): boolean => Number.isFinite(h) && z <= -h + Z_TOL * Math.max(1, Math.abs(h));
const inside = (x: number, [lo, hi]: readonly [number, number], tol: number): boolean => x >= lo - tol && x <= hi + tol;

export type Verdict = "PROMOTE" | "REJECT" | "CONTINUE" | "INSUFFICIENT" | "PAUSED";
export interface G2Config {
  mode: "WITH_REPLAY" | "NO_REPLAY"; alpha: number; harmAlpha: number; checkInterval: number;
  minDays: number; minDiffSignals: number; maxDays: number; nwLag: number; maxExcludedRatio: number;
}
export const G2_WITH_REPLAY_INITIAL: G2Config = {
  mode: "WITH_REPLAY", alpha: 0.05, harmAlpha: 0.05, checkInterval: 5, minDays: 10, minDiffSignals: 15, maxDays: 60, nwLag: 4, maxExcludedRatio: 0.1,
};
export const G2_NO_REPLAY_INITIAL: G2Config = {
  mode: "NO_REPLAY", alpha: 0.05, harmAlpha: 0.05, checkInterval: 5, minDays: 20, minDiffSignals: 0, maxDays: 120, nwLag: 4, maxExcludedRatio: 0.1,
};
export interface Prediction { mean: [number, number]; signalsPerDay: [number, number]; fillRate: [number, number] }
export interface Pair { challenger: readonly DailyScore[]; incumbent: readonly DailyScore[] }
export interface G2Input extends Pair {
  diffSignals: number; screens: ScreenResult; prediction?: Prediction; observed?: { signalsPerDay: number; fillRate: number };
}
/** `boundary` is the promotion boundary of the look, or the harm boundary h when the reason is "HARM". */
export interface Decision { verdict: Verdict; n: number; look: number | null; stat: SeqStat | null; boundary: number | null; reason: string }

function checkSchedule(maxDays: number, interval: number): void {
  if (!Number.isInteger(maxDays) || maxDays < 1) throw new RangeError(`maxDays must be a positive integer, got ${maxDays}`);
  if (!Number.isInteger(interval) || interval < 1) throw new RangeError(`checkInterval must be a positive integer, got ${interval}`);
}

/** The look scheduled for day n; null when n is not a look day (including any day beyond the horizon). */
function lookAt(schedule: readonly Look[], n: number): Look | null {
  return schedule.find((l) => l.day === n) ?? null;
}

export function g2Decide(input: G2Input, cfg: G2Config): Decision {
  checkSchedule(cfg.maxDays, cfg.checkInterval);
  if (cfg.mode === "WITH_REPLAY" && input.prediction === undefined) throw new Error("g2Decide: WITH_REPLAY requires a prediction");
  const aligned = alignPaired(input.challenger, input.incumbent, cfg.maxExcludedRatio);
  const n = aligned.diffs.length;
  if (aligned.paused) return { verdict: "PAUSED", n, look: null, stat: null, boundary: null, reason: "EXCLUDED_RATIO" };

  // Beyond the horizon the verdict is terminal: the series ran out without a decision and is not re-tested at the final boundary.
  if (n > cfg.maxDays) return { verdict: "INSUFFICIENT", n, look: null, stat: seqStat(aligned.diffs, cfg.nwLag), boundary: null, reason: "BEYOND_HORIZON" };

  const promote = boundarySchedule(cfg.maxDays, cfg.checkInterval, cfg.alpha);
  const look = lookAt(promote, n);
  if (look === null) return { verdict: "CONTINUE", n, look: null, stat: null, boundary: null, reason: "NOT_A_LOOK_DAY" };
  const harm = boundarySchedule(cfg.maxDays, cfg.checkInterval, cfg.harmAlpha)[look.look - 1]!;

  const stat = seqStat(aligned.diffs, cfg.nwLag);
  const make = (verdict: Verdict, reason: string, boundary: number = look.z): Decision => ({ verdict, n, look: look.look, stat, boundary, reason });
  if (zAtMostNeg(stat.z, harm.z)) return make("REJECT", "HARM", harm.z);
  if (n < cfg.minDays || input.diffSignals < cfg.minDiffSignals) return make("CONTINUE", "MIN_DURATION");

  if (cfg.mode === "NO_REPLAY") {
    if (zAtLeast(stat.z, look.z) && input.screens.pass) return make("PROMOTE", "BOUNDARY_CROSSED");
  } else {
    const p = input.prediction!;
    if (input.observed === undefined) throw new Error("g2Decide: WITH_REPLAY requires observed behaviour at a look past the minimum");
    if (!inside(input.observed.signalsPerDay, p.signalsPerDay, RATE_TOL) || !inside(input.observed.fillRate, p.fillRate, RATE_TOL)) {
      return make("REJECT", "BEHAVIOR_MISMATCH");
    }
    if (stat.mean >= -MEAN_TOL && inside(stat.mean, p.mean, MEAN_TOL) && input.screens.pass) return make("PROMOTE", "WITHIN_PREDICTION");
  }
  return n >= cfg.maxDays ? make("INSUFFICIENT", "MAX_DAYS") : make("CONTINUE", "NOT_YET");
}

/**
 * Minimum usable paired validation days; a shorter segment can show a degenerate se of 0 (z = +Infinity). Since the final
 * review (I6) it is the signed `g1.minValDays`; this is its default for a StatsConfig written before the field existed.
 */
export const G1_MIN_VAL_DAYS = 10;
/** Default of the signed `g1.predictionZ` (final review I6): the normal quantile behind the G2 prediction intervals. */
export const G1_PREDICTION_Z = 1.96;
/**
 * `minValDays` and `predictionZ` (final review I6) are optional so a calibrated r1-stats.json written before them stays
 * valid; withStatsDefaults fills them, and a frozen r1 carries them explicitly.
 */
export interface G1Config {
  alpha: number; nwLag: number; maxExcludedRatio: number; stateHarmZ: number; predictionDays: number; minValDays?: number; predictionZ?: number;
}
export const G1_INITIAL: G1Config = {
  alpha: 0.05, nwLag: 4, maxExcludedRatio: 0.1, stateHarmZ: 1.6448536269514722, predictionDays: 10, minValDays: G1_MIN_VAL_DAYS, predictionZ: G1_PREDICTION_Z,
};
export interface G1Input {
  val: Pair; valConservative: Pair; sealed: readonly Pair[]; trialIndex: number; neighborMeans: readonly number[];
  byState: readonly (Pair & { state: MarketState })[]; screens: ScreenResult;
  valCounts: { days: number; signals: number; filled: number; unfillable: number };
}
export interface G1Decision { verdict: "PASS" | "VETO"; alphaUsed: number; reasons: string[]; prediction: Prediction | null }

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

export function g1Decide(input: G1Input, cfg: G1Config): G1Decision {
  if (!Number.isFinite(input.trialIndex) || input.trialIndex < 1) throw new RangeError(`g1Decide: trialIndex must be ≥ 1, got ${input.trialIndex}`);
  const alphaUsed = cfg.alpha / input.trialIndex;
  const reasons: string[] = [];

  const val = alignPaired(input.val.challenger, input.val.incumbent, cfg.maxExcludedRatio);
  const stat = seqStat(val.diffs, cfg.nwLag);
  if (val.paused) reasons.push("VAL_PAUSED");
  else if (stat.n < (cfg.minValDays ?? G1_MIN_VAL_DAYS)) reasons.push("VAL_TOO_SHORT");
  else if (!zAtLeast(stat.z, -normInv(alphaUsed))) reasons.push("VAL_NOT_SIGNIFICANT");

  // A sealed or conservative-cost segment that is paused cannot confirm the direction, so it fails its check.
  const meanOf = (p: Pair): { mean: number; paused: boolean } => {
    const a = alignPaired(p.challenger, p.incumbent, cfg.maxExcludedRatio);
    return { mean: seqStat(a.diffs, cfg.nwLag).mean, paused: a.paused };
  };
  if (input.sealed.length === 0) reasons.push("SEALED_MISSING");
  if (input.sealed.some((p) => { const m = meanOf(p); return m.paused || m.mean <= MEAN_TOL; })) reasons.push("SEALED_DIRECTION");
  const cons = meanOf(input.valConservative);
  if (cons.paused || cons.mean < -MEAN_TOL) reasons.push("CONSERVATIVE_NEGATIVE");
  if (input.neighborMeans.some((m) => m < -MEAN_TOL)) reasons.push("NEIGHBOR_SIGN");
  for (const s of input.byState) {
    // Per-state series are judged on their usable aligned days; the exclusion pause applies to the validation segment only.
    const z = seqStat(alignPaired(s.challenger, s.incumbent, 1).diffs, cfg.nwLag).z;
    if (zAtMostNeg(z, cfg.stateHarmZ)) reasons.push(`STATE_HARM:${s.state}`);
  }
  if (!input.screens.pass) reasons.push(`SCREEN:${input.screens.failed}`);
  if (reasons.length > 0) return { verdict: "VETO", alphaUsed, reasons, prediction: null };
  return { verdict: "PASS", alphaUsed, reasons, prediction: predictionOf(stat, input.valCounts, cfg) };
}

/**
 * The G2 prediction a G1 PASS carries, from the validation pair and counts. g1Decide uses it; E4's ablation verdict
 * (decided by nonInferiority) reuses it so its G2 has the same prediction to check.
 */
export function g1Prediction(input: Pick<G1Input, "val" | "valCounts">, cfg: G1Config): Prediction {
  return predictionOf(seqStat(alignPaired(input.val.challenger, input.val.incumbent, cfg.maxExcludedRatio).diffs, cfg.nwLag), input.valCounts, cfg);
}

function predictionOf(stat: SeqStat, counts: G1Input["valCounts"], cfg: G1Config): Prediction {
  const d = cfg.predictionDays, z = cfg.predictionZ ?? G1_PREDICTION_Z;
  const half = z * (stat.se * Math.sqrt(stat.n)) / Math.sqrt(d);
  const { days, signals, filled, unfillable } = counts;
  const lambda = days > 0 ? signals / days : 0;
  const lamHalf = z * Math.sqrt(lambda / d);
  const denom = filled + unfillable;
  const p = denom > 0 ? filled / denom : 0;
  const pHalf = lambda * d > 0 ? z * Math.sqrt((p * (1 - p)) / (lambda * d)) : Infinity;
  return {
    mean: [stat.mean - half, stat.mean + half],
    signalsPerDay: [Math.max(0, lambda - lamHalf), lambda + lamHalf],
    fillRate: denom > 0 ? [clamp01(p - pHalf), clamp01(p + pHalf)] : [0, 1],
  };
}

export interface NonInferiorityConfig { margin: number; alpha: number; nwLag: number; maxExcludedRatio: number; minDays: number }
export const NON_INFERIORITY_INITIAL: NonInferiorityConfig = { margin: 0.0005, alpha: 0.05, nwLag: 4, maxExcludedRatio: 0.1, minDays: 20 };

/** Is the challenger no worse than the incumbent by more than `margin`? Upper confidence bound of (incumbent − challenger). */
export function nonInferiority(incumbent: readonly DailyScore[], challenger: readonly DailyScore[], cfg: NonInferiorityConfig):
  { verdict: "NONINFERIOR" | "NOT_SHOWN" | "INSUFFICIENT" | "PAUSED"; upper: number | null; stat: SeqStat | null } {
  const aligned = alignPaired(incumbent, challenger, cfg.maxExcludedRatio);
  if (aligned.paused) return { verdict: "PAUSED", upper: null, stat: null };
  const stat = seqStat(aligned.diffs, cfg.nwLag);
  if (stat.n < cfg.minDays) return { verdict: "INSUFFICIENT", upper: null, stat };
  const upper = stat.mean + -normInv(cfg.alpha) * stat.se;
  // Strict "<" on the exact reading: a bound sitting on the margin is NOT_SHOWN.
  return { verdict: upper < cfg.margin - MEAN_TOL ? "NONINFERIOR" : "NOT_SHOWN", upper, stat };
}

/**
 * minLookDays: no rollback is decided before this many aligned days (E2 Task 11 ruling). The look schedule and its alpha
 * spending are unchanged; looks before minLookDays simply do not reject, which is conservative. The reason: at n = 5 with
 * nwLag 4 the Newey–West z is far heavier-tailed than normal, so an early look fires much more often than its boundary.
 */
export interface ObservationConfig { days: number; checkInterval: number; alpha: number; nwLag: number; maxExcludedRatio: number; minLookDays: number }
export const OBSERVATION_INITIAL: ObservationConfig = { days: 20, checkInterval: 5, alpha: 0.10, nwLag: 4, maxExcludedRatio: 0.1, minLookDays: 10 };

export function observationDecide(newDef: readonly DailyScore[], prevDef: readonly DailyScore[], cfg: ObservationConfig):
  { verdict: "ROLLBACK" | "CONTINUE" | "PASSED" | "PAUSED"; look: number | null; stat: SeqStat | null } {
  checkSchedule(cfg.days, cfg.checkInterval);
  if (!Number.isInteger(cfg.minLookDays) || cfg.minLookDays < 1 || cfg.minLookDays > cfg.days) {
    throw new RangeError(`minLookDays must be an integer in [1, ${cfg.days}], got ${cfg.minLookDays}`);
  }
  const aligned = alignPaired(newDef, prevDef, cfg.maxExcludedRatio);
  if (aligned.paused) return { verdict: "PAUSED", look: null, stat: null };
  const n = aligned.diffs.length;
  const stat = seqStat(aligned.diffs, cfg.nwLag);
  // Beyond the horizon PASSED is terminal; the caller must have stopped at the first ROLLBACK.
  if (n > cfg.days) return { verdict: "PASSED", look: null, stat };
  const look = lookAt(boundarySchedule(cfg.days, cfg.checkInterval, cfg.alpha), n);
  if (look !== null && n >= cfg.minLookDays && zAtMostNeg(stat.z, look.z)) return { verdict: "ROLLBACK", look: look.look, stat };
  return { verdict: n >= cfg.days ? "PASSED" : "CONTINUE", look: look?.look ?? null, stat };
}
