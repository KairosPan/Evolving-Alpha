import { test } from "node:test";
import assert from "node:assert/strict";
import { RULER_R0_DRAFT, rulerHash } from "#evaluation/ruler.ts";

test("r0-draft pins the E0 values from appendix C and this plan", () => {
  assert.equal(RULER_R0_DRAFT.id, "r0-draft");
  assert.equal(RULER_R0_DRAFT.slotsPerPlaybook, 2);
  assert.deepEqual(RULER_R0_DRAFT.slippageBps, { base: 30, conservative: 60, extreme: 120 });
  assert.equal(RULER_R0_DRAFT.orderNotionalCny, 12_500);
  assert.equal(RULER_R0_DRAFT.maxHoldDays, 10);
  assert.equal(RULER_R0_DRAFT.referenceHoldDays, 1);
  assert.equal(RULER_R0_DRAFT.incompleteDayMaxRatio, 0.1);
  assert.deepEqual(RULER_R0_DRAFT.split, {
    historyStart: "2024-01-02", historyEnd: "2026-11-27", devFraction: 0.6, valFraction: 0.25,
    embargoTradingDays: 10, sealedWeekSalt: "lunhui-r0", sealedWeekShare: 0.25,
  });
  assert.deepEqual(RULER_R0_DRAFT.bootstrap, { blockLength: 5, resamples: 10_000, seed: 20261127 });
  assert.equal(RULER_R0_DRAFT.costTableId, "cn-a-2015-08");
});
test("rulerHash is stable and sensitive to every field", () => {
  assert.equal(rulerHash(RULER_R0_DRAFT), rulerHash(structuredClone(RULER_R0_DRAFT)));
  const changed = structuredClone(RULER_R0_DRAFT);
  changed.split.embargoTradingDays = 11;
  assert.notEqual(rulerHash(changed), rulerHash(RULER_R0_DRAFT));
});
test("r0-draft cannot be mutated", () => {
  assert.throws(() => { (RULER_R0_DRAFT.split as { devFraction: number }).devFraction = 0.5; }, TypeError);
});
