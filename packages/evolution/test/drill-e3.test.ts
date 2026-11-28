// E3 completion condition (plan Task 13): the synthetic drill run through stepDay and verifyEvolution.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SEED_E3, dayIndex, drillResult, runDrillE3, runDrillE3Records } from "../sim/drill-e3.ts";
import type { DrillOptions, DrillResult } from "../sim/drill-e3.ts";

function assertBrief(r: DrillResult): void {
  assert.ok(r.activatedOn.good !== null && dayIndex(r.activatedOn.good!) <= 600 + 7 + 60);
  assert.equal(r.activatedOn.null, null);
  assert.ok(r.activatedOn.turn !== null);
  assert.ok(r.rolledBack.includes("turn")
    || (r.offInState.turn !== null && dayIndex(r.offInState.turn!) >= 700 && dayIndex(r.offInState.turn!) <= 700 + 40));
  assert.ok(r.revivedOn.turn !== null && dayIndex(r.revivedOn.turn!) <= 800 + 60);
  assert.equal(r.verifyOk, true);
}

// TODO marker (plan Task 13: a fixed seed is reported, never tuned). History: under the retired full-budget screen
// (cvar5 ≥ −3%, max drawdown ≤ 15% of the day scores) the absolute TAIL screen vetoed every G1 at per-signal sd 6% and
// nothing was activated. Under the account-level screen of the 2026-11-28 spec revision (day scores × playbookWeightCap
// 0.10 against −0.9% / 4.5%) the fixed seed holds every assertion of the brief (good and turn activated on day 620, null
// vetoed VAL_NOT_SIGNIFICANT, turn switched off in state on day 715 and revived on day 812, verify ok). That is one seed
// on the fallback magnitudes; the todo stays until the pre-registered rerun with real magnitudes (revision §8 step 12,
// advisor decision 5). The assertions are unchanged and still run.
test("E3 drill: good is activated, null is not, turn is switched off after reversal and revived after recovery", {
  todo: "fixed seed passes under the account-level screen (fallback magnitudes); kept todo until the pre-registered rerun with real magnitudes (tail-screen revision §8 step 12)",
}, () => {
  const r = runDrillE3(SEED_E3);   // 种子写在 drill-e3.ts 中
  assertBrief(r);
});

/** Two runs write the same ledger (every record hash of the chain) and read the same result. */
function assertDeterministic(options: DrillOptions = {}): DrillResult {
  const a = runDrillE3Records(SEED_E3, options), b = runDrillE3Records(SEED_E3, options);
  assert.ok(a.records.length > 0);
  assert.deepEqual(a.records.map((r) => r.hash), b.records.map((r) => r.hash));
  const ra = drillResult(a.records, a.verifyOk);
  assert.deepEqual(ra, drillResult(b.records, b.verifyOk));
  return ra;
}

test("the drill is deterministic", () => { assertDeterministic(); });

// Test-only: activation, switch-off and revival exercised whatever the absolute tail screen decides on this seed (under
// the retired full-budget screen it vetoed every G1). Relaxing only accountTailMin and accountMaxDrawdown runs those
// paths; the committed thresholds are unchanged.
test("with the account-level absolute tail screen relaxed, the drill deterministically activates, switches off and revives", () => {
  const r = assertDeterministic({ screens: { accountTailMin: -1, accountMaxDrawdown: 1 } });
  assertBrief(r);
  assert.equal(r.offInState.good, null);
  assert.ok(!r.rolledBack.includes("good"));
  assert.equal(r.revivedOn.null, null);
  assert.equal(r.offInState.null, null);
});
