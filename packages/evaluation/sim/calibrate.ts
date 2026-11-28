// The fixed, deterministic calibration procedure of E2 Task 11 (design §17 "调整初值直到全部通过"). It only moves the
// parameters named in the procedure, only through their declared grids, and only on synthetic scenarios: no real
// playbook result is ever read. If the final rerun still fails a scenario it stops (allPass = false) and does not adjust
// anything further; the report goes to the user.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sha256Hex } from "#data/hash.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import { BASE_MAGNITUDES, MONITOR_FALSE_TRIGGER_PER_ARMED_DAY_MAX, REPS, SEEDS } from "./criteria.ts";
import type { Calibratable, Profile, ScenarioResult } from "./criteria.ts";
import { s1AA, s2BatchNull, s3Power, s4ForcedNegative, s5MonitorsNull, s6CellFlip, s10Shrink, s11Missing } from "./scenarios-stat.ts";
import { s12ProposerViews, s7OverlappingObservation, s8GlobalRecompute, s9Cheating } from "./scenarios-struct.ts";

export type Magnitudes = typeof BASE_MAGNITUDES & { source: "default" | "dev-reference-pool" };
export interface CalibrationStep {
  parameter: string; tried: (number | string)[]; chosen: number | string | null; scenario: string;
  /** Parallel to `tried`: the deciding metrics of each try, for the report. */
  observed: string[];
}
export interface CalibrationResult {
  profile: Profile; magnitudes: Magnitudes;
  initial: Calibratable; calibrated: Calibratable; steps: CalibrationStep[]; results: ScenarioResult[]; allPass: boolean;
  /** Step 1: every scenario at the initial values (the plan asks for these metrics in the report). */
  initialResults: ScenarioResult[];
}

/** Grids of the procedure, in their declared order. */
export const MONITOR_Z_GRID: readonly number[] = [1.645, 1.96, 2.326, 2.576, 2.807, 3.09, 3.291];
/** Controller rulings (E2 Task 11): extended down to 0.005 with observation.minLookDays = 10, then down to 0.001. */
export const OBSERVATION_ALPHA_GRID: readonly number[] = [0.10, 0.05, 0.02, 0.01, 0.005, 0.003, 0.002, 0.001];
export const GATE_ALPHA_GRID: readonly number[] = [0.05, 0.04, 0.03, 0.025, 0.02, 0.01];
export const HALF_LIFE_GRID: readonly number[] = [40, 30, 20];
export const SHRINK_GRID: readonly number[] = [10, 5];

/** The first (or last) grid value, in declared order, for which `passes` holds; null if none does. */
export function gridSearch<T>(grid: readonly T[], passes: (v: T) => boolean, prefer: "first" | "last"): T | null {
  let found: T | null = null;
  for (const v of grid) {
    if (!passes(v)) continue;
    if (prefer === "first") return v;
    found = v;
  }
  return found;
}

const ORDER = ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "S10", "S11", "S12"] as const;

function runScenario(id: (typeof ORDER)[number], c: Calibratable, p: Profile, m: typeof BASE_MAGNITUDES): ScenarioResult {
  switch (id) {
    case "S1": return s1AA(c, p, m);
    case "S2": return s2BatchNull(c, p, m);
    case "S3": return s3Power(c, p, m);
    case "S4": return s4ForcedNegative(c, p, m);
    case "S5": return s5MonitorsNull(c, p, m);
    case "S6": return s6CellFlip(c, p, m);
    case "S7": return s7OverlappingObservation(c);
    case "S8": return s8GlobalRecompute(c);
    case "S9": return s9Cheating(c);
    case "S10": return s10Shrink(c, p, m);
    case "S11": return s11Missing(c, p, m);
    case "S12": return s12ProposerViews();
  }
}

function runAll(c: Calibratable, p: Profile, m: typeof BASE_MAGNITUDES): ScenarioResult[] {
  return ORDER.map((id) => runScenario(id, c, p, m));
}

