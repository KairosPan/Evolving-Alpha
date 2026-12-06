// E4 Task 13 carried requirements on the daily runner: the scans run in stepDay in their fixed order, REVIVAL_NOT_EXPRESSIBLE
// is written once, and a replaced definition keeps shadow-emitting after its proposal is DONE (decision 13) so the revival
// scan can bring it back on evidence gathered after the replacement. All data is synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { IsoDate } from "#data/types.ts";
import type { Prediction } from "#evaluation/decide.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import type { GateVerdict, LedgerEvent, LedgerRecord, Proposal } from "#ledger/types.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { emitDay } from "#replay/driver.ts";
import { toSignalSource } from "#replay/playbook-source.ts";
import { addendumHash, e4AddendumInitial, testEvolutionConfig } from "#evolution/config.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { foldDefinitions } from "#evolution/definitions.ts";
import { foldInFlight } from "#evolution/gates.ts";
import { buildProposal } from "#evolution/proposals.ts";
import { PROPOSER_TRIGGERED, ingestDrafts, scriptedPort } from "#evolution/proposer.ts";
import type { ProposerInput, Recording } from "#evolution/proposer.ts";
import { pinStore } from "#evolution/runner-ports.ts";
import { REVIVAL_NOT_EXPRESSIBLE, revivalScan } from "#evolution/scans.ts";
import { genesisEvents, monthOrdinal, promotedDefinition, stepDay } from "#evolution/step-day.ts";
import { foldVersions, promoteScope } from "#evolution/versions.ts";
import { BATCH, EMPTY_LOCAL_REPLAY, FORWARD, GENESIS, appendTo, makePorts, storeUpTo } from "./runner-fixture.ts";

const BASE_CFG = testEvolutionConfig();
/** Test-only revival thresholds: the fixture has a handful of signals, far fewer than the signed lastN 20. */
const CFG: EvolutionConfig = (() => {
  const addendum = { ...BASE_CFG.addendum, scans: { ...BASE_CFG.addendum.scans, revival: { lastN: 2, pMin: 0.5 } } };
  const addendum4 = e4AddendumInitial(addendumHash(addendum));
  return { ...BASE_CFG, addendum, addendumHash: addendumHash(addendum), addendum4, addendum4Hash: addendumHash(addendum4) };
})();
const SCOPE = "playbook:R05-D-a";
const P: Prediction = { mean: [-1, 1], signalsPerDay: [0, 10], fillRate: [0, 1] };
const reg = buildRegistry(BATCH);
const lock = makeLock(reg, stateRulesVersion(STATE_RULES_V1), "t", GENESIS);

/** The fixture's ports, a local G1 that vetoes (nothing here is about G1) and the store's signals for G0 testability. */
const ports = (D: IsoDate) => {
  const store = pinStore(storeUpTo(D), D);
  return makePorts(CFG, D, {
    replay: EMPTY_LOCAL_REPLAY,
    visibleSignals: (def, days) => days.flatMap((t) => emitDay({ store, ruler: CFG.ruler, sources: [toSignalSource(def)], date: t, tag: { state: "UNKNOWN", ruleVersion: "none" }, env: "replay" }).signals),
  });
};

function genesis(): LedgerRecord[] {
  const records: LedgerRecord[] = [];
  appendTo(records, genesisEvents({
    registry: reg, lock, config: CFG, effectiveDate: GENESIS, stateRuleVersion: stateRulesVersion(STATE_RULES_V1),
    datasetHash: pinStore(storeUpTo(GENESIS), GENESIS).datasetHash, devLedgerHead: "none",
  }));
  return records;
}

const verdict = (p: Proposal, gate: GateVerdict["gate"], outcome: GateVerdict["outcome"], date: IsoDate, prediction: Prediction | null = null): LedgerEvent =>
  ({ type: "GateVerdict", payload: { proposalId: p.proposalId, gate, date, outcome, reasons: [], stats: {}, alphaUsed: null, trialIndex: gate === "G1" ? 1 : null, prediction } });

/**
 * After FORWARD[0]: a proposal of R05-D-a with `diff` went through G0–G2, was promoted (effective FORWARD[1]) and passed
 * its observation, all recorded on FORWARD[0]; its proposal is DONE. Returns the records and the two hashes.
 */
