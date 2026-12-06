import { test } from "node:test";
import assert from "node:assert/strict";
import type { IsoDate } from "#data/types.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import type { GateName, GateOutcome, LedgerEvent, LedgerRecord, Proposal, ProposalDraft, ProposalSource, ScopeDef, ScopeStatus } from "#ledger/types.ts";
import type { Expr, PlaybookDef } from "#playbooks/types.ts";
import { RISK_POLICY_PAPER_V0, e4AddendumInitial, testEvolutionConfig } from "#evolution/config.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import { genesisVersion } from "#evolution/versions.ts";
import { L0_KEYS, activationProposal, buildProposal, g0Decide, proposalIdOf } from "#evolution/proposals.ts";
import type { G0Context } from "#evolution/proposals.ts";

// All data here is synthetic.
const CFG = testEvolutionConfig(), RULER = CFG.ruler, STATS = RULER.stats, ADD4 = e4AddendumInitial("e3");

const leaf = (k: number): Expr => ({ cmp: "gte", left: { feature: "pct_change" }, right: { const: k / 100 } });
const def = (id: string, leaves: number, dataTier: "D" | "M" = "D"): PlaybookDef => ({
  id, family: "R05", title: "t", sources: ["P0001"], dataTier, allowedStates: ["REPAIR"], params: { minBoards: 1 },
  when: { all: [{ cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } }, ...Array.from({ length: leaves - 1 }, (_, k) => leaf(k))] },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "",
});
const S = def("s", 2), BIG = def("big", 10), M = def("m", 2, "M");
const ACTIVE = Array.from({ length: 8 }, (_, k) => def(`act${k}`, 2));
const pb = (d: PlaybookDef, status: ScopeStatus): ScopeDef => ({ kind: "playbook", playbookId: d.id, playbookHash: defHashOf("playbook", d), status });

const CAL: IsoDate[] = [];
for (let t = Date.parse("2026-01-05T00:00:00Z"); CAL.length < 300; t += 86_400_000) {
  const d = new Date(t);
  if (d.getUTCDay() % 6 !== 0) CAL.push(d.toISOString().slice(0, 10));
}
const idx = (d: IsoDate): number => CAL.indexOf(d);

let seq = 0;
const rec = (e: LedgerEvent): LedgerRecord => ({ ...e, seq: seq++, prevHash: "p", hash: `h${seq}` }) as LedgerRecord;
const stored = (kind: "playbook" | "state_rules" | "allocation_config", body: unknown): LedgerRecord =>
  rec({ type: "DefinitionStored", payload: { defHash: defHashOf(kind, body), kind, body } });

const fixed = {
  state_rules: { kind: "state_rules", ruleVersion: stateRulesVersion(STATE_RULES_V1) } as ScopeDef,
  allocation_config: { kind: "allocation_config", configHash: defHashOf("allocation_config", ALLOCATION_CONFIG_INITIAL) } as ScopeDef,
  agent: { kind: "agent", configHash: null } as ScopeDef,
};
const versionWith = (active: number) => genesisVersion({
  scopes: {
    "playbook:s": pb(S, "shadow"), "playbook:big": pb(BIG, "shadow"), "playbook:m": pb(M, "shadow"),
    ...Object.fromEntries(ACTIVE.map((d, k) => [`playbook:${d.id}`, pb(d, k < active ? "active" : "shadow")])), ...fixed,
  },
  rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: CAL[0]!,
});
const version = versionWith(7);
const defs = foldDefinitions([...[S, BIG, M, ...ACTIVE].map((d) => stored("playbook", d)), stored("state_rules", STATE_RULES_V1),
  stored("allocation_config", ALLOCATION_CONFIG_INITIAL)], RULER);

const draft = (over: Partial<ProposalDraft> = {}): ProposalDraft => ({
  scope: "playbook:s", operator: "param_patch", diff: { params: { minBoards: 2 } },
  hypothesis: { text: "a stricter board count helps", direction: "UP", magnitude: null, states: [] },
  basis: { ledgerRefs: [], tags: [], passages: [] }, ...over,
});
const build = (d: ProposalDraft, on: IsoDate = CAL[150]!, source: ProposalSource = "LLM", v = version): Proposal =>
  buildProposal(d, { source, submittedOn: on, version: v, defs, ruler: RULER, stats: STATS });