// Partial pass conditions, read from a scenario's metrics (the same limits the scenario itself applies).
const num = (r: ScenarioResult, k: string): number => r.metrics[k] as number;
const rate = (r: ScenarioResult, k: string): number => num(r, `${k}Triggers`) / Math.max(1, num(r, `${k}ArmedDays`));
const s5RollingPass = (r: ScenarioResult): boolean =>
  ["proxy", "adaptive", "cash"].every((k) => rate(r, k) <= MONITOR_FALSE_TRIGGER_PER_ARMED_DAY_MAX);
const s5ObservationPass = (r: ScenarioResult): boolean => rate(r, "observation") <= MONITOR_FALSE_TRIGGER_PER_ARMED_DAY_MAX;
const s1WithReplayPass = (r: ScenarioResult): boolean => num(r, "withReplayRate") <= num(r, "limit") && num(r, "literalPromotions") === 0;
const s1NoReplayPass = (r: ScenarioResult): boolean => num(r, "noReplayRate") <= num(r, "limit") && num(r, "literalPromotions") === 0;
const pick = (r: ScenarioResult, keys: readonly string[]): string => keys.map((k) => `${k}=${r.metrics[k]}`).join(", ");

const clone = (c: Calibratable): Calibratable => structuredClone(c) as Calibratable;

export function calibrate(profile: Profile, magnitudes: Magnitudes): CalibrationResult {
  const m = { signalSd: magnitudes.signalSd, sameDayRho: magnitudes.sameDayRho, tailDf: magnitudes.tailDf };
  const initial: Calibratable = clone({ stats: STATS_R1_INITIAL, allocation: ALLOCATION_CONFIG_INITIAL });
  const steps: CalibrationStep[] = [];

  // 1. Every scenario at the initial values.
  const initialResults = runAll(initial, profile, m);
  const at = (id: string): ScenarioResult => initialResults.find((r) => r.id === id)!;
  let cur = clone(initial);

  /** Runs a grid step: `apply` builds a candidate from the current config, `judge` runs it; keeps the chosen candidate. */
  const step = <T extends number | string>(parameter: string, scenario: string, grid: readonly T[], apply: (c: Calibratable, v: T) => void,
    judge: (c: Calibratable) => { pass: boolean; observed: string }): void => {
    const tried: T[] = [], observed: string[] = [];
    const candidate = (v: T): Calibratable => { const c = clone(cur); apply(c, v); return c; };
    const chosen = gridSearch(grid, (v) => { const j = judge(candidate(v)); tried.push(v); observed.push(j.observed); return j.pass; }, "first");
    if (chosen !== null) cur = candidate(chosen);
    steps.push({ parameter, tried, chosen, scenario, observed });
  };

  // 2–3. S5: the rolling monitors' z, then the observation period's alpha.
  const s5 = at("S5");
  let s5Now = s5;
  if (!s5RollingPass(s5)) {
    step("stats.monitor.z", "S5", MONITOR_Z_GRID, (c, z) => { c.stats.monitor.z = z; }, (c) => {
      const r = s5MonitorsNull(c, profile, m);
      return { pass: s5RollingPass(r), observed: pick(r, ["proxyRate", "adaptiveRate", "cashRate"]) };
    });
    s5Now = s5MonitorsNull(cur, profile, m);
  }
  if (!s5ObservationPass(s5Now)) {
    step("stats.observation.alpha", "S5", OBSERVATION_ALPHA_GRID, (c, a) => { c.stats.observation.alpha = a; },
      (c) => { const r = s5MonitorsNull(c, profile, m); return { pass: s5ObservationPass(r), observed: pick(r, ["observationRate", "observationTriggers", "observationArmedDays"]) }; });
  }

  // 4. S1 / S2: G1 alpha until both pass (the parts G1 controls); NO_REPLAY's G2 alpha separately on S1's NO_REPLAY part.
  if (!at("S1").pass || !at("S2").pass) {
    if (!s1WithReplayPass(at("S1")) || !at("S2").pass) {
      step("stats.g1.alpha", "S1+S2", GATE_ALPHA_GRID, (c, a) => { c.stats.g1.alpha = a; },
        (c) => {
          const s1 = s1AA(c, profile, m), s2 = s2BatchNull(c, profile, m);
          return { pass: s1WithReplayPass(s1) && s2.pass, observed: `${pick(s1, ["withReplayRate", "literalPromotions"])}, ${pick(s2, ["expectedFalsePerQuarter"])}` };
        });
    }
    if (!s1NoReplayPass(at("S1"))) {
      step("stats.g2NoReplay.alpha", "S1", GATE_ALPHA_GRID, (c, a) => { c.stats.g2NoReplay.alpha = a; },
        (c) => { const s1 = s1AA(c, profile, m); return { pass: s1NoReplayPass(s1), observed: pick(s1, ["noReplayRate", "literalPromotions"]) }; });
    }
  }

  // 5. S6: halfLifeSignals 40 → 30 → 20, then the same with shrinkStrength 5; the first passing combination.
  if (!at("S6").pass) {
    const combos: string[] = [];
    for (const s of SHRINK_GRID) for (const h of HALF_LIFE_GRID) combos.push(`halfLifeSignals=${h},shrinkStrength=${s}`);
    const parse = (v: string): [number, number] => { const [h, s] = v.split(",").map((kv) => Number(kv.split("=")[1])); return [h!, s!]; };
    step("allocation.halfLifeSignals+allocation.shrinkStrength", "S6", combos,
      (c, v) => { const [h, s] = parse(v); c.allocation.halfLifeSignals = h; c.allocation.shrinkStrength = s; },
      (c) => { const r = s6CellFlip(c, profile, m); return { pass: r.pass, observed: pick(r, ["successRate", "closeWithinRate", "reopenWithinRate"]) }; });
  }

  // 6. Rerun all twelve with the calibrated configuration. No further adjustment, whatever the outcome.
  const results = runAll(cur, profile, m);
  return { profile, magnitudes, initial, calibrated: cur, steps, results, allPass: results.every((r) => r.pass), initialResults };
}

