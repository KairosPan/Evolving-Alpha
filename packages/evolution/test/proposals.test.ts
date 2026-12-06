import { test } from "node:test";
import assert from "node:assert/strict";
import type { IsoDate } from "#data/types.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import type { GateName, GateOutcome, LedgerEvent, LedgerRecord, Proposal, ScopeDef, ScopeStatus } from "#ledger/types.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { RISK_POLICY_PAPER_V0, e4AddendumInitial, testEvolutionConfig } from "#evolution/config.ts";
import type { E4Addendum } from "#evolution/config.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import { genesisVersion } from "#evolution/versions.ts";
import { activationProposal, buildProposal, expectedDaysOf, g0Decide, proposalIdOf } from "#evolution/proposals.ts";
import type { G0Context } from "#evolution/proposals.ts";
import { inCooldown, trialIndex, trialsThisQuarter } from "#evolution/trials.ts";

// All data here is synthetic.
const def = (id: string, dataTier: "D" | "M"): PlaybookDef => ({
  id, family: "R05", title: "t", sources: ["P0001"], dataTier, allowedStates: ["REPAIR"], params: { minBoards: 1 },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "",
});
const A = def("a", "D"), B = def("b", "D"), M = def("m", "M");
const pb = (d: PlaybookDef, status: ScopeStatus): ScopeDef => ({ kind: "playbook", playbookId: d.id, playbookHash: defHashOf("playbook", d), status });

const CAL: IsoDate[] = [];
for (let t = Date.parse("2026-01-05T00:00:00Z"); CAL.length < 260; t += 86_400_000) {
  const d = new Date(t);
  if (d.getUTCDay() % 6 !== 0) CAL.push(d.toISOString().slice(0, 10));
}
const idx = (d: IsoDate): number => CAL.indexOf(d);

let seq = 0;
const rec = (e: LedgerEvent): LedgerRecord => ({ ...e, seq: seq++, prevHash: "p", hash: `h${seq}` }) as LedgerRecord;

const version = genesisVersion({
  scopes: { "playbook:a": pb(A, "shadow"), "playbook:b": pb(B, "active"), "playbook:m": pb(M, "shadow") },
  rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: CAL[0]!,
});
const defs = foldDefinitions(([A, B, M] as PlaybookDef[]).map((d) =>
  rec({ type: "DefinitionStored", payload: { defHash: defHashOf("playbook", d), kind: "playbook", body: d } })));

const basis = (ledgerRefs: string[] = []): Proposal["basis"] => ({ ledgerRefs, tags: [], passages: [] });
const prop = (over: Partial<Proposal> = {}, scope = "playbook:a", on: IsoDate = CAL[110]!, refs: string[] = []): Proposal => {
  const p = activationProposal({ scope, version, submittedOn: on, source: "ACTIVATION_SCAN", basis: basis(refs), stats: STATS_R1_INITIAL });
  const merged = { ...p, ...over } as Proposal;
  return { ...merged, proposalId: over.proposalId ?? proposalIdOf((({ proposalId: _x, ...r }) => r)(merged)) };
};
const submit = (p: Proposal): LedgerRecord => rec({ type: "ProposalSubmitted", payload: { proposal: p } });
const verdict = (p: Proposal, gate: GateName, outcome: GateOutcome, date: IsoDate): LedgerRecord => rec({
  type: "GateVerdict",
  // A G1 verdict that judged evidence carries its trial index; PAUSED does not (as stepDay writes them).
  payload: { proposalId: p.proposalId, gate, date, outcome, reasons: [], stats: {}, alphaUsed: null, trialIndex: gate === "G1" && outcome !== "PAUSED" ? 1 : null, prediction: null },
});
const RULER = testEvolutionConfig().ruler;
const ctx = (over: Partial<G0Context & { addendum4: E4Addendum }> = {}): G0Context & { addendum4: E4Addendum } => ({
  version, defs, records: [], stats: STATS_R1_INITIAL, ruler: RULER, riskPolicy: RISK_POLICY_PAPER_V0, addendum4: e4AddendumInitial("e3"), decisionDayIndex: idx,
  testability: () => ({ expectedDays: 30 }), ...over,
});
const pick = (v: { outcome: string; reasons: string[] }) => ({ outcome: v.outcome, reasons: v.reasons });

test("an activation proposal for a shadow playbook passes G0", () => {
  const p = prop();
  assert.deepEqual(pick(g0Decide(p, ctx())), { outcome: "PASS", reasons: [] });
  assert.equal(p.proposalId, proposalIdOf((({ proposalId: _x, ...r }) => r)(p)));
  assert.match(p.proposalId, /^p-[0-9a-f]{12}$/);
  assert.deepEqual(p.preregistration, { minDays: 10, minDiffSignals: 15, maxDays: 60 });
  assert.deepEqual([p.newDef, p.channel, p.baseVersionId], [pb(A, "active"), "WITH_REPLAY", version.versionId]);
});