function replacedWorld(operator: Proposal["operator"], diff: unknown): { records: LedgerRecord[]; oldHash: string; newHash: string } {
  const records = genesis();
  appendTo(records, stepDay(records, FORWARD[0]!, CFG, ports(FORWARD[0]!)));
  const versions = foldVersions(records), cur = versions.current(), was = cur.scopes[SCOPE]!;
  assert.ok(was.kind === "playbook");
  const p = buildProposal({ scope: SCOPE, operator, diff, hypothesis: { text: "h", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] } },
    { source: "LLM", submittedOn: FORWARD[0]!, version: cur, defs: foldDefinitions(records, CFG.ruler), ruler: CFG.ruler, stats: CFG.ruler.stats });
  assert.ok(p.newDef.kind === "playbook" && p.newDef.playbookHash !== was.playbookHash);
  const stored = promotedDefinition(p, versions, foldDefinitions(records, CFG.ruler), CFG.ruler);
  assert.ok(stored !== null);
  const v = promoteScope(cur, SCOPE, p.newDef, { proposalId: p.proposalId, effectiveDate: FORWARD[1]! });
  const D = FORWARD[0]!;
  appendTo(records, [
    { type: "ProposalSubmitted", payload: { proposal: p } }, verdict(p, "G0", "PASS", D), verdict(p, "G1", "PASS", D, P), verdict(p, "G2", "PROMOTE", D),
    { type: "DefinitionStored", payload: stored }, { type: "VersionRegistered", payload: v },
    { type: "Promotion", payload: { proposalId: p.proposalId, scope: SCOPE, fromVersionId: cur.versionId, toVersionId: v.versionId, effectiveDate: FORWARD[1]! } },
    verdict(p, "OBSERVATION", "PASSED", D),
  ]);
  assert.equal(foldInFlight(records).find((f) => f.proposal.proposalId === p.proposalId)!.phase, "DONE");
  return { records, oldHash: was.playbookHash, newHash: p.newDef.playbookHash };
}

const signalsOf = (records: readonly LedgerRecord[], hash: string, from: IsoDate): number =>
  records.filter((r) => r.type === "SignalEmitted" && r.payload.playbookHash === hash && r.payload.signalDate >= from).length;

test("monthOrdinal counts calendar months from the genesis month", () => {
  assert.equal(monthOrdinal("2027-01-18", "2027-01-29"), 0);
  assert.equal(monthOrdinal("2027-01-18", "2027-03-31"), 2);
  assert.equal(monthOrdinal("2026-12-31", "2027-01-29"), 1);
});

test("decision 13: a replaced definition keeps shadow-emitting after its proposal is DONE and is revived on post-replacement evidence", () => {
  const { records, oldHash, newHash } = replacedWorld("param_patch", { params: { minBoards: 2 } });
  const firstWeekly = "2027-01-22";
  let revival: Proposal | undefined;
  for (const D of FORWARD.slice(1)) {
    const events = stepDay(records, D, CFG, ports(D));
    appendTo(records, events);
    const sub = events.find((e) => e.type === "ProposalSubmitted" && e.payload.proposal.source === "REVIVAL_SCAN");
    if (sub?.type === "ProposalSubmitted") { revival = sub.payload.proposal; break; }
  }

  // The old definition is out of service (DONE, replaced) yet still emits and is scored in shadow.
  assert.ok(signalsOf(records, oldHash, FORWARD[1]!) > 0, "the replaced hash keeps emitting after DONE");
  assert.ok(records.some((r) => r.type === "PlaybookDayScored" && r.payload.playbookHash === oldHash && r.payload.decisionDate > FORWARD[1]!));
  // Its visible results since the replacement qualify: the revival scan proposes restoring it, through G0.
  assert.ok(revival !== undefined, "the revival scan proposed the replaced definition");
  assert.ok(revival.submittedOn >= firstWeekly);
  assert.deepEqual([revival.scope, revival.operator, revival.diff], [SCOPE, "param_patch", { params: { minBoards: 1 } }]);
  assert.ok(revival.newDef.kind === "playbook" && revival.newDef.playbookHash === oldHash);
  assert.notEqual(newHash, oldHash);
  const at = records.findIndex((r) => r.type === "ProposalSubmitted" && r.payload.proposal.proposalId === revival!.proposalId);
  const g0 = records[at + 1]!;
  assert.ok(g0.type === "GateVerdict" && g0.payload.gate === "G0" && g0.payload.proposalId === revival.proposalId);
});

