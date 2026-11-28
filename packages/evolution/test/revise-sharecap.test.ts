// Spec revision 2026-11-28 (§8.6, §10.4): a ruler revision may not leave the allocation config in force above the new
// chain's shareCap bound, playbookWeightCap ÷ grossExposureCap. `revise-ruler` refuses it (shareCapInForceProblem) before
// writing anything; the CLI path is in cli-revise-ruler.test.ts. All data here is synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import type { AllocationConfig } from "#evaluation/allocation.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import type { LedgerEvent, LedgerRecord, ScopeDef } from "#ledger/types.ts";
import { testEvolutionConfig } from "#evolution/config.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import { shareCapInForceProblem } from "#evolution/revision.ts";
import { genesisVersion, promoteScope } from "#evolution/versions.ts";

const CFG = testEvolutionConfig();
let seq = 0;
const rec = (e: LedgerEvent): LedgerRecord => ({ ...e, seq: seq++, prevHash: "p", hash: `h${seq}` }) as LedgerRecord;
const allocDef = (c: AllocationConfig): ScopeDef => ({ kind: "allocation_config", configHash: defHashOf("allocation_config", c) });

/** A genesis version with `genesisAlloc` in force, then (optionally) a promotion to `promoted`. */
function ledger(genesisAlloc: AllocationConfig, promoted: AllocationConfig | null = null): LedgerRecord[] {
  const g = genesisVersion({
    scopes: { state_rules: { kind: "state_rules", ruleVersion: stateRulesVersion(STATE_RULES_V1) }, allocation_config: allocDef(genesisAlloc), agent: { kind: "agent", configHash: null } },
    rulerHash: CFG.rulerHash, riskPolicyVersion: CFG.addendum.riskPolicyVersion, effectiveDate: "2027-01-04",
  });
  const out = [
    rec({ type: "DefinitionStored", payload: { defHash: defHashOf("allocation_config", genesisAlloc), kind: "allocation_config", body: genesisAlloc } }),
    rec({ type: "VersionRegistered", payload: g }),
  ];
  if (promoted !== null) {
    out.push(rec({ type: "DefinitionStored", payload: { defHash: defHashOf("allocation_config", promoted), kind: "allocation_config", body: promoted } }));
    out.push(rec({ type: "VersionRegistered", payload: promoteScope(g, "allocation_config", allocDef(promoted), { proposalId: "p-test", effectiveDate: "2027-02-01" }) }));
  }
  return out;
}

/** The test config with a new r1 whose playbookWeightCap is `w` (only the screen field changes). */
const withWeight = (w: number): Pick<EvolutionConfig, "ruler" | "addendum"> => ({
  addendum: CFG.addendum,
  ruler: { ...CFG.ruler, stats: { ...CFG.ruler.stats, screens: { ...CFG.ruler.stats.screens, playbookWeightCap: w } } },
});

test("shareCapInForceProblem: the latest version's allocation shareCap against the new chain's playbookWeightCap ÷ grossExposureCap", () => {
  const initial = ledger(ALLOCATION_CONFIG_INITIAL);
  const defs = (r: LedgerRecord[]) => foldDefinitions(r, CFG.ruler);
  // Initial: 0.33 ≤ 0.10 ÷ 0.30.
  assert.equal(shareCapInForceProblem(initial, defs(initial), CFG), null);
  // A revision to w = 7.5% puts the bound at 0.25: refused, and the message says how to proceed.
  const msg = shareCapInForceProblem(initial, defs(initial), withWeight(0.075));
  assert.ok(msg !== null);
  assert.match(msg, /shareCap 0\.33, above the new r1's playbookWeightCap ÷ grossExposureCap \(0\.075 ÷ 0\.3 = 0\.25/);
  assert.match(msg, /the owner must first lower shareCap through an allocation_config_patch/);
  // Once an allocation_config_patch to 0.25 is promoted (the latest version), the same revision passes.
  const lowered = ledger(ALLOCATION_CONFIG_INITIAL, { ...ALLOCATION_CONFIG_INITIAL, shareCap: 0.25 });
  assert.equal(shareCapInForceProblem(lowered, defs(lowered), withWeight(0.075)), null);
  // A promoted 1/3 (allowed under w = 10%) against a new w of 9.9% (bound 0.33): refused; it is the version in force that counts.
  const third = ledger(ALLOCATION_CONFIG_INITIAL, { ...ALLOCATION_CONFIG_INITIAL, shareCap: 1 / 3 });
  assert.equal(shareCapInForceProblem(third, defs(third), CFG), null);
  assert.match(shareCapInForceProblem(third, defs(third), withWeight(0.099)) ?? "", /allocation_config_patch/);
  assert.equal(shareCapInForceProblem(initial, defs(initial), withWeight(0.099)), null, "0.33 sits within the 0.33 bound (float tolerance)");
});