const ctx = (over: Partial<G0Context & { addendum4: typeof ADD4 }> = {}): G0Context & { addendum4: typeof ADD4 } => ({
  version, defs, records: [], stats: STATS, ruler: RULER, riskPolicy: RISK_POLICY_PAPER_V0, addendum4: ADD4, decisionDayIndex: idx,
  testability: () => ({ expectedDays: 30 }), ...over,
});
const pick = (v: { outcome: string; reasons: string[] }) => ({ outcome: v.outcome, reasons: v.reasons });
const submit = (p: Proposal): LedgerRecord => rec({ type: "ProposalSubmitted", payload: { proposal: p } });
const verdict = (p: Proposal, gate: GateName, outcome: GateOutcome, date: IsoDate): LedgerRecord => rec({
  type: "GateVerdict",
  payload: { proposalId: p.proposalId, gate, date, outcome, reasons: [], stats: {}, alphaUsed: null, trialIndex: null, prediction: null },
});

test("buildProposal fills id, base version, newDef, channel and the lane's default preregistration", () => {
  const p = build(draft());
  assert.equal(p.proposalId, proposalIdOf((({ proposalId: _x, ...r }) => r)(p)));
  assert.equal(p.baseVersionId, version.versionId);
  assert.equal(p.channel, "WITH_REPLAY");
  assert.deepEqual(p.preregistration, { minDays: 10, minDiffSignals: 15, maxDays: 60 });
  const nd = p.newDef as Extract<ScopeDef, { kind: "playbook" }>;
  assert.deepEqual([nd.kind, nd.playbookId, nd.status], ["playbook", "s", "shadow"]);
  assert.notEqual(nd.playbookHash, defHashOf("playbook", S));
  assert.deepEqual(pick(g0Decide(p, ctx())), { outcome: "PASS", reasons: [] });
  // an explicit preregistration is kept
  assert.deepEqual(build(draft({ preregistration: { minDays: 15, minDiffSignals: 20, maxDays: 50 } })).preregistration, { minDays: 15, minDiffSignals: 20, maxDays: 50 });
});

test("a human proposal goes through NO_REPLAY with the 120-day testability cap", () => {
  const p = build(draft(), CAL[150]!, "HUMAN");
  assert.equal(p.channel, "NO_REPLAY");
  assert.deepEqual(p.preregistration, { minDays: 20, minDiffSignals: 0, maxDays: 120 });
  assert.equal(g0Decide(p, ctx({ testability: () => ({ expectedDays: 120 }) })).outcome, "PASS");
  assert.deepEqual(pick(g0Decide(p, ctx({ testability: () => ({ expectedDays: 121 }) }))), { outcome: "BACKLOG", reasons: ["UNTESTABLE"] });
  // WITH_REPLAY caps at 60
  assert.deepEqual(pick(g0Decide(build(draft()), ctx({ testability: () => ({ expectedDays: 61 }) }))), { outcome: "BACKLOG", reasons: ["UNTESTABLE"] });
  // NO_REPLAY's preregistration may not be looser than the NO_REPLAY lane
  assert.deepEqual(pick(g0Decide(build(draft({ preregistration: { minDays: 10, minDiffSignals: 0, maxDays: 120 } }), CAL[150]!, "HUMAN"), ctx())).reasons, ["PREREG_LOOSER"]);
});

test("one diff that fails the operator and loosens the preregistration lists both reasons", () => {
  const p = build(draft({ diff: { params: { noSuchParam: 3 } }, preregistration: { minDays: 5, minDiffSignals: 15, maxDays: 60 } }));
  assert.deepEqual(p.newDef, version.scopes["playbook:s"], "a failing operator leaves newDef at the current definition");
  assert.deepEqual(pick(g0Decide(p, ctx())), { outcome: "VETO", reasons: ["OPERATOR:params: unknown key noSuchParam", "PREREG_LOOSER"] });
});

test("predicate_add over the leaf budget needs a removeIndex", () => {
  const add = build(draft({ scope: "playbook:big", operator: "predicate_add", diff: { expr: leaf(50) } }));
  assert.deepEqual(pick(g0Decide(add, ctx())), { outcome: "VETO", reasons: ["COMPLEXITY_BUDGET"] });
  const swap = build(draft({ scope: "playbook:big", operator: "predicate_add", diff: { expr: leaf(50), removeIndex: 3 } }));
  assert.deepEqual(pick(g0Decide(swap, ctx())), { outcome: "PASS", reasons: [] });
  // under the budget no removeIndex is needed
  assert.equal(g0Decide(build(draft({ operator: "predicate_add", diff: { expr: leaf(50) } })), ctx()).outcome, "PASS");
});