// Revival wiring through the real runner, deterministically. The E4 drill's fixed seed no longer produces a REVIVAL_SCAN
// proposal after the 2026-11-28 tail-screen revision (its activation now passes G1 and occupies the scope), so these two
// tests (replaced definition above, retired playbook here) are the runner-level coverage of the revival scan.
test("a retired playbook whose visible evidence recovers is proposed for reactivation by the revival scan through stepDay", () => {
  const records = genesis();
  appendTo(records, stepDay(records, FORWARD[0]!, CFG, ports(FORWARD[0]!)));
  const versions = foldVersions(records), cur = versions.current(), was = cur.scopes[SCOPE]!;
  assert.ok(was.kind === "playbook" && was.status !== "retired");
  const p = buildProposal({ scope: SCOPE, operator: "playbook_retire", diff: {}, hypothesis: { text: "h", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] } },
    { source: "LLM", submittedOn: FORWARD[0]!, version: cur, defs: foldDefinitions(records, CFG.ruler), ruler: CFG.ruler, stats: CFG.ruler.stats });
  assert.ok(p.newDef.kind === "playbook" && p.newDef.status === "retired" && p.newDef.playbookHash === was.playbookHash);
  const v = promoteScope(cur, SCOPE, p.newDef, { proposalId: p.proposalId, effectiveDate: FORWARD[1]! });
  const D = FORWARD[0]!;
  appendTo(records, [
    { type: "ProposalSubmitted", payload: { proposal: p } }, verdict(p, "G0", "PASS", D), verdict(p, "G1", "PASS", D, P), verdict(p, "G2", "PROMOTE", D),
    { type: "VersionRegistered", payload: v },
    { type: "Promotion", payload: { proposalId: p.proposalId, scope: SCOPE, fromVersionId: cur.versionId, toVersionId: v.versionId, effectiveDate: FORWARD[1]! } },
    verdict(p, "OBSERVATION", "PASSED", D),
  ]);
  assert.equal(foldInFlight(records).find((f) => f.proposal.proposalId === p.proposalId)!.phase, "DONE");
  let revival: Proposal | undefined;
  for (const Dk of FORWARD.slice(1)) {
    const events = stepDay(records, Dk, CFG, ports(Dk));
    appendTo(records, events);
    const sub = events.find((e) => e.type === "ProposalSubmitted" && e.payload.proposal.source === "REVIVAL_SCAN");
    if (sub?.type === "ProposalSubmitted") { revival = sub.payload.proposal; break; }
  }
  // The retired definition keeps settling in shadow; its visible results since retirement qualify, so the scan proposes it.
  assert.ok(signalsOf(records, was.playbookHash, FORWARD[1]!) > 0, "the retired playbook keeps emitting in shadow");
  assert.ok(revival !== undefined, "the revival scan proposed reactivating the retired playbook");
  assert.deepEqual([revival.scope, revival.operator, revival.diff], [SCOPE, "playbook_activate", { status: { from: "retired", to: "active" } }]);
  assert.ok(revival.newDef.kind === "playbook" && revival.newDef.status === "active" && revival.newDef.playbookHash === was.playbookHash);
  const at = records.findIndex((r) => r.type === "ProposalSubmitted" && r.payload.proposal.proposalId === revival!.proposalId);
  const g0 = records[at + 1]!;
  assert.ok(g0.type === "GateVerdict" && g0.payload.gate === "G0" && g0.payload.proposalId === revival.proposalId);
});

test("REVIVAL_NOT_EXPRESSIBLE is written once per replaced definition, not every week", () => {
  // Two fields change: no single operator restores the old definition.
  const { records, oldHash } = replacedWorld("param_patch", { params: { minBoards: 2 } });
  // Replace again with an exit change on top, so the first definition is two operators away.
  const versions = foldVersions(records), cur = versions.current(), was = cur.scopes[SCOPE]!;
  assert.ok(was.kind === "playbook");
  const q = buildProposal({ scope: SCOPE, operator: "exit_policy_patch", diff: { exit: { maxHoldDays: 3 } }, hypothesis: { text: "h", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] } },
    { source: "LLM", submittedOn: FORWARD[0]!, version: cur, defs: foldDefinitions(records, CFG.ruler), ruler: CFG.ruler, stats: CFG.ruler.stats });
  assert.ok(q.newDef.kind === "playbook");
  const stored = promotedDefinition(q, versions, foldDefinitions(records, CFG.ruler), CFG.ruler)!;
  const v = promoteScope(cur, SCOPE, q.newDef, { proposalId: q.proposalId, effectiveDate: FORWARD[1]! });
  appendTo(records, [
    { type: "ProposalSubmitted", payload: { proposal: q } }, verdict(q, "G0", "PASS", FORWARD[0]!), verdict(q, "G1", "PASS", FORWARD[0]!, P), verdict(q, "G2", "PROMOTE", FORWARD[0]!),
    { type: "DefinitionStored", payload: stored }, { type: "VersionRegistered", payload: v },
    { type: "Promotion", payload: { proposalId: q.proposalId, scope: SCOPE, fromVersionId: cur.versionId, toVersionId: v.versionId, effectiveDate: FORWARD[1]! } },
    verdict(q, "OBSERVATION", "PASSED", FORWARD[0]!),
  ]);
  const notices = (): string[] => records.flatMap((r) => (r.type === "Notice" && r.payload.code === REVIVAL_NOT_EXPRESSIBLE ? [r.payload.text] : []));
  const weekly = new Set(["2027-01-22", "2027-01-29", "2027-02-05", "2027-02-12", "2027-02-19", "2027-02-26"]);
  let first: IsoDate | null = null, laterWeekly = 0;
  for (const D of FORWARD.slice(1)) {
    appendTo(records, stepDay(records, D, CFG, ports(D)));
    if (first === null && notices().length > 0) first = D;
    else if (first !== null && weekly.has(D)) laterWeekly += 1;
  }
  const texts = notices();
  assert.ok(texts.some((t) => t.includes(oldHash)), "the first definition has revival evidence but is not one operator away");
  assert.ok(first !== null && weekly.has(first));
  assert.ok(laterWeekly >= 1, "the scan ran again on a later weekly day with the same evidence");
  assert.equal(new Set(texts).size, texts.length, "each text once");
  // The scan itself still reports it on the last weekly day: stepDay is what keeps it from being written again.
  const last = FORWARD.at(-1)!, version = foldVersions(records).current(), defs = foldDefinitions(records, CFG.ruler);
  const again = revivalScan({
    records, devLedger: [], split: ports(last).split, version, defs, inflight: foldInFlight(records), addendum: CFG.addendum,
    allocation: CFG.allocation, date: last,
  });
  assert.ok(again.notices.some((n) => texts.includes(n.text)));
});

