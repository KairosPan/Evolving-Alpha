import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addendumHash, e3AddendumInitial, e4AddendumInitial, loadEvolutionConfig, testEvolutionConfig, UnsignedAddendumError } from "#evolution/config.ts";
import { UnsignedRulerError, rulerV1Hash } from "#evaluation/ruler-v1.ts";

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