test("activating a ninth playbook exceeds the active-playbook budget", () => {
  const v8 = versionWith(8);
  const act = (v = v8) => build(draft({ operator: "playbook_activate", diff: {} }), CAL[150]!, "ACTIVATION_SCAN", v);
  assert.deepEqual(pick(g0Decide(act(), ctx({ version: v8 }))), { outcome: "VETO", reasons: ["COMPLEXITY_BUDGET"] });
  assert.equal(g0Decide(act(version), ctx()).outcome, "PASS"); // the eighth fits
  // retiring and param changes on active playbooks are not counted again
  assert.equal(g0Decide(build(draft({ scope: "playbook:act0", operator: "param_patch", diff: { params: { minBoards: 3 } } }), CAL[150]!, "LLM", v8), ctx({ version: v8 })).outcome, "PASS");
});

test("the same newDef rejected within 120 decision days is a duplicate unless the basis is newer", () => {
  const first = build(draft({ hypothesis: { text: "first try", direction: "UP", magnitude: null, states: [] } }), CAL[90]!);
  const records = [submit(first), verdict(first, "G0", "PASS", CAL[90]!), verdict(first, "G1", "VETO", CAL[100]!),
    rec({ type: "Notice", payload: { date: CAL[140]!, level: "INFO", code: "X", text: "newer evidence" } })];
  const at = (day: number, refs: string[] = []) =>
    g0Decide(build(draft({ basis: { ledgerRefs: refs, tags: [], passages: [] } }), CAL[day]!), ctx({ records }));
  assert.deepEqual(pick(at(150)), { outcome: "VETO", reasons: ["DUPLICATE"] });
  assert.deepEqual(pick(at(110)), { outcome: "VETO", reasons: ["DUPLICATE", "COOLDOWN"] });
  assert.equal(at(219).outcome, "VETO");
  assert.equal(at(220).outcome, "PASS"); // 120 decision days after the rejection the window is over
  assert.equal(at(221).outcome, "PASS");
  assert.equal(at(150, [records[3]!.hash]).outcome, "PASS"); // cites a record newer than the rejection
  // a different newDef of the same scope is not a duplicate
  assert.equal(g0Decide(build(draft({ diff: { params: { minBoards: 4 } } }), CAL[150]!), ctx({ records })).outcome, "PASS");
  // a G2 REJECT also counts; INSUFFICIENT does not
  const g2 = (outcome: GateOutcome) => [submit(first), verdict(first, "G2", outcome, CAL[100]!)];
  assert.equal(g0Decide(build(draft(), CAL[150]!), ctx({ records: g2("REJECT") })).outcome, "VETO");
  assert.equal(g0Decide(build(draft(), CAL[150]!), ctx({ records: g2("INSUFFICIENT") })).outcome, "PASS");
});

test("agent-scope proposals are judged by G0 like any other (E5 Task 2), in the NO_REPLAY lane without an archive", () => {
  const p = build(draft({ scope: "agent", operator: "agent_patch", diff: { config: {} } }));
  assert.equal(p.channel, "NO_REPLAY");
  const v = g0Decide(p, ctx());
  assert.equal(v.outcome, "VETO");
  assert.match(v.reasons.join(), /^OPERATOR:invalid agent config/);
  const ablatePrompt = build(draft({ scope: "agent", operator: "ablate", diff: { target: { kind: "prompt_section", sectionId: "x" } } }));
  assert.deepEqual(pick(g0Decide(ablatePrompt, ctx())), { outcome: "VETO", reasons: ["OPERATOR:ablate: the agent layer is off; there is no prompt section to remove"] });
});

test("a ruler or risk key anywhere in the diff touches L0", () => {
  const p = build(draft({ diff: { params: { slippageBps: 0 } } }));
  assert.ok(g0Decide(p, ctx()).reasons.includes("TOUCHES_L0"));
  assert.equal(g0Decide(p, ctx()).outcome, "VETO");
  // exit.maxHoldDays is a playbook field that the ruler bounds, not an L0 key
  assert.equal(g0Decide(build(draft({ operator: "exit_policy_patch", diff: { exit: { maxHoldDays: 3 } } })), ctx()).outcome, "PASS");
  // every ruler and risk-policy field is classified: an L0 key, or a name an operator diff legitimately uses
  const shared = new Set(["id", "maxHoldDays"]);
  for (const k of [...Object.keys(RULER_R0_DRAFT), ...Object.keys(RULER), "dailyLossGate", "drawdownGate", "grossExposureCap"]) {
    assert.ok(L0_KEYS.has(k) || shared.has(k), `${k} is unclassified`);
  }
});