test("the slow loop's step 5 order on a weekly and monthly day: activation, revival, subtraction, then the proposer", () => {
  // 2027-01-29 is a Friday and the last trading day of January. R05-D-a is active from FORWARD[1].
  const records = genesis();
  appendTo(records, stepDay(records, FORWARD[0]!, CFG, ports(FORWARD[0]!)));
  const cur = foldVersions(records).current(), was = cur.scopes[SCOPE]!;
  assert.ok(was.kind === "playbook");
  appendTo(records, [{ type: "VersionRegistered", payload: promoteScope(cur, SCOPE, { ...was, status: "active" }, { proposalId: "p-hand", effectiveDate: FORWARD[1]! }) }]);
  const proposer = { port: scriptedPort(new Map()), presetHash: "preset", requestedModel: "deepseek-flash" };
  let day: LedgerEvent[] = [];
  for (const D of FORWARD.slice(1)) {
    day = stepDay(records, D, CFG, { ...ports(D), proposer });
    appendTo(records, day);
    if (D === "2027-01-29") break;
  }
  const subs = day.flatMap((e) => (e.type === "ProposalSubmitted" ? [e.payload.proposal] : []));
  const sub = subs.find((p) => p.source === "SUBTRACTION_SCAN");
  assert.ok(sub !== undefined, "the monthly subtraction scan proposed an ablation of the active playbook");
  assert.deepEqual([sub.scope, sub.operator, sub.diff], [SCOPE, "ablate", { target: { kind: "playbook" } }]);
  const order = day.flatMap((e, i): [number, string][] => (e.type === "ProposalSubmitted" ? [[i, e.payload.proposal.source]]
    : e.type === "Notice" && e.payload.code === PROPOSER_TRIGGERED ? [[i, "PROPOSER"]] : []));
  const rank: Record<string, number> = { ACTIVATION_SCAN: 0, REVIVAL_SCAN: 1, SUBTRACTION_SCAN: 2, PROPOSER: 3 };
  const ranks = order.map(([, s]) => rank[s]!);
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), JSON.stringify(order));
  assert.ok(order.some(([, s]) => s === "PROPOSER"));
  // Each scan proposal is followed by its G0 verdict.
  for (const p of subs) {
    const i = day.findIndex((e) => e.type === "ProposalSubmitted" && e.payload.proposal.proposalId === p.proposalId);
    const g = day[i + 1]!;
    assert.ok(g.type === "GateVerdict" && g.payload.gate === "G0" && g.payload.proposalId === p.proposalId);
  }
});

test("intake: a draft citing a passage outside the input's passageIds is rejected (PASSAGE) before G0", () => {
  const records = genesis();
  const draft = (passages: string[]) => ({
    scope: SCOPE, operator: "playbook_activate", diff: { status: { from: "shadow", to: "active" } },
    hypothesis: { text: "activate", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages },
  });
  const rec = {
    input: { maxProposals: 5, passageIds: ["P0001"] } as unknown as ProposerInput,
    drafts: [draft(["P0001"]), draft(["P0001", "P0999"])],
    run: {} as Recording["run"],
  };
  const r = ingestDrafts(rec, {
    submittedOn: FORWARD[0]!, version: foldVersions(records).current(), defs: foldDefinitions(records, CFG.ruler), ruler: CFG.ruler, stats: CFG.ruler.stats,
    split: ports(FORWARD[0]!).split,
  });
  assert.equal(r.proposals.length, 1);
  assert.deepEqual(r.rejected, [{ index: 1, reason: "PASSAGE" }]);
});
