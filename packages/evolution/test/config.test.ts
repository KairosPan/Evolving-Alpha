import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RISK_POLICIES, RISK_POLICY_PAPER_V0, RiskPolicyError, addendumHash, assertScreensMatchRiskPolicy, e3AddendumInitial, e4AddendumInitial,
  loadEvolutionConfig, riskPolicyOf, testEvolutionConfig, UnsignedAddendumError,
} from "#evolution/config.ts";
import type { E3Addendum } from "#evolution/config.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import { UnsignedRulerError, rulerV1Hash } from "#evaluation/ruler-v1.ts";
import type { RulerV1 } from "#evaluation/ruler-v1.ts";
import { SCREEN_R1_INITIAL } from "#evaluation/screens.ts";
import { StatsConfigError, loadCalibratedOrInitial } from "#evaluation/stats-config.ts";

test("the addendum pins appendix C scan thresholds and the paper risk policy", () => {
  const a = e3AddendumInitial("h");
  assert.deepEqual(a.scans, { activation: { minFilled: 30, pMin: 0.6 }, revival: { lastN: 20, pMin: 0.6 } });
  assert.equal(a.riskPolicyVersion, "risk-paper-v0");
  assert.equal(a.forwardSealedMinDays, 5);
  assert.equal(a.minPriorDaysForObservation, 20);
  assert.notEqual(addendumHash(a), addendumHash({ ...a, forwardSealedMinDays: 6 }));
});

