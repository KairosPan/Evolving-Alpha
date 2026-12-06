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
import { buildProposal } from "#evolution/proposals.ts";
import { shareCapInFlightProblems, shareCapInForceProblem } from "#evolution/revision.ts";
import { foldVersions, genesisVersion, promoteScope } from "#evolution/versions.ts";
import type { GateVerdict, Proposal } from "#ledger/types.ts";

const BASE = testEvolutionConfig();
// The message paths need slack between the allocation and the bound, which the initial values (w 7.5%, shareCap 0.25, on the
// bound since the 2026-12-04 w decision) do not leave. They run under a w = 10% ruler with shareCap 0.33 instead.
const CFG: EvolutionConfig = { ...BASE, ruler: { ...BASE.ruler, stats: { ...BASE.ruler.stats, screens: { ...BASE.ruler.stats.screens, playbookWeightCap: 0.10 } } } };
const ALLOC: AllocationConfig = { ...ALLOCATION_CONFIG_INITIAL, shareCap: 0.33 };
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
  const initial = ledger(ALLOC);
  const defs = (r: LedgerRecord[]) => foldDefinitions(r, CFG.ruler);
  // Initial: 0.33 ≤ 0.10 ÷ 0.30.
  assert.equal(shareCapInForceProblem(initial, defs(initial), CFG), null);
  // A revision to w = 7.5% puts the bound at 0.25: refused, and the message says how to proceed.
  const msg = shareCapInForceProblem(initial, defs(initial), withWeight(0.075));
  assert.ok(msg !== null);
  assert.match(msg, /shareCap 0\.33, above the new r1's playbookWeightCap ÷ grossExposureCap \(0\.075 ÷ 0\.3 = 0\.25/);
  assert.match(msg, /the owner must first lower shareCap through an allocation_config_patch/);
  // Once an allocation_config_patch to 0.25 is promoted (the latest version), the same revision passes.
  const lowered = ledger(ALLOC, { ...ALLOC, shareCap: 0.25 });
  assert.equal(shareCapInForceProblem(lowered, defs(lowered), withWeight(0.075)), null);
  // A promoted 1/3 (allowed under w = 10%) against a new w of 9.9% (bound 0.33): refused; it is the version in force that counts.
  const third = ledger(ALLOC, { ...ALLOC, shareCap: 1 / 3 });
  assert.equal(shareCapInForceProblem(third, defs(third), CFG), null);
  assert.match(shareCapInForceProblem(third, defs(third), withWeight(0.099)) ?? "", /allocation_config_patch/);
  assert.equal(shareCapInForceProblem(initial, defs(initial), withWeight(0.099)), null, "0.33 sits within the 0.33 bound (float tolerance)");
});

// ---- review I1: in-flight allocation_config proposals survive a revision ----

const P = { mean: [-1, 1] as [number, number], signalsPerDay: [0, 10] as [number, number], fillRate: [0, 1] as [number, number] };
const verdict = (p: Proposal, gate: GateVerdict["gate"], outcome: GateVerdict["outcome"], date: string): LedgerRecord => rec({
  type: "GateVerdict",
  payload: { proposalId: p.proposalId, gate, date, outcome, reasons: [], stats: {}, alphaUsed: null, trialIndex: gate === "G1" ? 1 : null, prediction: gate === "G1" && outcome === "PASS" ? P : null },
});

/** An allocation_config_patch of the version in force, submitted and passed through G0 (and G1 on its replay lane): in G2. */
function inG2(records: LedgerRecord[], config: Partial<AllocationConfig>): Proposal {
  const p = buildProposal({ scope: "allocation_config", operator: "allocation_config_patch", diff: { config }, hypothesis: { text: "h", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] } },
    { source: "LLM", submittedOn: "2027-01-11", version: foldVersions(records).current(), defs: foldDefinitions(records, CFG.ruler), ruler: CFG.ruler, stats: CFG.ruler.stats });
  records.push(rec({ type: "ProposalSubmitted", payload: { proposal: p } }), verdict(p, "G0", "PASS", "2027-01-11"));
  if (p.channel === "WITH_REPLAY") records.push(verdict(p, "G1", "PASS", "2027-01-12"));
  return p;
}