test("G0 lists every failed check", () => {
  const p = prop({ preregistration: { minDays: 10, minDiffSignals: 15, maxDays: 90 } }, "playbook:b");
  // E4: activating an active playbook is an operator failure (was NOT_SHADOW in E3)
  assert.deepEqual(pick(g0Decide(p, ctx())), { outcome: "VETO", reasons: ["OPERATOR:playbook_activate: b is active", "PREREG_LOOSER"] });
  assert.deepEqual(pick(g0Decide(prop({ preregistration: { minDays: 5, minDiffSignals: 15, maxDays: 60 } }), ctx())).reasons, ["PREREG_LOOSER"]);
  assert.deepEqual(pick(g0Decide(prop({ preregistration: { minDays: 10, minDiffSignals: 3, maxDays: 60 } }), ctx())).reasons, ["PREREG_LOOSER"]);
  assert.deepEqual(pick(g0Decide(prop({}, "playbook:m"), ctx())), { outcome: "VETO", reasons: ["DATA_TIER"] });
  assert.deepEqual(pick(g0Decide(prop({ hypothesis: { text: "", direction: "UP", magnitude: null, states: [] } }), ctx())),
    { outcome: "VETO", reasons: ["CONTRACT"] });
});

test("a second proposal for a scope already in flight is vetoed until the first ends", () => {
  const first = prop({}, "playbook:a", CAL[100]!), second = prop({}, "playbook:a", CAL[101]!);
  const open = [submit(first), verdict(first, "G0", "PASS", CAL[100]!)];
  assert.deepEqual(pick(g0Decide(second, ctx({ records: open }))), { outcome: "VETO", reasons: ["IN_FLIGHT"] });
  assert.deepEqual(pick(g0Decide(first, ctx({ records: open }))).outcome, "PASS"); // not in flight against itself
  const ended = [...open, verdict(first, "G2", "PROMOTE", CAL[101]!)];
  assert.equal(g0Decide(second, ctx({ records: ended })).outcome, "PASS");
  const backlogOnly = [submit(first), verdict(first, "G0", "BACKLOG", CAL[100]!)];
  assert.equal(g0Decide(second, ctx({ records: backlogOnly })).outcome, "PASS");
});

test("cooldown blocks a repeat within 20 decision days unless the basis is newer", () => {
  const failed = prop({}, "playbook:a", CAL[99]!);
  const signal = (id: string, d: IsoDate): LedgerRecord => rec({ type: "SignalEmitted", payload: {
    signalId: id, playbookId: "a", playbookHash: "h", code: "sh600000", signalDate: d, decisionDate: null, priority: 1,
    entry: { mode: "OPEN_MARKETABLE", upperBound: null } as never, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
    state: { state: "UNKNOWN", ruleVersion: "none" }, snapshotId: "s", env: "shadow",
  } });
  const records = [submit(failed), verdict(failed, "G0", "PASS", CAL[99]!), verdict(failed, "G1", "VETO", CAL[100]!), signal("s105", CAL[105]!), signal("s95", CAL[95]!)];
  // E4: re-proposing the same activation is also a DUPLICATE (decision 7); a zero duplicate window isolates the cooldown here.
  assert.deepEqual(pick(g0Decide(prop({}, "playbook:a", CAL[110]!), ctx({ records }))), { outcome: "VETO", reasons: ["DUPLICATE", "COOLDOWN"] });
  const noDup = { ...e4AddendumInitial("e3"), duplicateWindowDays: 0 };
  const at = (day: number, refs: string[] = []) => g0Decide(prop({}, "playbook:a", CAL[day]!, refs), ctx({ records, addendum4: noDup }));
  assert.deepEqual(pick(at(110)), { outcome: "VETO", reasons: ["COOLDOWN"] });
  assert.equal(at(119).outcome, "VETO");
  assert.equal(at(120).outcome, "PASS");
  assert.equal(at(121).outcome, "PASS");
  assert.equal(at(110, ["s105"]).outcome, "PASS");
  assert.equal(at(110, ["s95"]).outcome, "VETO"); // older than the failure
  // a different operator or scope is not blocked; a G2 REJECT also starts a cooldown
  const other = prop({}, "playbook:b", CAL[110]!);
  assert.equal(inCooldown(records, other, CAL[110]!, 20, idx), false);
  const g2 = prop({}, "playbook:a", CAL[50]!);
  assert.equal(inCooldown([submit(g2), verdict(g2, "G2", "REJECT", CAL[100]!)], prop({}, "playbook:a", CAL[110]!), CAL[110]!, 20, idx), true);
  assert.equal(inCooldown([submit(g2), verdict(g2, "G2", "INSUFFICIENT", CAL[100]!)], prop({}, "playbook:a", CAL[110]!), CAL[110]!, 20, idx), false);
});

