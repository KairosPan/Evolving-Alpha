import { test } from "node:test";
import assert from "node:assert/strict";
import type { IsoDate } from "#data/types.ts";
import type { DataRole, Split } from "#data/split.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import type { LedgerEvent, LedgerRecord, ScopeDef, ScopeStatus, Signal } from "#ledger/types.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import type { CompiledPlaybook } from "#playbooks/compile.ts";
import { RISK_POLICY_PAPER_V0, e4AddendumInitial, testEvolutionConfig } from "#evolution/config.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import { genesisVersion } from "#evolution/versions.ts";
import { buildProposal, expectedDaysOf, g0Decide } from "#evolution/proposals.ts";
import type { Proposal, ProposalDraft } from "#ledger/types.ts";
import { proposalLambda, selectionsOfSignals } from "#evolution/testability.ts";

// All data here is synthetic.
const CFG = testEvolutionConfig(), RULER = CFG.ruler, STATS = RULER.stats;
const def = (id: string): PlaybookDef => ({
  id, family: "R05", title: "t", sources: ["P0001"], dataTier: "D", allowedStates: ["REPAIR"], params: { minBoards: 1 },
  when: { all: [{ cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } }] },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "",
});
const A = def("a"), B = def("b"), C = def("c");
const h = (d: PlaybookDef) => defHashOf("playbook", d);
const pb = (d: PlaybookDef, status: ScopeStatus): ScopeDef => ({ kind: "playbook", playbookId: d.id, playbookHash: h(d), status });

let seq = 0;
const rec = (e: LedgerEvent): LedgerRecord => ({ ...e, seq: seq++, prevHash: "p", hash: `h${seq}` }) as LedgerRecord;
const version = genesisVersion({
  scopes: {
    "playbook:a": pb(A, "active"), "playbook:b": pb(B, "active"), "playbook:c": pb(C, "shadow"),
    state_rules: { kind: "state_rules", ruleVersion: stateRulesVersion(STATE_RULES_V1) },
    allocation_config: { kind: "allocation_config", configHash: defHashOf("allocation_config", ALLOCATION_CONFIG_INITIAL) },
    agent: { kind: "agent", configHash: null },
  },
  rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: "2026-01-02",
});
const defs = foldDefinitions([
  ...[A, B, C].map((d) => rec({ type: "DefinitionStored", payload: { defHash: h(d), kind: "playbook", body: d } })),
  rec({ type: "DefinitionStored", payload: { defHash: defHashOf("state_rules", STATE_RULES_V1), kind: "state_rules", body: STATE_RULES_V1 } }),
  rec({ type: "DefinitionStored", payload: { defHash: defHashOf("allocation_config", ALLOCATION_CONFIG_INITIAL), kind: "allocation_config", body: ALLOCATION_CONFIG_INITIAL } }),
], RULER);

// Decision day -> signal day. d1..d4 are DEV. d5 is VAL. d6 is FORWARD_PUBLIC, but its signal day falls in a FORWARD_SEALED week.
const DAYS: [IsoDate, IsoDate][] = [
  ["2026-02-03", "2026-02-02"], ["2026-02-04", "2026-02-03"], ["2026-02-05", "2026-02-04"], ["2026-02-06", "2026-02-05"],
  ["2026-06-02", "2026-06-01"], ["2027-03-01", "2027-02-26"],
];
const [d1, d2, d3, d4, d5, d6] = DAYS.map(([d]) => d) as [IsoDate, IsoDate, IsoDate, IsoDate, IsoDate, IsoDate];
const ROLE: Record<IsoDate, DataRole> = { [d5]: "VAL", "2026-06-01": "VAL", "2027-02-26": "FORWARD_SEALED", [d6]: "FORWARD_PUBLIC" };
const split: Split = { config: RULER.split, roleOf: (d) => ROLE[d] ?? "DEV" };
const signalDay = new Map(DAYS);
const signalDayOf = (d: IsoDate) => signalDay.get(d) ?? null;

const signal = (hash: string, code: string, decisionDate: IsoDate, priority = 1): Signal => ({
  signalId: `${hash.slice(0, 6)}-${code}-${decisionDate}`, playbookId: "x", playbookHash: hash, code, signalDate: signalDay.get(decisionDate)!,
  decisionDate, priority, entry: { mode: "OPEN_MARKETABLE", upperBound: null } as never, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
  state: { state: "UNKNOWN", ruleVersion: "none" }, snapshotId: "s", env: "replay",
});
/** Ledger records of one playbook's selections by decision day. */
const scored = (hash: string, byDay: Record<IsoDate, string[]>): LedgerRecord[] => Object.entries(byDay).flatMap(([d, codes]) => {
  const sigs = codes.map((c) => signal(hash, c, d));
  return [...sigs.map((s) => rec({ type: "SignalEmitted", payload: s })), rec({
    type: "PlaybookDayScored",
    payload: { playbookId: "x", playbookHash: hash, decisionDate: d, profile: "base", status: "SCORED", score: 0, selected: sigs.map((s) => s.signalId) },
  })];
});