/** `p` (in G2) promoted effective 2027-02-01 and now in OBSERVATION; its config stored at promotion. */
function promote(records: LedgerRecord[], p: Proposal, body: AllocationConfig): void {
  assert.ok(p.newDef.kind === "allocation_config");
  const cur = foldVersions(records).current(), v = promoteScope(cur, "allocation_config", p.newDef, { proposalId: p.proposalId, effectiveDate: "2027-02-01" });
  records.push(verdict(p, "G2", "PROMOTE", "2027-01-29"),
    rec({ type: "DefinitionStored", payload: { defHash: defHashOf("allocation_config", body), kind: "allocation_config", body } }),
    rec({ type: "VersionRegistered", payload: v }),
    rec({ type: "Promotion", payload: { proposalId: p.proposalId, scope: "allocation_config", fromVersionId: cur.versionId, toVersionId: v.versionId, effectiveDate: "2027-02-01" } }));
}

test("review I1: an allocation_config proposal in G1/G2 whose shareCap is above the new bound refuses the revision; within it, it does not", () => {
  const records = ledger(ALLOC);
  const p = inG2(records, { shareCap: 1 / 3 }); // passed G0 under w = 10% (bound 1/3)
  const defs = foldDefinitions(records, CFG.ruler);
  assert.equal(shareCapInForceProblem(records, defs, withWeight(0.099)), null, "the config in force (0.33) meets the new bound 0.33");
  const problems = shareCapInFlightProblems(records, defs, withWeight(0.099));
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, new RegExp(`allocation_config proposal ${p.proposalId} is in G2 with shareCap 0\\.333\\d*, above the new bound 0\\.3`));
  assert.match(problems[0]!, /wait for it to finish, or withdraw it, then revise/);
  // Controls: the same proposal under an unchanged weight cap, and a proposal within the new bound.
  assert.deepEqual(shareCapInFlightProblems(records, defs, CFG), []);
  const within = ledger(ALLOC);
  inG2(within, { shareCap: 0.3 });
  assert.deepEqual(shareCapInFlightProblems(within, foldDefinitions(within, CFG.ruler), withWeight(0.099)), []);
  // Once it is finished (G2 REJECT), nothing remains in flight.
  records.push(verdict(p, "G2", "REJECT", "2027-01-29"));
  assert.deepEqual(shareCapInFlightProblems(records, foldDefinitions(records, CFG.ruler), withWeight(0.099)), []);
  // A proposal still waiting for its G1 counts the same way.
  const g1 = ledger(ALLOC);
  const q = buildProposal({ scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { shareCap: 1 / 3 } }, hypothesis: { text: "h", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] } },
    { source: "LLM", submittedOn: "2027-01-11", version: foldVersions(g1).current(), defs: foldDefinitions(g1, CFG.ruler), ruler: CFG.ruler, stats: CFG.ruler.stats });
  assert.equal(q.channel, "WITH_REPLAY");
  g1.push(rec({ type: "ProposalSubmitted", payload: { proposal: q } }), verdict(q, "G0", "PASS", "2027-01-11"));
  assert.match(shareCapInFlightProblems(g1, foldDefinitions(g1, CFG.ruler), withWeight(0.099)).join(), new RegExp(`${q.proposalId} is in G1 with shareCap`));
});

test("review I1: an allocation_config proposal in OBSERVATION whose rollback would restore a shareCap above the new bound refuses the revision", () => {
  // In force at genesis: 1/3 (allowed under w = 10%). A patch lowering it to 0.25 is promoted and observed.
  const third = { ...ALLOC, shareCap: 1 / 3 }, lowered = { ...third, shareCap: 0.25 };
  const records = ledger(third);
  const p = inG2(records, { shareCap: 0.25 });
  promote(records, p, lowered);
  const defs = foldDefinitions(records, CFG.ruler);
  // w = 7.5%: bound 0.25. The config in force (0.25) meets it; the rollback target (1/3) does not.
  assert.equal(shareCapInForceProblem(records, defs, withWeight(0.075)), null);
  const problems = shareCapInFlightProblems(records, defs, withWeight(0.075));
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, new RegExp(`allocation_config proposal ${p.proposalId} is in OBSERVATION and its rollback would restore shareCap 0\\.333\\d*, above the new bound 0\\.25`));
  assert.match(problems[0]!, /wait for it to finish, or withdraw it, then revise/);
  // Control: once its observation has PASSED the proposal is done and the revision may proceed.
  records.push(verdict(p, "OBSERVATION", "PASSED", "2027-03-01"));
  assert.deepEqual(shareCapInFlightProblems(records, foldDefinitions(records, CFG.ruler), withWeight(0.075)), []);
});
