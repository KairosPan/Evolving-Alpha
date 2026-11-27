import { test } from "node:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "#data/hash.ts";
import assert from "node:assert/strict";
import { buildSplit } from "#data/split.ts";
import { storeFromBars } from "#data/store.ts";
import type { SplitConfig } from "#evaluation/ruler.ts";
import { calibrate, gridSearch, renderCalibrationReport, writeFullOutputs } from "../sim/calibrate.ts";
import type { CalibrationResult } from "../sim/calibrate.ts";
import { BASE_MAGNITUDES } from "../sim/criteria.ts";
import { estimateMagnitudes } from "../sim/estimate.ts";
import { renderPowerTable } from "../sim/power.ts";
import { s3Power } from "../sim/scenarios-stat.ts";
import { synthStore } from "../sim/store-gen.ts";
import { runInWorker } from "./calibrate-worker.ts";

test("grid search takes the first passing value in the declared order", () => {
  assert.equal(gridSearch([1.645, 1.96, 2.326], (z) => z > 1.9, "first"), 1.96);
  assert.equal(gridSearch([0.1, 0.08, 0.06], (a) => a < 0.05, "first"), null);
  assert.equal(gridSearch([1, 2, 3, 4], (x) => x < 4, "last"), 3);
  assert.equal(gridSearch([], () => true, "first"), null);
});

// The quick calibration takes most of a minute; the second, independent run (determinism) happens in a worker thread
// concurrently with this one, and the result is shared by the tests below.
const DEFAULT = { ...BASE_MAGNITUDES, source: "default" as const };
let quick: Promise<[CalibrationResult, CalibrationResult]> | null = null;
const quickPair = () => (quick ??= (async () => {
  const other = runInWorker("quick", DEFAULT);
  const a = calibrate("quick", DEFAULT);
  return [a, await other];
})());

test("calibration is deterministic and records every step", async () => {
  const [a, b] = await quickPair();
  assert.deepEqual(a, b);
  assert.ok(a.steps.length > 0);
  assert.ok(a.steps.every((s) => s.tried.length > 0));
  assert.equal(a.results.length, 12);
  assert.equal(a.initialResults.length, 12);
  assert.deepEqual(a.results.map((r) => r.id), ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "S10", "S11", "S12"]);
  // The procedure only moves parameters through its grids; everything else is the initial value.
  assert.deepEqual({ ...a.calibrated.stats, monitor: a.initial.stats.monitor, observation: a.initial.stats.observation, g1: a.initial.stats.g1, g2NoReplay: a.initial.stats.g2NoReplay },
    a.initial.stats);
  assert.deepEqual({ ...a.calibrated.allocation, halfLifeSignals: a.initial.allocation.halfLifeSignals, shrinkStrength: a.initial.allocation.shrinkStrength },
    a.initial.allocation);
  assert.equal(a.allPass, a.results.every((r) => r.pass));
});

test("reports render the power table and the do-not-claim header", async () => {
  const [r] = await quickPair();
  const report = renderCalibrationReport(r);
  assert.match(report, /^工程报告：合成检定，不含任何真实打法结果\n/);
  assert.match(report, new RegExp(`\nallPass: ${r.allPass}\n?$`));
  assert.match(report, /BASE_MAGNITUDES/);
  for (const s of r.steps) assert.ok(report.includes(s.parameter));
  assert.match(renderPowerTable(s3Power(r.calibrated, "quick").table), /\| 模式 \| 每笔效应 \| 每日差异信号 \| 晋级概率 \| 中位用时 \|/);
});

test("magnitudes are estimated from DEV reference-pool returns only", () => {
  const base = synthStore({ days: 160, startDate: "2031-01-01", stocks: 60, dailySd: 0.03, limitUpProb: 0.08, oneWordStreaks: [], seed: 7 });
  const other = synthStore({ days: 160, startDate: "2031-01-01", stocks: 60, dailySd: 0.05, limitUpProb: 0.2, oneWordStreaks: [], seed: 99 });
  const days = base.tradingDays;
  const cfg: SplitConfig = {
    historyStart: days[0]!, historyEnd: days[days.length - 1]!, devFraction: 0.6, valFraction: 0.25,
    embargoTradingDays: 5, sealedWeekSalt: "t", sealedWeekShare: 0.25,
  };
  const split = buildSplit(days, cfg);
  const firstHidden = days.find((d) => split.roleOf(d) !== "DEV")!;
  assert.equal(days.indexOf(firstHidden), 96); // only the first 60% is DEV
  const est = estimateMagnitudes(base.store, split);
  assert.ok(est.days > 50 && est.signalSd > 0 && est.sameDayRho >= 0 && est.sameDayRho < 1, JSON.stringify(est));
  assert.ok(Number.isInteger(est.tailDf) && est.tailDf >= 3 && est.tailDf <= 30);
  // Rewrite every embargo / VAL / SEALED bar: the estimate does not move.
  const swapped = [...base.bars.filter((b) => b.date < firstHidden), ...other.bars.filter((b) => b.date >= firstHidden)];
  assert.deepEqual(estimateMagnitudes(storeFromBars(swapped, base.securities, days), split), est);
  // Rewriting DEV bars does move it (the estimator is not blind).
  const devSwapped = [...other.bars.filter((b) => b.date < firstHidden), ...base.bars.filter((b) => b.date >= firstHidden)];
  assert.notDeepEqual(estimateMagnitudes(storeFromBars(devSwapped, base.securities, days), split), est);
});

test("a full run writes r1-stats.json only when every scenario passes, and removes a stale one otherwise", async () => {
  const [r] = await quickPair();
  const dir = mkdtempSync(join(tmpdir(), "calib-out-"));
  const statsPath = join(dir, "rulers", "r1-stats.json");
  const full = { ...r, profile: "full" as const };
  const passing = writeFullOutputs({ ...full, allPass: true }, "report\nallPass: true\n", "power", { outDir: dir, statsPath });
  const written = JSON.parse(readFileSync(statsPath, "utf8"));
  assert.equal(written.profile, "full");
  assert.equal(written.reportSha256, sha256Hex("report\nallPass: true\n"));
  assert.equal(readFileSync(join(dir, "r1-calibration.md"), "utf8"), "report\nallPass: true\n");
  assert.deepEqual(passing, []);
  const failing = writeFullOutputs({ ...full, allPass: false }, "report\nallPass: false\n", "power", { outDir: dir, statsPath });
  assert.equal(existsSync(statsPath), false);
  assert.match(failing.join("\n"), /Removed the stale/);
  assert.match(writeFullOutputs({ ...full, allPass: false }, "r", "p", { outDir: dir, statsPath }).join("\n"), /not written/);
});
