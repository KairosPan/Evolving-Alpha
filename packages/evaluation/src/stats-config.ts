// Statistical part of the ruler (L0). Task 12 folds it into r1. The initial values are appendix C of the design; they
// may only change through the fixed calibration procedure (E2 Task 11), whose output is rulers/r1-stats.json.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "#data/hash.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import type { AllocationConfig } from "#evaluation/allocation.ts";
import { G1_INITIAL, G2_NO_REPLAY_INITIAL, G2_WITH_REPLAY_INITIAL, NON_INFERIORITY_INITIAL, OBSERVATION_INITIAL } from "#evaluation/decide.ts";
import type { G1Config, G2Config, NonInferiorityConfig, ObservationConfig } from "#evaluation/decide.ts";
import { MONITOR_INITIAL } from "#evaluation/monitors.ts";
import type { MonitorConfig } from "#evaluation/monitors.ts";
import { SCREEN_R1_INITIAL, screenConfigProblem } from "#evaluation/screens.ts";
import type { ScreenConfig } from "#evaluation/screens.ts";

export interface StatsConfig {
  nwLag: number; g1: G1Config; g2WithReplay: G2Config; g2NoReplay: G2Config; observation: ObservationConfig;
  monitor: MonitorConfig; nonInferiority: NonInferiorityConfig; screens: ScreenConfig;
  rollbackAlarm: { count: number; windowDays: number }; incompleteAlarm: { window: number; maxRatio: number };
  divergence: { window: number; tolerance: number } | null;
  trials: { quarterlyBudget: number; cooldownDays: number; multiplicity: "HOLM_FIRST_STEP" };
  concurrency: { local: number; global: number };
  targets: { falsePromotionsPerQuarterMax: number; monitorFalseTriggerPerArmedDayMax: number };
  /**
   * Final review I6: the weekly report's block bootstrap (a human-facing interval, never a gate), signed like the rest.
   * Optional so a calibrated r1-stats.json written before it stays valid; withStatsDefaults fills it.
   */
  report?: { blockLength: number; resamples: number; seed: number };
}

/** A StatsConfig value that would hang or break a statistic (zero or negative lengths, intervals, counts). */
export class StatsConfigError extends Error {}

/** Defaults of the fields added after calibration (final review I6), equal to the values the code used before. */
export const REPORT_BOOTSTRAP_INITIAL = { blockLength: 5, resamples: 2000, seed: 20_270_101 } as const;

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

// Copies, so freezing this config does not freeze the *_INITIAL objects exported by the other modules.
export const STATS_R1_INITIAL: Readonly<StatsConfig> = deepFreeze<StatsConfig>({
  nwLag: 4,
  g1: { ...G1_INITIAL },
  g2WithReplay: { ...G2_WITH_REPLAY_INITIAL },
  g2NoReplay: { ...G2_NO_REPLAY_INITIAL },
  observation: { ...OBSERVATION_INITIAL },
  monitor: { ...MONITOR_INITIAL },
  nonInferiority: { ...NON_INFERIORITY_INITIAL },
  screens: { ...SCREEN_R1_INITIAL },
  rollbackAlarm: { count: 3, windowDays: 60 },
  incompleteAlarm: { window: 20, maxRatio: 0.1 },
  divergence: null,
  trials: { quarterlyBudget: 8, cooldownDays: 20, multiplicity: "HOLM_FIRST_STEP" },
  concurrency: { local: 12, global: 1 },
  targets: { falsePromotionsPerQuarterMax: 0.5, monitorFalseTriggerPerArmedDayMax: 1 / 500 },
  report: { ...REPORT_BOOTSTRAP_INITIAL },
});

/**
 * `stats` with the post-calibration fields (g1.minValDays, g1.predictionZ, report) filled from their defaults when absent;
 * every value already present is kept. A copy; the input is not changed.
 */
