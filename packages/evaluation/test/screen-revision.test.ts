// Spec revision 2026-11-28 (docs/superpowers/specs/2026-11-28-tail-screen-revision.md): the account-level screen fields
// are carried by every stats config, r1 candidate and signed r1, and never defaulted; the retired fields are refused.
// All data here is synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "#data/hash.ts";
import { splitHash } from "#data/split.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { RulerFreezeError, buildR1Candidate, loadSignedRuler, rulerV1Hash } from "#evaluation/ruler-v1.ts";
import { SCREEN_R1_INITIAL } from "#evaluation/screens.ts";
import { STATS_R1_INITIAL, StatsConfigError, loadCalibratedOrInitial, statsConfigProblem, withStatsDefaults } from "#evaluation/stats-config.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";

const { accountTailMin: _t, accountMaxDrawdown: _d, playbookWeightCap: _w, ...KEPT } = SCREEN_R1_INITIAL;
/** The screens block of a stats file written before the revision. */
const RETIRED = { ...KEPT, absCvarMin: -0.03, absMaxDrawdown: 0.15 };
const statsWith = (screens: unknown): StatsConfig => ({ ...structuredClone(STATS_R1_INITIAL), screens } as unknown as StatsConfig);

test("the initial stats and the committed r1-stats.json carry the account-level screen fields", () => {
  assert.deepEqual(
    [STATS_R1_INITIAL.screens.accountTailMin, STATS_R1_INITIAL.screens.accountMaxDrawdown, STATS_R1_INITIAL.screens.playbookWeightCap], [-0.009, 0.045, 0.075]);
  const cal = loadCalibratedOrInitial();
  assert.equal(cal.calibrated, true);
  assert.deepEqual(cal.stats.screens, SCREEN_R1_INITIAL, "calibration does not move the screens");
  assert.equal(cal.allocation.shareCap, 0.25);
  assert.equal(ALLOCATION_CONFIG_INITIAL.shareCap, 0.25);
});

test("statsConfigProblem names a missing account field and a retired one; withStatsDefaults never fills them", () => {
  assert.equal(statsConfigProblem(STATS_R1_INITIAL), null);
  assert.match(statsConfigProblem(statsWith(RETIRED))!, /retired field\(s\) absCvarMin, absMaxDrawdown/);
  for (const k of ["accountTailMin", "accountMaxDrawdown", "playbookWeightCap"] as const) {
    const { [k]: _gone, ...screens } = SCREEN_R1_INITIAL;
    assert.match(statsConfigProblem(statsWith(screens))!, new RegExp(`missing or non-finite ${k}`), k);
    assert.equal(k in withStatsDefaults(statsWith(screens)).screens, false, `${k} is not defaulted`);
  }
  assert.match(statsConfigProblem(statsWith(undefined))!, /screens: expected an object/);
});

test("loadCalibratedOrInitial refuses a stats file without the account fields or with the retired ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "r1-stats-screens-"));
  try {
    const file = join(dir, "r1-stats.json"), report = join(dir, "r1-calibration.md");
    writeFileSync(report, "工程报告\nallPass: true\n");
    const write = (stats: StatsConfig) =>
      writeFileSync(file, JSON.stringify({ profile: "full", stats, allocation: ALLOCATION_CONFIG_INITIAL, reportSha256: sha256Hex(readFileSync(report)) }));
    write(statsWith(RETIRED));
    assert.throws(() => loadCalibratedOrInitial(file, report), (e: unknown) => e instanceof StatsConfigError && /retired field/.test(e.message));
    write(statsWith(KEPT));
    assert.throws(() => loadCalibratedOrInitial(file, report), (e: unknown) => e instanceof StatsConfigError && /never defaulted/.test(e.message));
    write(statsWith({ ...SCREEN_R1_INITIAL, playbookWeightCap: 0 }));
    assert.throws(() => loadCalibratedOrInitial(file, report), (e: unknown) => e instanceof StatsConfigError && /playbookWeightCap/.test(e.message));
    write(structuredClone(STATS_R1_INITIAL) as StatsConfig);
    assert.equal(loadCalibratedOrInitial(file, report).stats.screens.playbookWeightCap, 0.075);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an r1 candidate and a signed r1 without the account fields are refused", () => {
  const cert = { certified: true, split_hash: splitHash(RULER_R0_DRAFT.split) };
  for (const screens of [RETIRED, KEPT]) {
    assert.throws(() => buildR1Candidate({ base: RULER_R0_DRAFT, stats: statsWith(screens), certification: cert, calibrationReport: "r" }),
      (e: unknown) => e instanceof RulerFreezeError && /screens/.test(e.message));
  }
  const good = buildR1Candidate({ base: RULER_R0_DRAFT, stats: STATS_R1_INITIAL, certification: cert, calibrationReport: "r" });
  assert.deepEqual(good.stats.screens, SCREEN_R1_INITIAL);
  // A ruler file signed by its hash but carrying the retired fields: the signature checks, the screens do not.
  const dir = mkdtempSync(join(tmpdir(), "r1-signed-screens-"));
  try {
    const old = { ...structuredClone(good), stats: { ...structuredClone(good.stats), screens: RETIRED } };
    writeFileSync(join(dir, "r1.json"), JSON.stringify(old));
    writeFileSync(join(dir, "r1.signature.json"), JSON.stringify({ ruler: "r1", rulerHash: rulerV1Hash(old as never), signedBy: "test-signer" }));
    assert.throws(() => loadSignedRuler(dir, "r1"), (e: unknown) => e instanceof StatsConfigError && /retired field/.test(e.message));
    writeFileSync(join(dir, "r1.json"), JSON.stringify(good));
    writeFileSync(join(dir, "r1.signature.json"), JSON.stringify({ ruler: "r1", rulerHash: rulerV1Hash(good), signedBy: "test-signer" }));
    assert.equal(loadSignedRuler(dir, "r1").stats.screens.accountMaxDrawdown, 0.045);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
