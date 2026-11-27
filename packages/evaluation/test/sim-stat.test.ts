import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCalibratedOrInitial, STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import { FALSE_PROMOTIONS_PER_QUARTER_MAX, MONITOR_FALSE_TRIGGER_PER_ARMED_DAY_MAX, SCOPES_PER_QUARTER } from "../sim/criteria.ts";
import type { Calibratable, ScenarioResult } from "../sim/criteria.ts";
import { s1AA, s2BatchNull, s3Power, s4ForcedNegative, s5MonitorsNull, s6CellFlip, s10Shrink, s11Missing } from "../sim/scenarios-stat.ts";

const L = loadCalibratedOrInitial();
const C: Calibratable = { stats: L.stats, allocation: L.allocation };
// 决定 6、7：S5 初值下预计不过（quick 档实测：三类滚动监控 ≈ 0.0046–0.0048、观察期 ≈ 0.0126 次/武装日，上限 0.002）。
// S6：初值下不过（quick 档实测：成功率 0.65，翻负后 40 个信号内关闭 0.70，翻正后重开 0.94；中位关闭用时 32 个信号），
// 由 Task 11 第 5 步校准 halfLifeSignals / shrinkStrength。
const INITIAL_FAILS = new Set(["S5", "S6"]);
// Each scenario runs once; passing scenarios run a second time to check determinism. S3's result is reused below.
const results = new Map<string, ScenarioResult>();
for (const [name, run] of [["S1", s1AA], ["S2", s2BatchNull], ["S3", s3Power], ["S4", s4ForcedNegative], ["S5", s5MonitorsNull],
  ["S6", s6CellFlip], ["S10", s10Shrink], ["S11", s11Missing]] as const) {
  const todo = !L.calibrated && INITIAL_FAILS.has(name) ? "awaiting Task 11 calibration" : false;
  test(`${name} passes on the quick profile with fixed seeds`, { todo }, () => {
    const r = run(C, "quick");
    results.set(name, r);
    assert.equal(r.pass, true, JSON.stringify(r.metrics));
    assert.deepEqual(run(C, "quick"), r); // 同种子同结果
  });
}

test("S3 power table has one row per mode, effect and frequency", () => {
  const r = (results.get("S3") ?? s3Power(C, "quick")) as ReturnType<typeof s3Power>;
  assert.equal(r.table.length, 2 * 4 * 3);
});

test("S2 and S5 pass thresholds are pinned to the ruler targets", () => {
  assert.equal(FALSE_PROMOTIONS_PER_QUARTER_MAX, 0.5);
  assert.equal(MONITOR_FALSE_TRIGGER_PER_ARMED_DAY_MAX, 1 / 500);
  assert.equal(SCOPES_PER_QUARTER, 12);
  assert.equal(STATS_R1_INITIAL.targets.falsePromotionsPerQuarterMax, FALSE_PROMOTIONS_PER_QUARTER_MAX);
  assert.equal(STATS_R1_INITIAL.targets.monitorFalseTriggerPerArmedDayMax, MONITOR_FALSE_TRIGGER_PER_ARMED_DAY_MAX);
  // A config that loosens its own targets or concurrency does not loosen the scenarios' limits.
  const loose: Calibratable = { stats: { ...C.stats, targets: { falsePromotionsPerQuarterMax: 99, monitorFalseTriggerPerArmedDayMax: 1 },
    concurrency: { local: 1, global: 1 } }, allocation: C.allocation };
  const s2 = s2BatchNull(loose, "quick");
  assert.equal(s2.metrics.limit, FALSE_PROMOTIONS_PER_QUARTER_MAX);
  assert.equal(s2.metrics.expectedFalsePerQuarter, results.get("S2")?.metrics.expectedFalsePerQuarter ?? s2.metrics.expectedFalsePerQuarter);
  assert.equal(s5MonitorsNull(loose, "quick").metrics.limit, MONITOR_FALSE_TRIGGER_PER_ARMED_DAY_MAX);
});

test("STATS_R1_INITIAL carries the appendix C values and is deeply frozen", () => {
  const s = STATS_R1_INITIAL;
  assert.equal(s.nwLag, 4);
  assert.deepEqual(s.rollbackAlarm, { count: 3, windowDays: 60 });
  assert.deepEqual(s.incompleteAlarm, { window: 20, maxRatio: 0.1 });
  assert.equal(s.divergence, null);
  assert.deepEqual(s.trials, { quarterlyBudget: 8, cooldownDays: 20, multiplicity: "HOLM_FIRST_STEP" });
  assert.deepEqual(s.concurrency, { local: 12, global: 1 });
  assert.deepEqual(s.targets, { falsePromotionsPerQuarterMax: 0.5, monitorFalseTriggerPerArmedDayMax: 1 / 500 });
  assert.equal(s.monitor.z, 1.6448536269514722);
  assert.equal(s.g2NoReplay.maxDays, 120);
  assert.ok(Object.isFrozen(s) && Object.isFrozen(s.g1) && Object.isFrozen(s.trials));
  assert.throws(() => { (s.g1 as { alpha: number }).alpha = 1; });
});

test("loadCalibratedOrInitial falls back to the initial values and reads a calibrated file", () => {
  const dir = mkdtempSync(join(tmpdir(), "r1-stats-"));
  const missing = loadCalibratedOrInitial(join(dir, "absent.json"));
  assert.equal(missing.calibrated, false);
  assert.deepEqual(missing.stats, STATS_R1_INITIAL);
  assert.deepEqual(missing.allocation, ALLOCATION_CONFIG_INITIAL);
  const stats = { ...STATS_R1_INITIAL, monitor: { ...STATS_R1_INITIAL.monitor, z: 3.09 } };
  const allocation = { ...ALLOCATION_CONFIG_INITIAL, halfLifeSignals: 30 };
  const file = join(dir, "r1-stats.json");
  writeFileSync(file, JSON.stringify({ profile: "full", stats, allocation, reportSha256: "x" }));
  const read = loadCalibratedOrInitial(file);
  assert.equal(read.calibrated, true);
  assert.equal(read.stats.monitor.z, 3.09);
  assert.equal(read.allocation.halfLifeSignals, 30);
  writeFileSync(file, JSON.stringify({ profile: "full", stats }));
  assert.throws(() => loadCalibratedOrInitial(file), /allocation/);
  for (const targets of [{ ...stats.targets, falsePromotionsPerQuarterMax: 1 }, { ...stats.targets, monitorFalseTriggerPerArmedDayMax: 0.01 }, undefined]) {
    writeFileSync(file, JSON.stringify({ profile: "full", stats: { ...stats, targets }, allocation, reportSha256: "x" }));
    assert.throws(() => loadCalibratedOrInitial(file), /targets/);
  }
});