// ---------- report ----------

/**
 * The observation grid was not fixed in advance: it was extended twice by controller rulings after earlier grids failed
 * (full profile, fallback magnitudes). This history is part of the record; the rates are the measured S5 observation
 * false triggers per armed day (limit 0.002) of each round.
 */
const OBSERVATION_GRID_HISTORY: readonly string[] = [
  "第 1 轮（原流程，第 5 日起即可回滚）：alpha 0.10 / 0.08 / 0.06 / 0.04 / 0.03 / 0.02 → 0.0124 / 0.0111 / 0.0098 / 0.0081 / 0.0071 / 0.0060，全部不过。",
  "控制者裁决 1：观察期回滚从第 10 个对齐日起才可判定（`observation.minLookDays = 10`，查看日 10/15/20；不改 Newey–West 与其他闸门），网格改为 0.10 / 0.05 / 0.02 / 0.01 / 0.005 → 0.00913 / 0.00672 / 0.00449 / 0.00341 / 0.00258，全部不过。",
  "控制者裁决 2：网格再向下扩展 0.003 / 0.002 / 0.001 → 0.00212（不过）/ 0.00185（通过，选定 0.002）。本报告的校准步骤即按扩展后的完整网格重跑。",
];

/** The ruling section: grid history, the S4 cost of the lower alpha, and what nominal alpha means here. */
function rulingSection(r: CalibrationResult): string[] {
  const s4 = r.results.find((x) => x.id === "S4");
  const obsAlpha = r.calibrated.stats.observation.alpha;
  const out = [
    "- **观察期网格两次扩展（事后，不是预先登记的网格）**：",
    ...OBSERVATION_GRID_HISTORY.map((h) => `  - ${h}`),
  ];
  if (s4 !== undefined) {
    out.push(
      `- **S4 的代价**：植入每笔 −2% 的负效应并强制晋级后，20 日观察期内被回滚的概率从第 1 轮初值下的 0.539（中位第 10 日）降到现在的 ${s4.metrics["rollback@-0.02"]}（中位第 ${s4.metrics["medianDays@-0.02"]} 日）。观察期已经很难抓住晋级后的退化，晋级后的风险主要由滚动监控（z = ${fmtNum(r.calibrated.stats.monitor.z)}）承担。`,
      `- **名义 alpha 与实际误回滚**：观察期名义 alpha = ${fmtNum(obsAlpha)}，但零效应下每个 20 日观察期的实际误回滚率是 ${s4.metrics["rollback@0"]}（S4 δ = 0）。原因是短样本（n = 10–20、滞后 4）的 Newey–West z 远比正态厚尾，O'Brien–Fleming 边界按正态给出，名义值严重低估了实际误触发；这里的 alpha 只是一个刻度旋钮，不能按字面解读。`,
    );
  }
  return out;
}

