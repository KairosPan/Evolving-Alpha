// Final review I6 and the config-validation minor: G1's minimum validation days, the prediction z and the weekly report's
// bootstrap live in the signed StatsConfig (defaults equal to the earlier constants); values that would hang are refused.
// All data here is synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "#data/hash.ts";
import { G1_INITIAL, g1Decide } from "#evaluation/decide.ts";
import type { G1Input, Pair } from "#evaluation/decide.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import {
  STATS_R1_INITIAL, StatsConfigError, bootstrapProblem, loadCalibratedOrInitial, statsConfigProblem, withStatsDefaults,
} from "#evaluation/stats-config.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";

const days = (n: number): string[] => {
  const out: string[] = [];
  for (let t = Date.parse("2026-01-05T00:00:00Z"); out.length < n; t += 86_400_000) if (new Date(t).getUTCDay() % 6 !== 0) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
};
const ds = (xs: number[]): DailyScore[] => days(xs.length).map((date, i) => ({ date, score: xs[i]!, complete: true }));
const X = [0.01, -0.02, 0.03, 0, 0.02, -0.01, 0.015, 0.005, -0.005, 0.01, 0.012, 0.004];

test("the committed r1-stats.json still loads (its report binding holds) and gets the post-calibration defaults", () => {
  const cal = loadCalibratedOrInitial();
  assert.equal(cal.calibrated, true);
  assert.equal(cal.stats.g1.minValDays, 10);
  assert.equal(cal.stats.g1.predictionZ, 1.96);
  assert.deepEqual(cal.stats.report, { blockLength: 5, resamples: 2000, seed: 20_270_101 });
  assert.equal(cal.stats.g1.alpha, 0.05, "calibrated values are kept"); // 2026-12-04 real-magnitude calibration with screens
  assert.equal(STATS_R1_INITIAL.g1.minValDays, 10);
  // withStatsDefaults keeps a value already present.
  const own = withStatsDefaults({ ...STATS_R1_INITIAL, g1: { ...STATS_R1_INITIAL.g1, minValDays: 15 } });
  assert.equal(own.g1.minValDays, 15);
});

test("g1Decide reads minValDays and predictionZ from the signed G1 config", () => {
  const good: Pair = { challenger: ds(X.map((x) => x + 0.005)), incumbent: ds(X.map(() => 0)) };
  const input: G1Input = { val: good, valConservative: good, sealed: [good], trialIndex: 1, neighborMeans: [], byState: [], screens: { pass: true },
    valCounts: { days: 12, signals: 24, filled: 18, unfillable: 6 } };
  const base = g1Decide(input, G1_INITIAL);
  assert.equal(base.verdict, "PASS");
  assert.deepEqual(g1Decide(input, { ...G1_INITIAL, minValDays: 13 }).reasons, ["VAL_TOO_SHORT"]);
  const narrow = g1Decide(input, { ...G1_INITIAL, predictionZ: 1 }).prediction!, wide = base.prediction!;
  assert.ok(narrow.mean[1] - narrow.mean[0] < wide.mean[1] - wide.mean[0]);
  // Without the fields (a pre-I6 config) the earlier constants apply.
  const { minValDays: _a, predictionZ: _b, ...legacy } = G1_INITIAL;
  assert.deepEqual(g1Decide(input, legacy), base);
});

test("config validation: intervals, block lengths and windows of zero or below are refused at load", () => {
  assert.equal(statsConfigProblem(STATS_R1_INITIAL), null);
  assert.equal(statsConfigProblem(loadCalibratedOrInitial().stats), null);
  const bad = (f: (s: StatsConfig) => void): string | null => {
    const s = structuredClone(STATS_R1_INITIAL) as StatsConfig;
    f(s);
    return statsConfigProblem(s);
  };
  assert.match(bad((s) => { s.g2WithReplay.checkInterval = 0; }) ?? "", /g2WithReplay\.checkInterval/);
  assert.match(bad((s) => { s.g2NoReplay.checkInterval = -5; }) ?? "", /g2NoReplay\.checkInterval/);
  assert.match(bad((s) => { s.observation.checkInterval = 0; }) ?? "", /observation\.checkInterval/);
  assert.match(bad((s) => { s.report = { blockLength: 0, resamples: 2000, seed: 1 }; }) ?? "", /report\.blockLength/);
  assert.match(bad((s) => { s.monitor.window = 0; }) ?? "", /monitor\.window/);
  assert.match(bad((s) => { s.g1.minValDays = 0; }) ?? "", /g1\.minValDays/);
  assert.match(bad((s) => { s.g2WithReplay.maxDays = 5; }) ?? "", /g2WithReplay\.maxDays/);
  assert.notEqual(bootstrapProblem({ blockLength: 0, resamples: 10_000 }), null);
  assert.notEqual(bootstrapProblem({ blockLength: 5, resamples: 0 }), null);
  assert.equal(bootstrapProblem({ blockLength: 5, resamples: 10_000 }), null);

  const dir = mkdtempSync(join(tmpdir(), "r1-stats-i6-"));
  const file = join(dir, "r1-stats.json"), report = join(dir, "r1-calibration.md");
  writeFileSync(report, "工程报告\nallPass: true\n");
  const stats = structuredClone(STATS_R1_INITIAL) as StatsConfig;
  stats.observation.checkInterval = 0;
  writeFileSync(file, JSON.stringify({ profile: "full", stats, allocation: ALLOCATION_CONFIG_INITIAL, reportSha256: sha256Hex(readFileSync(report)) }));
  assert.throws(() => loadCalibratedOrInitial(file, report), StatsConfigError);
});