const OLD_A = { [d1]: ["A1", "A2"], [d2]: ["A1"], [d3]: [], [d4]: ["A3"], [d5]: ["X1", "X2"], [d6]: ["Z1"] };
const records = [...scored(h(A), OLD_A), ...scored(h(B), { [d1]: ["B1"], [d2]: ["B1", "B2"] }), ...scored(h(C), { [d1]: ["C1", "C2"], [d2]: ["C3"] })];

const draft = (over: Partial<ProposalDraft>): ProposalDraft => ({
  scope: "playbook:a", operator: "param_patch", diff: { params: { minBoards: 2 } },
  hypothesis: { text: "t", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] }, ...over,
});
const build = (d: ProposalDraft): Proposal => buildProposal(d, { source: "LLM", submittedOn: "2027-03-02", version, defs, ruler: RULER, stats: STATS });

function lambdaWith(p: Proposal, newSelections: Record<IsoDate, string[]>) {
  const asked: { hash: string; days: IsoDate[] }[] = [];
  const signalsOf = (c: CompiledPlaybook, days: readonly IsoDate[]) => {
    asked.push({ hash: c.playbookHash, days: [...days] });
    return Object.entries(newSelections).flatMap(([d, codes]) => codes.map((code) => signal(c.playbookHash, code, d)));
  };
  return { lambda: proposalLambda(p, { version, defs, ruler: RULER, records, split, signalDayOf, signalsOf }), asked };
}

test("a param_patch counts, per visible day, the signals selected by exactly one of the old and new definitions", () => {
  const p = build(draft({}));
  // d2: A1 vs B9 (2), d3: none vs N1 (1); the hidden d5 and d6 differ completely and must not count.
  const { lambda, asked } = lambdaWith(p, { [d1]: ["A1", "A2"], [d2]: ["B9"], [d3]: ["N1"], [d4]: ["A3"], [d5]: ["Q1"], [d6]: ["Q2"] });
  assert.equal(lambda, 3 / 4);
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.hash, (p.newDef as { playbookHash: string }).playbookHash);
  assert.deepEqual(asked[0]!.days, ["2026-02-02", "2026-02-03", "2026-02-04", "2026-02-05"], "only visible signal days are emitted on");
  assert.equal(expectedDaysOf(lambda, p.preregistration), 20); // max(10, ceil(15 / 0.75))
});

test("an identical selection gives λ = 0, so the proposal is untestable", () => {
  const p = build(draft({}));
  const { lambda } = lambdaWith(p, { [d1]: ["A2", "A1"], [d2]: ["A1"], [d4]: ["A3"], [d5]: ["other"] });
  assert.equal(lambda, 0);
  const ctx = {
    version, defs, records: [], stats: STATS, ruler: RULER, riskPolicy: RISK_POLICY_PAPER_V0, addendum4: e4AddendumInitial("e3"), decisionDayIndex: () => 0,
    testability: (q: Proposal) => ({ expectedDays: expectedDaysOf(lambdaWith(q, { [d1]: ["A1", "A2"], [d2]: ["A1"], [d4]: ["A3"] }).lambda, q.preregistration) }),
  };
  assert.deepEqual([g0Decide(p, ctx).outcome, g0Decide(p, ctx).reasons], ["BACKLOG", ["UNTESTABLE"]]);
});

test("a status change counts the playbook's own visible selections", () => {
  const p = build(draft({ operator: "playbook_retire", diff: {} }));
  const { lambda, asked } = lambdaWith(p, {});
  assert.equal(lambda, 4 / 4); // d1 2, d2 1, d3 0, d4 1
  assert.equal(asked.length, 0, "no replay for an unchanged definition");
});

test("a global scope counts the selections of every active playbook", () => {
  const p = build(draft({ scope: "state_rules", operator: "state_rule_patch", diff: { rules: { confirmDays: STATE_RULES_V1.confirmDays + 1 } } }));
  // visible days d1..d4: a 2+1+0+1, b 1+2 (c is shadow and ignored)
  assert.equal(lambdaWith(p, {}).lambda, 7 / 4);
});

test("selection follows the day score: top slots by priority, then code", () => {
  const s = selectionsOfSignals([signal("h", "B", d1, 1), signal("h", "A", d1, 1), signal("h", "C", d1, 5), signal("h", "D", d2, 1)], 2);
  assert.deepEqual(Object.fromEntries(s), { [d1]: ["C", "A"], [d2]: ["D"] });
});