test("spec revision 2026-11-28: an allocation_config_patch whose shareCap exceeds playbookWeightCap ÷ grossExposureCap touches L0", () => {
  const alloc = (config: Record<string, number>) => build(draft({ scope: "allocation_config", operator: "allocation_config_patch", diff: { config } }));
  // The bound is 0.075 ÷ 0.30 = 0.25 at the initial ruler (w decision 2026-12-04) and the paper risk policy.
  assert.deepEqual(pick(g0Decide(alloc({ shareCap: 0.4 }), ctx())), { outcome: "VETO", reasons: ["TOUCHES_L0"] });
  assert.deepEqual(pick(g0Decide(alloc({ shareCap: 0.33 }), ctx())), { outcome: "VETO", reasons: ["TOUCHES_L0"] });
  assert.deepEqual(pick(g0Decide(alloc({ shareCap: 0.2501 }), ctx())), { outcome: "VETO", reasons: ["TOUCHES_L0"] });
  // On the boundary (with another field changed: shareCap 0.25 alone is the config in force, a no-op patch).
  assert.equal(g0Decide(alloc({ shareCap: 0.25, priorWeightCapSignals: 10 }), ctx()).outcome, "PASS");
  assert.equal(g0Decide(alloc({ shareCap: 0.2 }), ctx()).outcome, "PASS");
  // A patch that leaves shareCap alone keeps the initial 0.25, on the bound.
  assert.equal(ALLOCATION_CONFIG_INITIAL.shareCap, 0.25);
  assert.equal(g0Decide(alloc({ priorWeightCapSignals: 10 }), ctx()).outcome, "PASS");
  // The bound follows the risk policy (gross exposure 20% → 0.375) and the ruler's weight cap (w 10% → 1/3).
  assert.equal(g0Decide(alloc({ shareCap: 0.35 }), ctx({ riskPolicy: { grossExposureCap: 0.2 } })).outcome, "PASS");
  const w10 = { ...STATS, screens: { ...STATS.screens, playbookWeightCap: 0.10 } };
  assert.deepEqual(pick(g0Decide(alloc({ shareCap: 0.34 }), ctx({ stats: w10 }))), { outcome: "VETO", reasons: ["TOUCHES_L0"] });
  assert.equal(g0Decide(alloc({ shareCap: 0.3 }), ctx({ stats: w10 })).outcome, "PASS");
  // A shareCap the operator refuses (above 1) is an operator failure and over the L0 bound.
  assert.deepEqual(pick(g0Decide(alloc({ shareCap: 1.5 }), ctx())).reasons, ["OPERATOR:allocation config: shareCap 1.5 must be at most 1", "TOUCHES_L0"]);
});

test("spec revision 2026-11-28: the account screen fields are L0 keys no operator diff may carry", () => {
  for (const k of ["accountTailMin", "accountMaxDrawdown", "playbookWeightCap"]) {
    assert.ok(L0_KEYS.has(k), k);
    assert.ok(k in STATS.screens, k);
    for (const d of [
      draft({ diff: { params: { [k]: 1 } } }),
      draft({ scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { [k]: 0.5 } } }),
      draft({ scope: "state_rules", operator: "state_rule_patch", diff: { rules: { climax: { [k]: 1 } } } }),
    ]) {
      const v = g0Decide(build(d), ctx());
      assert.equal(v.outcome, "VETO", `${k} ${d.operator}`);
      assert.ok(v.reasons.includes("TOUCHES_L0"), `${k} ${d.operator}: ${v.reasons.join()}`);
    }
  }
});