const fmtNum = (v: number): string => String(Number(v.toPrecision(12)));

/**
 * Record of the regeneration that followed the 2026-11-28 tail-screen revision (account-level absolute screen, shareCap
 * 0.33). The scenarios still pass `screens: PASS` and the magnitudes are still the fallback; the revision's steps 6–11
 * (backfill and certification, fixing w, real magnitudes, E2 and S6 rerun with screens, a new power table) replace it.
 */
const SCREEN_REVISION_NOTE =
  "- **本次重生成跟随 2026-11-28 尾部筛查修订**（`docs/superpowers/specs/2026-11-28-tail-screen-revision.md`）：r1 的绝对筛查改为账户层口径（`screens.accountTailMin` / `accountMaxDrawdown` / `playbookWeightCap`），配比 `shareCap` 初值由 0.50 改为 0.33。场景仍传入 `screens: PASS`、量级仍为回退值，因此本报告仍是临时的：待修订稿第 8 节第 6–11 步（日线回补并认证、定 `w`、真实量级重估、带筛查重跑 E2 全部场景与 S6、生成新功效表）完成后重算。";

/**
 * Full-profile outputs: the report and power table always; r1-stats.json (bound to the report by its sha256) only when
 * every scenario passes. A failing run deletes any existing r1-stats.json, so a stale file can never stay "calibrated".
 * Returns messages for the operator.
 */
export function writeFullOutputs(r: CalibrationResult, report: string, power: string, paths: { outDir: string; statsPath: string }): string[] {
  mkdirSync(paths.outDir, { recursive: true });
  writeFileSync(join(paths.outDir, "r1-calibration.md"), report);
  writeFileSync(join(paths.outDir, "r1-power-table.md"), power);
  if (r.allPass) {
    const file = { profile: r.profile, stats: r.calibrated.stats, allocation: r.calibrated.allocation, reportSha256: sha256Hex(report), magnitudes: r.magnitudes };
    mkdirSync(dirname(paths.statsPath), { recursive: true });
    writeFileSync(paths.statsPath, `${JSON.stringify(file, null, 2)}\n`);
    return [];
  }
  const messages = [`allPass is false: ${paths.statsPath} was not written.`];
  if (existsSync(paths.statsPath)) {
    rmSync(paths.statsPath);
    messages.push(`Removed the stale ${paths.statsPath}; the statistics fall back to their initial values.`);
  }
  return messages;
}

/** Leaf paths whose values differ between two configs. */
function diffPaths(a: unknown, b: unknown, path = ""): { path: string; from: unknown; to: unknown }[] {
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    return keys.flatMap((k) => diffPaths((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], path ? `${path}.${k}` : k));
  }
  return Object.is(a, b) ? [] : [{ path, from: a, to: b }];
}

const fmt = (v: unknown): string => (typeof v === "number" ? String(Number(v.toPrecision(12))) : typeof v === "string" ? v : JSON.stringify(v));
const metricsLine = (r: ScenarioResult): string =>
  Object.entries(r.metrics).map(([k, v]) => `${k}=${typeof v === "number" ? fmt(v) : v}`).join("; ");