test("the quarterly trial budget and untestable proposals go to the backlog", () => {
  const entered = (n: number, scope = "playbook:b", day = 100): LedgerRecord[] => Array.from({ length: n }, (_, k) => {
    const q = prop({ hypothesis: { text: `h${k}${scope}`, direction: "UP", magnitude: null, states: [] }, scope } as Partial<Proposal>, scope, CAL[day]!);
    return [submit(q), verdict(q, "G1", "PASS", CAL[day]!)];
  }).flat();
  const p = prop({}, "playbook:a", CAL[110]!);
  const full = entered(8, "playbook:a");
  assert.deepEqual(pick(g0Decide(p, ctx({ records: full }))), { outcome: "BACKLOG", reasons: ["TRIAL_BUDGET"] });
  assert.equal(g0Decide(p, ctx({ records: entered(7, "playbook:a") })).outcome, "PASS");
  assert.equal(g0Decide(p, ctx({ records: entered(8, "playbook:b") })).outcome, "PASS"); // other scope
  assert.equal(trialsThisQuarter(full, "playbook:a", CAL[110]!), 8);
  assert.equal(trialsThisQuarter(full, "playbook:a", CAL[250]!), 0);
  assert.deepEqual(pick(g0Decide(p, ctx({ testability: () => ({ expectedDays: null }) }))), { outcome: "BACKLOG", reasons: ["UNTESTABLE"] });
  assert.deepEqual(pick(g0Decide(p, ctx({ testability: () => ({ expectedDays: 61 }) }))), { outcome: "BACKLOG", reasons: ["UNTESTABLE"] });
  assert.equal(g0Decide(p, ctx({ testability: () => ({ expectedDays: 60 }) })).outcome, "PASS");
  assert.equal(expectedDaysOf(0, p.preregistration), null);
  assert.equal(expectedDaysOf(0.5, p.preregistration), 30);
  assert.equal(expectedDaysOf(100, p.preregistration), 10);
});

test("trial index counts prior G1 entries of the same scope", () => {
  const x = prop({}, "playbook:a", CAL[10]!), y = prop({ hypothesis: { text: "other", direction: "UP", magnitude: null, states: [] } }, "playbook:a", CAL[20]!);
  const z = prop({}, "playbook:b", CAL[30]!);
  const records = [submit(x), submit(y), submit(z), verdict(x, "G1", "PASS", CAL[11]!), verdict(x, "G1", "VETO", CAL[12]!),
    verdict(y, "G1", "PASS", CAL[21]!), verdict(z, "G1", "PASS", CAL[31]!), verdict(z, "G0", "PASS", CAL[30]!)];
  assert.equal(trialIndex(records, "playbook:a"), 3); // distinct proposals, not verdict rows
  assert.equal(trialIndex(records, "playbook:b"), 2);
  assert.equal(trialIndex([], "playbook:a"), 1);
});

test("other operators are enabled in E4", () => {
  const p = buildProposal({ scope: "playbook:a", operator: "param_patch", diff: { params: { minBoards: 2 } }, hypothesis: prop().hypothesis, basis: basis() },
    { source: "LLM", submittedOn: CAL[110]!, version, defs, ruler: RULER, stats: STATS_R1_INITIAL });
  assert.deepEqual(pick(g0Decide(p, ctx())), { outcome: "PASS", reasons: [] });
});

test("E4 T5 fix 2: only G1 verdicts that judged evidence are trials (BASE_MOVED and PAUSED are not)", () => {
  const g1 = (p: Proposal, outcome: GateOutcome, date: IsoDate, reasons: string[], trialIdx: number | null): LedgerRecord => rec({
    type: "GateVerdict", payload: { proposalId: p.proposalId, gate: "G1", date, outcome, reasons, stats: {}, alphaUsed: null, trialIndex: trialIdx, prediction: null },
  });
  // (a) A BASE_MOVED veto reveals nothing: the next proposal's trial index and the quarter count are unchanged.
  const moved = prop({}, "playbook:a", CAL[100]!);
  const a = [submit(moved), verdict(moved, "G0", "PASS", CAL[100]!), g1(moved, "VETO", CAL[101]!, ["BASE_MOVED"], null)];
  assert.equal(trialIndex(a, "playbook:a"), 1);
  assert.equal(trialsThisQuarter(a, "playbook:a", CAL[101]!), 0);
  // (b) Paused in G1, then really run: it is the first trial of its scope, so its own index is 1, and it counts once after.
  const paused = prop({ hypothesis: { text: "paused", direction: "UP", magnitude: null, states: [] } }, "playbook:a", CAL[100]!);
  const b = [submit(paused), verdict(paused, "G0", "PASS", CAL[100]!), g1(paused, "PAUSED", CAL[101]!, ["GATES_PAUSED"], null)];
  assert.equal(trialIndex(b, "playbook:a"), 1);
  const ran = [...b, g1(paused, "VETO", CAL[102]!, ["VAL_NOT_SIGNIFICANT"], 1)];
  assert.equal(trialIndex(ran, "playbook:a"), 2);
  assert.equal(trialsThisQuarter(ran, "playbook:a", CAL[102]!), 1);
  // The BASE_MOVED veto still starts the same-scope, same-operator cooldown (E3 semantics of a G1 VETO, unchanged).
  assert.equal(inCooldown(a, prop({ hypothesis: { text: "later", direction: "UP", magnitude: null, states: [] } }, "playbook:a", CAL[105]!), CAL[105]!, 20, idx), true);
});