test("G0 checks every operator and data tier", () => {
  const ok = (d: ProposalDraft) => g0Decide(build(d), ctx()).outcome;
  assert.equal(ok(draft({ operator: "predicate_remove", diff: { index: 1 } })), "PASS");
  assert.equal(ok(draft({ operator: "allowed_states_patch", diff: { add: ["EXPANSION"], remove: [] } })), "PASS");
  assert.equal(ok(draft({ scope: "playbook:act0", operator: "playbook_retire", diff: {} })), "PASS");
  assert.equal(ok(draft({ operator: "ablate", diff: { target: { kind: "predicate", index: 1 } } })), "PASS");
  assert.equal(ok(draft({ scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { shareCap: 0.2 } } })), "PASS");
  assert.equal(ok(draft({ scope: "state_rules", operator: "state_rule_patch", diff: { rules: { confirmDays: STATE_RULES_V1.confirmDays + 1 } } })), "PASS");
  assert.deepEqual(pick(g0Decide(build(draft({ scope: "playbook:m" })), ctx())), { outcome: "VETO", reasons: ["DATA_TIER"] });
  // retiring a playbook whose data is unavailable is allowed
  assert.equal(ok(draft({ scope: "playbook:m", operator: "playbook_retire", diff: {} })), "PASS");
  const active = build(draft({ scope: "playbook:act0", operator: "playbook_activate", diff: {} }));
  assert.deepEqual(pick(g0Decide(active, ctx())), { outcome: "VETO", reasons: ["OPERATOR:playbook_activate: act0 is active"] });
});

test("final review C1: a state_rule_patch with warmupDays -1 is vetoed at G0 (contract and operator)", () => {
  for (const rules of [{ warmupDays: -1 }, { warmupDays: -5 }, { confirmDays: 0 }]) {
    const v = g0Decide(build(draft({ scope: "state_rules", operator: "state_rule_patch", diff: { rules } })), ctx());
    assert.equal(v.outcome, "VETO", JSON.stringify(rules));
    assert.ok(v.reasons.includes("CONTRACT"), JSON.stringify(v.reasons));
  }
  // The operator refuses it on its own: buildProposal keeps the current rules as newDef.
  const p = build(draft({ scope: "state_rules", operator: "state_rule_patch", diff: { rules: { warmupDays: -1 } } }));
  assert.deepEqual(p.newDef, version.scopes.state_rules);
});

test("a newDef that does not follow from the diff is an operator failure", () => {
  const p = build(draft());
  const forged = { ...p, newDef: { ...p.newDef, status: "active" } as ScopeDef };
  const q = { ...forged, proposalId: proposalIdOf((({ proposalId: _x, ...r }) => r)(forged)) };
  assert.deepEqual(pick(g0Decide(q, ctx())), { outcome: "VETO", reasons: [`OPERATOR:newDef does not match the diff applied to version ${version.versionId}`] });
});

test("a contract failure still reports the checks that do not need a valid diff, and never crashes", () => {
  const p = build(draft({ preregistration: { minDays: 5, minDiffSignals: 15, maxDays: 60 } }));
  const bad = { ...p, diff: { params: {} } };
  assert.deepEqual(pick(g0Decide(bad, ctx())), { outcome: "VETO", reasons: ["CONTRACT", "PREREG_LOOSER"] });
  const l0 = { ...p, diff: { params: {}, slippageBps: 1 } };
  assert.deepEqual(pick(g0Decide(l0, ctx())).reasons, ["CONTRACT", "TOUCHES_L0", "PREREG_LOOSER"]);
  const garbage = { ...p, scope: 7, preregistration: null, basis: "x" } as unknown as Proposal;
  assert.deepEqual(pick(g0Decide(garbage, ctx())), { outcome: "VETO", reasons: ["CONTRACT"] });
});

test("a channel that does not follow from source and operator is vetoed", () => {
  const p = build(draft());
  const swapped = { ...p, channel: "NO_REPLAY" as const, preregistration: { minDays: 20, minDiffSignals: 15, maxDays: 60 } };
  const q = { ...swapped, proposalId: proposalIdOf((({ proposalId: _x, ...r }) => r)(swapped)) };
  assert.deepEqual(pick(g0Decide(q, ctx())), { outcome: "VETO", reasons: ["CHANNEL"] });
  // activationProposal follows channelOf: a human activation is NO_REPLAY with the NO_REPLAY preregistration, and passes G0
  const human = activationProposal({ scope: "playbook:s", version, submittedOn: CAL[150]!, source: "HUMAN", basis: { ledgerRefs: [], tags: [], passages: [] }, stats: STATS });
  assert.deepEqual([human.channel, human.preregistration], ["NO_REPLAY", { minDays: 20, minDiffSignals: 0, maxDays: 120 }]);
  assert.equal(g0Decide(human, ctx()).outcome, "PASS");
  const scan = activationProposal({ scope: "playbook:s", version, submittedOn: CAL[150]!, source: "ACTIVATION_SCAN", basis: { ledgerRefs: [], tags: [], passages: [] }, stats: STATS });
  assert.equal(scan.channel, "WITH_REPLAY");
});