function resultTable(rs: readonly ScenarioResult[]): string[] {
  return [
    "| 场景 | 种子 | 重复次数 | 通过 | 指标 |",
    "|---|---:|---:|:---:|---|",
    ...rs.map((r) => `| ${r.id} | ${r.seed} | ${r.reps} | ${r.pass ? "是" : "**否**"} | ${metricsLine(r)} |`),
  ];
}

/**
 * The calibration report. First line is the do-not-claim header, last line `allPass: <bool>`. `notes` (e.g. why the
 * default magnitudes were used) go into the magnitude section.
 */
export function renderCalibrationReport(r: CalibrationResult, notes: readonly string[] = []): string {
  const mag = r.magnitudes;
  const repsRow = Object.entries(REPS[r.profile]).map(([k, v]) => `${k}=${v}`).join("; ");
  const changes = diffPaths(r.initial, r.calibrated);
  const lines: string[] = [
    "工程报告：合成检定，不含任何真实打法结果",
    "",
    "# r1 统计尺子校准报告",
    "",
    `- 档位：${r.profile}（重复次数：${repsRow}）`,
    `- 场景种子：${Object.entries(SEEDS).map(([k, v]) => `${k}=${v}`).join("; ")}；第 i 次重复用 种子 + i。`,
    "- 校准只用合成数据；未读取任何打法结果、验证段或封存段。流程固定：S5 监控 z → S5 观察期 alpha → S1/S2 的 G1 alpha 与 NO_REPLAY alpha → S6 的 halfLifeSignals / shrinkStrength → 全部重跑。",
    SCREEN_REVISION_NOTE,
    ...rulingSection(r),
    "",
    "## 发生器量级",
    "",
    `- signalSd = ${fmt(mag.signalSd)}，sameDayRho = ${fmt(mag.sameDayRho)}，tailDf = ${fmt(mag.tailDf)}`,
    mag.source === "default"
      ? "- 来源：**默认值 BASE_MAGNITUDES（回退值），不是从真实日线估计的。** D 层数据认证后，必须用开发段参考池重新估计量级（`npm run calibrate -- --profile full --store <dir>`）并重新校准；在那之前本报告的校准值只对默认量级成立。"
      : "- 来源：开发段参考池（强势组合按标准参考交易的次日净收益，只用 DEV 角色的信号日）。",
    ...notes.map((n) => `- ${n}`),
    "",
    "## 第 1 步：初值下的全部场景",
    "",
    ...resultTable(r.initialResults),
    "",
    "## 校准步骤",
    "",
    ...(r.steps.length === 0
      ? ["初值下全部场景通过，未做任何调整。"]
      : [
        "| 参数 | 依据场景 | 依次尝试 | 选定 |",
        "|---|---|---|---|",
        ...r.steps.map((s) => `| ${s.parameter} | ${s.scenario} | ${s.tried.map(fmt).join(" → ")} | ${s.chosen === null ? "**无值通过（保持原值）**" : fmt(s.chosen)} |`),
        "",
        "每次尝试的判定指标：",
        "",
        ...r.steps.flatMap((s) => s.tried.map((v, i) => `- ${s.parameter} = ${fmt(v)}：${s.observed[i]}（${s.chosen !== null && i === s.tried.length - 1 ? "通过" : "不过"}）`)),
      ]),
    "",
    "## 初值与校准值的对照",
    "",
    ...(changes.length === 0
      ? ["校准值与初值相同。"]
      : ["| 参数 | 初值 | 校准值 |", "|---|---|---|", ...changes.map((c) => `| ${c.path} | ${fmt(c.from)} | ${fmt(c.to)} |`)]),
    "",
    "## 第 6 步：校准值下重跑全部十二个场景",
    "",
    ...resultTable(r.results),
    "",
    ...(r.allPass ? [] : ["仍有场景不过：按流程停止，不再自动调整，交用户裁决。", ""]),
    `allPass: ${r.allPass}`,
  ];
  return `${lines.join("\n")}\n`;
}