test("a real config refuses an unsigned ruler or addendum", () => {
  const dir = mkdtempSync(join(tmpdir(), "e3cfg-"));
  try {
    const r1 = testEvolutionConfig().ruler, h = rulerV1Hash(r1);
    const w = (name: string, v: unknown) => writeFileSync(join(dir, name), JSON.stringify(v));
    const i = { rulersDir: dir, storeDir: "s", namespace: "n" };
    w("r1.json", r1);
    assert.throws(() => loadEvolutionConfig(i), UnsignedRulerError);
    w("r1.signature.json", { ruler: "r1", rulerHash: h, signedBy: "test-signer", signedOn: "2026-01-01" });
    assert.throws(() => loadEvolutionConfig(i), UnsignedAddendumError);
    const add = e3AddendumInitial(h);
    w("r1-e3.json", add);
    assert.throws(() => loadEvolutionConfig(i), UnsignedAddendumError);
    const wrongParent = h.slice(0, -1) + (h.endsWith("0") ? "1" : "0");
    w("r1-e3.signature.json", { addendumHash: addendumHash(add), parentRulerHash: wrongParent, signedBy: "test-signer" });
    assert.throws(() => loadEvolutionConfig(i), UnsignedAddendumError);
    w("r1-e3.signature.json", { addendumHash: "0".repeat(64), parentRulerHash: h, signedBy: "test-signer" });
    assert.throws(() => loadEvolutionConfig(i), UnsignedAddendumError);
    w("r1-e3.signature.json", { addendumHash: addendumHash(add), parentRulerHash: h, signedBy: "test-signer" });
    assert.throws(() => loadEvolutionConfig(i), UnsignedAddendumError); // r1-e4 missing
    const add4 = e4AddendumInitial(addendumHash(add));
    w("r1-e4.json", add4);
    assert.throws(() => loadEvolutionConfig(i), UnsignedAddendumError);
    w("r1-e4.signature.json", { addendumHash: addendumHash(add4), parentAddendumHash: "0".repeat(64), signedBy: "test-signer" });
    assert.throws(() => loadEvolutionConfig(i), UnsignedAddendumError);
    w("r1-e4.signature.json", { addendumHash: addendumHash(add4), parentAddendumHash: addendumHash(add), signedBy: " " });
    assert.throws(() => loadEvolutionConfig(i), UnsignedAddendumError);
    w("r1-e4.signature.json", { addendumHash: addendumHash(add4), parentAddendumHash: addendumHash(add), signedBy: "test-signer" });
    const cfg = loadEvolutionConfig(i);
    assert.equal(cfg.rulerHash, rulerV1Hash(r1));
    assert.equal(cfg.profile, "base");
    assert.equal(cfg.addendumHash, addendumHash(add));
    assert.equal(cfg.addendum4Hash, addendumHash(add4));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the E4 addendum pins decisions 1, 7, 9, 10 and 11", () => {
  const a = e4AddendumInitial("h");
  assert.deepEqual(a.complexity, { maxActivePlaybooks: 8, maxLeavesPerPlaybook: 10, maxPromptChars: 8000 });
  assert.equal(a.duplicateWindowDays, 120);
  assert.deepEqual(a.llm, { dailyBudgetCny: 10, prices: {} });
  assert.deepEqual(a.proposer, { maxProposals: 5, minDaysBetweenRuns: 3, lossCluster: { minCount: 5, maxMean: -0.02 } });
  assert.notEqual(addendumHash(a), addendumHash({ ...a, duplicateWindowDays: 121 }));
});

test("testEvolutionConfig binds its addendum to its ruler and accepts overrides", () => {
  const c = testEvolutionConfig({ namespace: "x" });
  assert.equal(c.addendum.parentRulerHash, c.rulerHash);
  assert.equal(c.addendum4.parentAddendumHash, c.addendumHash);
  assert.equal(c.namespace, "x");
});

/** Writes r1, r1-e3 and r1-e4 with signatures that cover them (synthetic test signer), so only their contents are judged. */
function writeSignedChain(dir: string, r1: unknown, e3Over: Partial<E3Addendum> = {}): void {
  const w = (name: string, v: unknown) => writeFileSync(join(dir, name), JSON.stringify(v));
  const h = rulerV1Hash(r1 as RulerV1), add = { ...e3AddendumInitial(h), ...e3Over }, add4 = e4AddendumInitial(addendumHash(add));
  w("r1.json", r1);
  w("r1.signature.json", { ruler: "r1", rulerHash: h, signedBy: "test-signer", signedOn: "2026-01-01" });
  w("r1-e3.json", add);
  w("r1-e3.signature.json", { addendumHash: addendumHash(add), parentRulerHash: h, signedBy: "test-signer" });
  w("r1-e4.json", add4);
  w("r1-e4.signature.json", { addendumHash: addendumHash(add4), parentAddendumHash: addendumHash(add), signedBy: "test-signer" });
}

test("spec revision 2026-11-28: the risk policy is looked up by r1-e3's riskPolicyVersion, never defaulted", () => {
  assert.equal(riskPolicyOf("risk-paper-v0"), RISK_POLICY_PAPER_V0);
  assert.deepEqual(Object.keys(RISK_POLICIES), ["risk-paper-v0"]);
  assert.throws(() => riskPolicyOf("risk-paper-v9"), RiskPolicyError);
  assert.throws(() => riskPolicyOf("toString"), RiskPolicyError);
  // The initial ruler, the initial allocation and the calibrated file all agree with the paper policy.
  assert.doesNotThrow(() => assertScreensMatchRiskPolicy(SCREEN_R1_INITIAL, "risk-paper-v0", ALLOCATION_CONFIG_INITIAL));
  const cal = loadCalibratedOrInitial();
  assert.doesNotThrow(() => assertScreensMatchRiskPolicy(cal.stats.screens, "risk-paper-v0", cal.allocation));
  assert.throws(() => assertScreensMatchRiskPolicy(SCREEN_R1_INITIAL, "risk-paper-v0", { shareCap: 0.5 }), /shareCap 0.5 must not exceed/);
  assert.throws(() => assertScreensMatchRiskPolicy({ ...SCREEN_R1_INITIAL, accountMaxDrawdown: 0.05 }, "risk-paper-v0", null), RiskPolicyError);
  assert.throws(() => assertScreensMatchRiskPolicy({ ...SCREEN_R1_INITIAL, playbookWeightCap: 0.4 }, "risk-paper-v0", null), /grossExposureCap/);
});

test("spec revision 2026-11-28: loading refuses r1 screens that disagree with r1-e3's risk policy, an unknown policy, and an r1 without the account fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "e3cfg-screens-"));
  const i = { rulersDir: dir, storeDir: "s", namespace: "n" };
  const base = testEvolutionConfig().ruler;
  const withScreens = (screens: unknown): unknown => ({ ...structuredClone(base), stats: { ...structuredClone(base.stats), screens } });
  try {
    writeSignedChain(dir, base);
    assert.equal(loadEvolutionConfig(i).ruler.stats.screens.playbookWeightCap, 0.075); // consistent chain loads
    writeSignedChain(dir, withScreens({ ...SCREEN_R1_INITIAL, accountTailMin: -0.0091 }));
    assert.throws(() => loadEvolutionConfig(i), (e: unknown) => e instanceof RiskPolicyError && /accountTailMin -0.0091/.test(e.message));
    writeSignedChain(dir, withScreens({ ...SCREEN_R1_INITIAL, accountMaxDrawdown: 0.15 }));
    assert.throws(() => loadEvolutionConfig(i), (e: unknown) => e instanceof RiskPolicyError && /accountMaxDrawdown 0.15/.test(e.message));
    writeSignedChain(dir, base, { riskPolicyVersion: "risk-paper-v9" });
    assert.throws(() => loadEvolutionConfig(i), (e: unknown) => e instanceof RiskPolicyError && /unknown riskPolicyVersion/.test(e.message));
    // A signed r1 written with the retired fields, or without the new ones, is refused (never defaulted).
    const { accountTailMin: _t, accountMaxDrawdown: _d, playbookWeightCap: _w, ...rest } = SCREEN_R1_INITIAL;
    writeSignedChain(dir, withScreens({ ...rest, absCvarMin: -0.03, absMaxDrawdown: 0.15 }));
    assert.throws(() => loadEvolutionConfig(i), (e: unknown) => e instanceof StatsConfigError && /retired field/.test(e.message));
    const { playbookWeightCap: _gone, ...noWeight } = SCREEN_R1_INITIAL;
    writeSignedChain(dir, withScreens(noWeight));
    assert.throws(() => loadEvolutionConfig(i), (e: unknown) => e instanceof StatsConfigError && /playbookWeightCap/.test(e.message));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