export function withStatsDefaults(stats: StatsConfig): StatsConfig {
  const out = structuredClone(stats) as StatsConfig;
  out.g1 = { ...out.g1, minValDays: out.g1.minValDays ?? G1_INITIAL.minValDays!, predictionZ: out.g1.predictionZ ?? G1_INITIAL.predictionZ! };
  out.report = out.report ?? { ...REPORT_BOOTSTRAP_INITIAL };
  return out;
}

/**
 * Why `stats` cannot run, or null: values whose zero or negative setting hangs a loop (a boundary schedule's checkInterval,
 * a bootstrap blockLength) or breaks a statistic (window, minimum and maximum days, lags, alphas outside (0, 1)), and a
 * screens block without every field of the 2026-11-28 revision (accountTailMin, accountMaxDrawdown, playbookWeightCap are
 * never defaulted) or still carrying a retired field (absCvarMin, absMaxDrawdown).
 */
export function statsConfigProblem(stats: StatsConfig): string | null {
  const int = (x: unknown, lo: number): boolean => typeof x === "number" && Number.isInteger(x) && x >= lo;
  const prob = (x: unknown): boolean => typeof x === "number" && x > 0 && x < 1;
  const pos = (x: unknown): boolean => typeof x === "number" && Number.isFinite(x) && x > 0;
  const checks: [string, boolean][] = [["nwLag", int(stats.nwLag, 0)]];
  for (const k of ["g2WithReplay", "g2NoReplay"] as const) {
    const g = stats[k];
    checks.push([`${k}.checkInterval`, int(g.checkInterval, 1)], [`${k}.minDays`, int(g.minDays, 1)], [`${k}.maxDays`, int(g.maxDays, 1) && g.maxDays >= g.minDays],
      [`${k}.minDiffSignals`, int(g.minDiffSignals, 0)], [`${k}.nwLag`, int(g.nwLag, 0)], [`${k}.alpha`, prob(g.alpha)], [`${k}.harmAlpha`, prob(g.harmAlpha)]);
  }
  const o = stats.observation;
  checks.push(["observation.days", int(o.days, 1)], ["observation.checkInterval", int(o.checkInterval, 1)], ["observation.minLookDays", int(o.minLookDays, 0)],
    ["observation.nwLag", int(o.nwLag, 0)], ["observation.alpha", prob(o.alpha)]);
  checks.push(["monitor.window", int(stats.monitor.window, 1)], ["monitor.minDays", int(stats.monitor.minDays, 1)], ["monitor.z", pos(stats.monitor.z)],
    ["monitor.nwLag", int(stats.monitor.nwLag, 0)]);
  const g1 = stats.g1;
  checks.push(["g1.alpha", prob(g1.alpha)], ["g1.nwLag", int(g1.nwLag, 0)], ["g1.predictionDays", int(g1.predictionDays, 1)], ["g1.stateHarmZ", pos(g1.stateHarmZ)]);
  if (g1.minValDays !== undefined) checks.push(["g1.minValDays", int(g1.minValDays, 1)]);
  if (g1.predictionZ !== undefined) checks.push(["g1.predictionZ", pos(g1.predictionZ)]);
  const ni = stats.nonInferiority;
  checks.push(["nonInferiority.minDays", int(ni.minDays, 1)], ["nonInferiority.nwLag", int(ni.nwLag, 0)], ["nonInferiority.alpha", prob(ni.alpha)]);
  checks.push(["rollbackAlarm.windowDays", int(stats.rollbackAlarm.windowDays, 1)], ["rollbackAlarm.count", int(stats.rollbackAlarm.count, 1)],
    ["incompleteAlarm.window", int(stats.incompleteAlarm.window, 1)], ["trials.cooldownDays", int(stats.trials.cooldownDays, 0)],
    ["trials.quarterlyBudget", int(stats.trials.quarterlyBudget, 0)]);
  if (stats.divergence !== null) checks.push(["divergence.window", int(stats.divergence.window, 1)]);
  if (stats.report !== undefined) checks.push(["report.blockLength", int(stats.report.blockLength, 1)], ["report.resamples", int(stats.report.resamples, 1)]);
  const bad = checks.filter(([, ok]) => !ok).map(([k]) => k);
  const screens = screenConfigProblem((stats as { screens?: unknown }).screens);
  const problems = [...(bad.length === 0 ? [] : [`out of range: ${bad.join(", ")}`]), ...(screens === null ? [] : [screens])];
  return problems.length === 0 ? null : problems.join("; ");
}

