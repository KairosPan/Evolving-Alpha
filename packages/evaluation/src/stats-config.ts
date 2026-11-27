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
import { SCREEN_R1_INITIAL } from "#evaluation/screens.ts";
import type { ScreenConfig } from "#evaluation/screens.ts";

export interface StatsConfig {
  nwLag: number; g1: G1Config; g2WithReplay: G2Config; g2NoReplay: G2Config; observation: ObservationConfig;
  monitor: MonitorConfig; nonInferiority: NonInferiorityConfig; screens: ScreenConfig;
  rollbackAlarm: { count: number; windowDays: number }; incompleteAlarm: { window: number; maxRatio: number };
  divergence: { window: number; tolerance: number } | null;
  trials: { quarterlyBudget: number; cooldownDays: number; multiplicity: "HOLM_FIRST_STEP" };
  concurrency: { local: number; global: number };
  targets: { falsePromotionsPerQuarterMax: number; monitorFalseTriggerPerArmedDayMax: number };
}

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
});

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
  return {
    stats: deepFreeze(parsed.stats as unknown as StatsConfig),
    allocation: deepFreeze(parsed.allocation as unknown as AllocationConfig),
    calibrated: true,
  };
}