/** A ruler's own bootstrap (L0) must not hang: blockLength and resamples are integers ≥ 1. */
export function bootstrapProblem(b: { blockLength: number; resamples: number }): string | null {
  const int = (x: unknown): boolean => typeof x === "number" && Number.isInteger(x) && x >= 1;
  return int(b.blockLength) && int(b.resamples) ? null : `bootstrap blockLength ${String(b.blockLength)} and resamples ${String(b.resamples)} must be integers >= 1`;
}

const DEFAULT_PATH = fileURLToPath(new URL("../rulers/r1-stats.json", import.meta.url));
/** The calibration report the stats are bound to (repo root docs/calibration). */
const DEFAULT_REPORT_PATH = fileURLToPath(new URL("../../../docs/calibration/r1-calibration.md", import.meta.url));

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Reads rulers/r1-stats.json (`{ profile, stats, allocation, reportSha256 }`); without it, the initial values. A file that
 * is not from the full profile, or whose reportSha256 is not the sha256 of the calibration report, is rejected.
 */
export function loadCalibratedOrInitial(path: string = DEFAULT_PATH, reportPath: string = DEFAULT_REPORT_PATH):
  { stats: StatsConfig; allocation: AllocationConfig; calibrated: boolean } {
  if (!existsSync(path)) return { stats: STATS_R1_INITIAL, allocation: deepFreeze({ ...ALLOCATION_CONFIG_INITIAL }), calibrated: false };
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isObject(parsed)) throw new Error(`${path}: expected an object`);
  if (!isObject(parsed.stats)) throw new Error(`${path}: missing stats`);
  if (!isObject(parsed.allocation)) throw new Error(`${path}: missing allocation`);
  if (parsed.profile !== "full") throw new Error(`${path}: profile must be "full", got ${JSON.stringify(parsed.profile)}`);
  if (!existsSync(reportPath)) throw new Error(`${path}: calibration report ${reportPath} is missing`);
  const reportSha = sha256Hex(readFileSync(reportPath));
  if (parsed.reportSha256 !== reportSha) {
    throw new Error(`${path}: reportSha256 ${JSON.stringify(parsed.reportSha256)} does not match ${reportPath} (${reportSha})`);
  }
  // Targets are pass conditions, not calibratable parameters: a file that moves them is rejected.
  const t = parsed.stats.targets, want = STATS_R1_INITIAL.targets;
  if (!isObject(t) || t.falsePromotionsPerQuarterMax !== want.falsePromotionsPerQuarterMax
    || t.monitorFalseTriggerPerArmedDayMax !== want.monitorFalseTriggerPerArmedDayMax) {
    throw new Error(`${path}: targets differ from the pinned values ${JSON.stringify(want)}`);
  }
  // Final review I6 and the config-validation minor: post-calibration fields get their defaults; a value that would hang
  // (an interval or block length ≤ 0) is refused at load. So is a screens block without the account-level fields of the
  // 2026-11-28 revision, or with the retired absCvarMin / absMaxDrawdown: those are never defaulted.
  const stats = withStatsDefaults(parsed.stats as unknown as StatsConfig);
  const problem = statsConfigProblem(stats);
  if (problem !== null) throw new StatsConfigError(`${path}: stats ${problem}`);
  return {
    stats: deepFreeze(stats),
    allocation: deepFreeze(parsed.allocation as unknown as AllocationConfig),
    calibrated: true,
  };
}
