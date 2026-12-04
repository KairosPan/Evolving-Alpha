// E4 Task 7: relabelling and recomputing in-flight local evidence after a global promotion or rollback. All data is synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { storeFromBars } from "#data/store.ts";
import type { DailyStore } from "#data/store.ts";
import { buildSplit } from "#data/split.ts";
import { ALLOCATION_CONFIG_INITIAL, cellPosteriors, nextAllocation } from "#evaluation/allocation.ts";
import type { AllocationConfig, AllocationState } from "#evaluation/allocation.ts";
import type { Prediction } from "#evaluation/decide.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import { createStateLabeler } from "#features/state-labeler.ts";
import type { StateLabeler } from "#features/state-labeler.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import type { StateRules } from "#features/state-rules.ts";
import { LedgerWriter, segmentPath, validateEvent } from "#ledger/ledger.ts";
import type { GateVerdict, LedgerEvent, LedgerRecord, MarketState, Proposal, ProposalDraft, VersionRegistered } from "#ledger/types.ts";
import { playbookHash } from "#playbooks/compile.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import type { PlaybookBatch, PlaybookDef } from "#playbooks/types.ts";
import { VisibleLabelError, visibleAggregate, visibleFilled, visibleLabels } from "#evaluation/visible-aggregate.ts";
import { visibilityOf } from "#data/split.ts";
import { allocationEvidence } from "#evolution/allocation-layer.ts";
import { challengerSeries, challengerTables } from "#evolution/challenger-arms.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { testEvolutionConfig } from "#evolution/config.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import { SHADOW_EXECUTION } from "#evolution/execution-port.ts";
import { storeFactsSource } from "#evolution/facts.ts";
import { foldInFlight } from "#evolution/gates.ts";
import type { InFlight } from "#evolution/gates.ts";
import { buildProposal } from "#evolution/proposals.ts";
import { labelsFor, recomputeInFlight, relabelEvents } from "#evolution/recompute.ts";
import { pinStore } from "#evolution/runner-ports.ts";
import { devLedgerHead, genesisEvents, stepDay } from "#evolution/step-day.ts";
import type { Ports } from "#evolution/step-day.ts";
import { encodeSegment, verifyEvolution } from "#evolution/verify.ts";
import { visibleOutcomes } from "#evolution/views.ts";
import { foldVersions, genesisVersion, promoteScope, rollbackScope } from "#evolution/versions.ts";
import { NO_REPLAY, appendTo, weekdays } from "./runner-fixture.ts";
import { bar, sec } from "../../data/test/helpers.ts";

const CONFIG = testEvolutionConfig();
const STATS: StatsConfig = CONFIG.ruler.stats;
const V1 = stateRulesVersion(STATE_RULES_V1);
const WIDE: Prediction = { mean: [-1, 1], signalsPerDay: [0, 100], fillRate: [0, 1] };
/** A prediction whose mean interval the local challenger never reaches: it neither promotes nor (being better) is harmed. */
const FAR: Prediction = { mean: [0.5, 1], signalsPerDay: [0, 100], fillRate: [0, 1] };

// ---- A longer synthetic market than runner-fixture's: 10 data days, the genesis day, then 74 runner days ----

const CALENDAR = weekdays("2027-01-04", "2027-12-31");
const DAYS = CALENDAR.slice(0, 85);
const GENESIS = DAYS[10]!;
const FORWARD = DAYS.slice(11);
const SPLIT_DAYS = weekdays("2024-01-02", "2027-12-31");
const A = "sh600010", B = "sh600011", C = "sz300750";

function path(code: string, limitUp: (i: number) => boolean): DailyBar[] {
  let pc = 1000;
  return DAYS.map((d, i) => {
    const up = limitUp(i);
    const c = up ? Math.floor((pc * 110 + 50) / 100) : Math.round(pc * 1.01);
    const b = bar(code, d, { o: up ? Math.round(pc * 1.05) : pc, h: c, l: Math.min(pc, c) - 5, c, pc });
    pc = c;
    return b;
  });
}
// A: one board every fifth day; B: two boards in a row every sixth day (a 2-board day for minBoards 2); C never.
const ROWS: DailyBar[] = [...path(A, (i) => i % 5 === 1), ...path(B, (i) => i % 6 === 2 || i % 6 === 3), ...path(C, () => false)];
const SECS = [sec(A), sec(B), sec(C)];
const stores = new Map<IsoDate, DailyStore>();
function storeUpTo(D: IsoDate): DailyStore {
  let s = stores.get(D);
  if (s === undefined) stores.set(D, (s = storeFromBars(ROWS.filter((r) => r.date <= D), SECS, CALENDAR)));
  return s;
}

/**
 * New state rules for three securities: any universe counts, a limit-up day is CLIMAX, a quiet day CHAOS, both at once.
 * Under V1 every day is UNKNOWN (the universe is below 500), so a playbook allowing UNKNOWN and CLIMAX counts every day
 * under V1 and only the limit-up signal days under the new rules.
 */
const RULES_PATCH = {
  minUniverse: 1, minWindowDays: 1, immediate: ["UNKNOWN", "RETREAT", "CLIMAX", "CHAOS"],
  climax: { limitUpMin: 1, heightMin: 1 }, chaos: { heightMax: 3, limitUpMax: 40, strongMa3AbsMax: 1 },
};
const RULES_NEW: StateRules = { ...STATE_RULES_V1, ...RULES_PATCH } as StateRules;
const V2 = stateRulesVersion(RULES_NEW);

const def = (id: string): PlaybookDef => ({
  id, family: id.slice(0, 3), title: "t", sources: ["P0001"], dataTier: "D", allowedStates: ["UNKNOWN", "CLIMAX"], params: { minBoards: 1 },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "",
});
const BATCH: PlaybookBatch = { schema: "playbook-batch/1", batchId: "b-recompute", playbooks: [def("R05-D-a")] };
const reg = buildRegistry(BATCH);
const SCOPE = "playbook:R05-D-a";

function ports(D: IsoDate, config: EvolutionConfig = CONFIG): Ports {
  const store = pinStore(storeUpTo(D), D);
  return {
    facts: storeFactsSource({ store, ruler: config.ruler, rulerHash: config.rulerHash, profile: config.profile, labeler: createStateLabeler(store), env: "shadow", referenceAfter: GENESIS }),
    replay: NO_REPLAY, execution: SHADOW_EXECUTION, split: buildSplit(SPLIT_DAYS, config.ruler.split),
    nextTradingDay: (d) => store.nextTradingDay(d)!, prevTradingDay: (d) => store.prevTradingDay(d), decisionDayIndex: (d) => CALENDAR.indexOf(d),
    devLedger: [], datasetHash: store.datasetHash, labelerFor: (rules) => createStateLabeler(store, rules),
  };
}

function genesis(rules: StateRules, config: EvolutionConfig = CONFIG): LedgerEvent[] {
  const v = stateRulesVersion(rules);
  return genesisEvents({
    registry: reg, lock: makeLock(reg, v, "t", GENESIS), config, effectiveDate: GENESIS, stateRuleVersion: v,
    datasetHash: pinStore(storeUpTo(GENESIS), GENESIS).datasetHash, devLedgerHead: devLedgerHead([]), stateRules: rules,
  });
}

function verdict(p: Proposal, gate: GateVerdict["gate"], date: IsoDate, prediction: Prediction | null = null): LedgerEvent {
  return { type: "GateVerdict", payload: { proposalId: p.proposalId, gate, date, outcome: "PASS", reasons: [], stats: {}, alphaUsed: null, trialIndex: gate === "G1" ? 1 : null, prediction } };
}

function propose(records: readonly LedgerRecord[], draft: Omit<ProposalDraft, "basis" | "hypothesis">, on: IsoDate, config: EvolutionConfig = CONFIG): Proposal {
  return buildProposal({ ...draft, hypothesis: { text: "h", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] } },
    { source: "LLM", submittedOn: on, version: foldVersions(records).current(), defs: foldDefinitions(records, config.ruler), ruler: config.ruler, stats: config.ruler.stats });
}

/** Submits a proposal and passes G0 and G1 (with `prediction`) on `on`, outside any runner segment. */
function submit(records: LedgerRecord[], draft: Omit<ProposalDraft, "basis" | "hypothesis">, on: IsoDate, prediction: Prediction = FAR): Proposal {
  const p = propose(records, draft, on);
  appendTo(records, [{ type: "ProposalSubmitted", payload: { proposal: p } }, verdict(p, "G0", on), verdict(p, "G1", on, prediction)]);
  return p;
}

/** A global promotion written by hand (no tracked proposal): the body, the version effective on `effective`, the Promotion. */
function promoteByHand(records: LedgerRecord[], scope: "state_rules" | "allocation_config", kind: "state_rules" | "allocation_config", body: unknown, effective: IsoDate): void {
  const cur = foldVersions(records).current();
  const newDef = kind === "state_rules" ? { kind, ruleVersion: stateRulesVersion(body as StateRules) } as const : { kind, configHash: defHashOf(kind, body) } as const;
  const v = promoteScope(cur, scope, newDef, { proposalId: `p-hand-${scope}`, effectiveDate: effective });
  appendTo(records, [
    { type: "DefinitionStored", payload: { defHash: defHashOf(kind, body), kind, body } },
    { type: "VersionRegistered", payload: v },
    { type: "Promotion", payload: { proposalId: `p-hand-${scope}`, scope, fromVersionId: cur.versionId, toVersionId: v.versionId, effectiveDate: effective } },
  ]);
}

// The challenger buys every security every day; prices only rise, so it beats the incumbent on most days.
const LOCAL_DRAFT = { scope: SCOPE, operator: "param_patch", diff: { params: { minBoards: 0 } } } as const;
const inflightOf = (records: readonly LedgerRecord[], p: Proposal): InFlight => foldInFlight(records).find((f) => f.proposal.proposalId === p.proposalId)!;
const withoutId = (v: GateVerdict): Omit<GateVerdict, "proposalId"> => { const { proposalId: _id, ...rest } = v; return rest; };

/**
 * Runner days FORWARD[0..lastDay]. The local challenger registers on day 10 (FORWARD[9]); `hook(i, records)` runs after
 * day i's segment (a hand-written promotion). Returns every day's events too.
 */
function runWorld(rules: StateRules, lastDay: number, hook: (i: number, records: LedgerRecord[]) => void = () => {}): { records: LedgerRecord[]; p: Proposal; days: LedgerEvent[][] } {
  const records: LedgerRecord[] = [];
  appendTo(records, genesis(rules));
  let p: Proposal | null = null;
  const days: LedgerEvent[][] = [];
  for (let i = 0; i <= lastDay; i++) {
    const events = stepDay(records, FORWARD[i]!, CONFIG, ports(FORWARD[i]!));
    days.push(events);
    appendTo(records, events);
    if (i === 9) p = submit(records, LOCAL_DRAFT, FORWARD[9]!);
    hook(i, records);
  }
  return { records, p: p!, days };
}

/** The records of day `i` up to and including its last EvidenceRecomputed (the recompute, before the day's own facts). */
function throughRecompute(before: readonly LedgerRecord[], events: readonly LedgerEvent[]): LedgerRecord[] {
  const k = events.findLastIndex((e) => e.type === "EvidenceRecomputed");
  assert.ok(k >= 0, `an EvidenceRecomputed among ${events.map((e) => e.type).join(",")}`);
  const out = [...before];
  appendTo(out, events.slice(0, k + 1));
  return out;
}

const PROMOTE_AFTER = 29, EFFECTIVE = 30, LAST = 59; // promotion written after day 30 (FORWARD[29]), in force from day 31

const promoted = runWorld(STATE_RULES_V1, LAST, (i, records) => {
  if (i === PROMOTE_AFTER) promoteByHand(records, "state_rules", "state_rules", RULES_NEW, FORWARD[EFFECTIVE]!);
});

test("Review Focus 2: recomputed local evidence equals a from-scratch run on the new incumbent", () => {
  const { records, p, days } = promoted;
  // (0) The recompute is not vacuous: on the effective day the pair before and after the recompute differ.
  const prior = records.slice(0, records.findIndex((r) => r.type === "SegmentStarted" && r.payload.date === FORWARD[EFFECTIVE]));
  const before = challengerSeries(inflightOf(prior, p), prior, p.submittedOn);
  const recomputedRecords = throughRecompute(prior, days[EFFECTIVE]!);
  const after = challengerSeries(inflightOf(recomputedRecords, p), recomputedRecords, p.submittedOn);
  assert.ok(before.challenger.length > 0 && after.challenger.length > 0, "both pairs have days");
  assert.notDeepEqual(after.challenger.map((d) => d.date), before.challenger.map((d) => d.date), "the new labels change the counted days");
  const recomputed = days[EFFECTIVE]!.flatMap((e) => (e.type === "EvidenceRecomputed" ? [e.payload] : []));
  assert.equal(recomputed.length, 1);
  const was = new Set(before.challenger.map((d) => d.date)), now = new Set(after.challenger.map((d) => d.date));
  const changed = [...was].filter((d) => !now.has(d)).length + [...now].filter((d) => !was.has(d)).length;
  assert.deepEqual(recomputed[0], {
    proposalId: p.proposalId, date: FORWARD[EFFECTIVE], reason: "GLOBAL_PROMOTION", baseVersionId: foldVersions(records).at(FORWARD[EFFECTIVE]!).versionId,
    ruleVersion: V2, days: changed,
  });
  assert.ok(changed > 0);

  // (1) A ledger that had the new rules from its genesis, the same challenger registered on the same day.
  const scratch = runWorld(RULES_NEW, LAST);
  const a = challengerSeries(inflightOf(records, p), records, p.submittedOn);
  const b = challengerSeries(inflightOf(scratch.records, scratch.p), scratch.records, scratch.p.submittedOn);
  assert.ok(a.challenger.length > after.challenger.length, "the pair kept growing after the recompute");
  assert.deepEqual(a.challenger, b.challenger);
  assert.deepEqual(a.incumbent, b.incumbent);
  assert.equal(a.diffSignals, b.diffSignals);
  assert.deepEqual(a.observed, b.observed);
  const g2 = (rs: readonly LedgerRecord[], q: Proposal): GateVerdict => {
    const v = rs.findLast((r) => r.type === "GateVerdict" && r.payload.proposalId === q.proposalId && r.payload.date === FORWARD[LAST]);
    assert.ok(v?.type === "GateVerdict", "a verdict on day 60");
    return v.payload;
  };
  assert.equal(g2(records, p).gate, "G2");
  assert.deepEqual(withoutId(g2(records, p)), withoutId(g2(scratch.records, scratch.p)));
  // Under the old rules the day-60 pair would differ from the scratch one.
  const stale = challengerSeries(inflightOf(prior, p), prior, p.submittedOn);
  assert.notDeepEqual(stale.challenger.map((d) => d.date), b.challenger.filter((d) => d.date <= FORWARD[EFFECTIVE - 1]!).map((d) => d.date));
});

test("old labels are kept and new labels carry the new rule version", () => {
  const { records } = promoted;
  const byDate = new Map<IsoDate, string[]>();
  for (const r of records) if (r.type === "MarketStateLabeled") byDate.set(r.payload.date, [...(byDate.get(r.payload.date) ?? []), r.payload.ruleVersion]);
  for (const [i, d] of FORWARD.slice(0, LAST + 1).entries()) {
    assert.deepEqual(byDate.get(d), i < EFFECTIVE ? [V1, V2] : [V2], d);
  }
  // Same date, two labels with different versions; V1 calls every day UNKNOWN, the new rules do not.
  const d5 = records.filter((r) => r.type === "MarketStateLabeled" && r.payload.date === FORWARD[5]);
  assert.deepEqual(d5.map((r) => r.type === "MarketStateLabeled" && r.payload.ruleVersion), [V1, V2]);
  assert.ok([...labelsFor(records, V1).values()].every((s) => s === "UNKNOWN"));
  assert.ok([...labelsFor(records, V2).values()].some((s) => s !== "UNKNOWN"));
  // The relabels sit right after the effective day's SegmentStarted, in date order, before the recompute.
  const types = promoted.days[EFFECTIVE]!.map((e) => e.type);
  assert.deepEqual(types.slice(0, EFFECTIVE + 2), ["SegmentStarted", ...Array(EFFECTIVE).fill("MarketStateLabeled"), "EvidenceRecomputed"]);
  // Every runner day after the promotion is labelled once, with the rule version in force (no relabel needed).
  for (const events of promoted.days.slice(EFFECTIVE + 1)) {
    assert.deepEqual(events.filter((e) => e.type === "MarketStateLabeled").map((e) => e.type === "MarketStateLabeled" && e.payload.ruleVersion), [V2]);
  }
});

test("after the relabel, allocation cells and the proposer's visible outcomes take the labels in force, not the signals' own", () => {
  const { records } = promoted;
  const v2 = labelsFor(records, V2);
  // The incumbent's signals before the effective day were emitted under V1 (UNKNOWN); each of its signal days is a
  // limit-up day, CLIMAX under V2. (The challenger's hash is not stored, so its outcomes are no playbook result here.)
  const base = reg.entries[0]!.compiled!.playbookHash;
  const signals = records.flatMap((r) => (r.type === "SignalEmitted" && r.payload.playbookHash === base ? [r.payload] : []));
  assert.ok(signals.some((x) => x.state.state === "UNKNOWN") && signals.every((x) => v2.get(x.signalDate) === "CLIMAX"));
  const split = buildSplit(SPLIT_DAYS, CONFIG.ruler.split);
  const vis = visibleLabels(records, split, V2);
  assert.ok([...vis.keys()].every((d) => split.roleOf(d) === "FORWARD_PUBLIC") && vis.size < v2.size, "visible days only");
  const outs = visibleOutcomes(records, [], split, vis);
  assert.ok(outs.length > 0 && outs.every((o) => o.state === "CLIMAX"));
  assert.ok(visibleOutcomes(records, [], split).some((o) => o.state === "UNKNOWN"), "without the labels the stale state shows");
  // The aggregate counts the challenger's every-day signals too: under V2 their days are CLIMAX or CHAOS, never UNKNOWN.
  assert.deepEqual(Object.keys(visibleAggregate(records, split, vis).byPlaybookState).sort(), ["R05-D-a|CHAOS", "R05-D-a|CLIMAX"]);
  assert.ok(Object.keys(visibleAggregate(records, split).byPlaybookState).includes("R05-D-a|UNKNOWN"));
  const cur = foldVersions(records).current(), was = cur.scopes[SCOPE]!;
  assert.ok(was.kind === "playbook");
  const active = promoteScope(cur, SCOPE, { ...was, status: "active" }, { proposalId: "p-act", effectiveDate: FORWARD[LAST]! });
  const cells = allocationEvidence(records, active, foldDefinitions(records, CONFIG.ruler), new Map(), v2);
  assert.deepEqual(cells.filter((c) => c.returns.length > 0).map((c) => c.state), ["CLIMAX"]);
  assert.equal(cells.find((c) => c.state === "UNKNOWN")!.returns.length, 0);
});

// ---- Fix round 1 ----

test("fix 1 (I2): a signal emitted on a sealed day and decided in a public week is not admitted — nor its label, nor its state", () => {
  const split = buildSplit(SPLIT_DAYS, CONFIG.ruler.split);
  const k = SPLIT_DAYS.findIndex((d, i) => d > "2027-01-01" && split.roleOf(d) === "FORWARD_SEALED" && split.roleOf(SPLIT_DAYS[i + 1]!) === "FORWARD_PUBLIC");
  const sealed = SPLIT_DAYS[k]!, publicDay = SPLIT_DAYS[k + 1]!, publicSignal = SPLIT_DAYS[k + 2]!;
  const signal = (id: string, signalDate: IsoDate, decisionDate: IsoDate, state: MarketState): LedgerEvent[] => [
    { type: "SignalEmitted", payload: {
      signalId: id, playbookId: "R05-D-a", playbookHash: reg.entries[0]!.compiled!.playbookHash, code: A, signalDate, decisionDate, priority: 1,
      entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
      state: { state, ruleVersion: V2 }, snapshotId: "s", env: "shadow",
    } },
    { type: "OutcomeSettled", payload: {
      signalId: id, rulerHash: "r", profile: "base", status: "FILLED", fillModel: null, entry: null, exit: null, blockedDays: 0,
      corporateActionFactor: 1, r: 0.01, b: null, a: null, tags: ["T"], touchedDates: [decisionDate, decisionDate],
    } },
  ];
  const records: LedgerRecord[] = [];
  appendTo(records, [
    ...genesis(STATE_RULES_V1),
    { type: "MarketStateLabeled", payload: { date: sealed, state: "RETREAT", candidate: "RETREAT", ruleVersion: V2 } },
    { type: "MarketStateLabeled", payload: { date: publicSignal, state: "CLIMAX", candidate: "CLIMAX", ruleVersion: V2 } },
    ...signal("hidden", sealed, publicDay, "RETREAT"), ...signal("shown", publicSignal, SPLIT_DAYS[k + 3]!, "CLIMAX"),
  ]);
  // Its result touches only the public decision day: admission by touchedDates alone would have let it through.
  assert.equal(visibilityOf(split, [publicDay]), "FORWARD_PUBLIC");
  const labels = visibleLabels(records, split, V2);
  assert.deepEqual([...labels], [[publicSignal, "CLIMAX"]], "the sealed day's label is not handed out");
  assert.deepEqual([...visibleFilled(records, split, labels).values()].flat().map((f) => [f.signalId, f.state]), [["shown", "CLIMAX"]]);
  assert.deepEqual(visibleAggregate(records, split, labels), { byPlaybookState: { "R05-D-a|CLIMAX": { signals: 1, filled: 1, sumR: 0.01, tags: { T: 1 } } }, days: 1 });
  assert.deepEqual(visibleOutcomes(records, [], split, labels).map((o) => o.state), ["CLIMAX"]);
  assert.ok(!JSON.stringify(visibleOutcomes(records, [], split)).includes("RETREAT"), "nor the state it was emitted with");
});

test("fix 1 (M2): with labels, a forward signal without a label of the rules in force throws; a development-ledger signal keeps its state", () => {
  const { records } = promoted;
  const split = buildSplit(SPLIT_DAYS, CONFIG.ruler.split);
  const vis = visibleLabels(records, split, V2);
  const missing = new Map([...vis].slice(1));
  assert.throws(() => visibleAggregate(records, split, missing), VisibleLabelError);
  const cur = foldVersions(records).current(), was = cur.scopes[SCOPE]!;
  assert.ok(was.kind === "playbook");
  const active = promoteScope(cur, SCOPE, { ...was, status: "active" }, { proposalId: "p-act", effectiveDate: FORWARD[LAST]! });
  const all = labelsFor(records, V2);
  const firstSignal = records.find((r) => r.type === "SignalEmitted" && r.payload.playbookHash === was.playbookHash)!;
  assert.ok(firstSignal.type === "SignalEmitted");
  const partial = new Map([...all].filter(([d]) => d !== firstSignal.payload.signalDate));
  assert.throws(() => allocationEvidence(records, active, foldDefinitions(records, CONFIG.ruler), new Map(), partial), /no label of the rules in force/);
  // A DEV signal (a development ledger) has no forward label and keeps its own state.
  const devDay = SPLIT_DAYS.find((d) => split.roleOf(d) === "DEV" && split.roleOf(SPLIT_DAYS[SPLIT_DAYS.indexOf(d) + 1]!) === "DEV")!;
  const dev: LedgerRecord[] = [];
  appendTo(dev, [
    { type: "SignalEmitted", payload: { ...firstSignal.payload, signalId: "dev-1", signalDate: devDay, decisionDate: SPLIT_DAYS[SPLIT_DAYS.indexOf(devDay) + 1]!, state: { state: "REPAIR", ruleVersion: V1 } } },
    { type: "OutcomeSettled", payload: { signalId: "dev-1", rulerHash: "r", profile: "base", status: "FILLED", fillModel: null, entry: null, exit: null, blockedDays: 0, corporateActionFactor: 1, r: 0.02, b: null, a: null, tags: [], touchedDates: null } },
  ]);
  assert.deepEqual(Object.keys(visibleAggregate(dev, split, vis).byPlaybookState), ["R05-D-a|REPAIR"]);
});

test("fix 1 (M1): on the effective day the arms read the previous day with the rules in force on it, as its instruction was built", () => {
  const { records, days } = promoted;
  const P = FORWARD[EFFECTIVE - 1]!, E = FORWARD[EFFECTIVE]!;
  assert.equal(labelsFor(records, V1).get(P), "UNKNOWN");
  assert.notEqual(labelsFor(records, V2).get(P), "UNKNOWN", "the relabel changed day P's state");
  const cashOn = (D: IsoDate) => days.flat().find((e) => e.type === "ArmDayScored" && e.payload.armId === "arm:cash" && e.payload.decisionDate === D);
  const onE = cashOn(E);
  assert.ok(onE?.type === "ArmDayScored" && onE.payload.state === "UNKNOWN", "decision day E: the V1 label of P, in force on P");
  const onNext = cashOn(FORWARD[EFFECTIVE + 1]!);
  assert.ok(onNext?.type === "ArmDayScored" && onNext.payload.state === labelsFor(records, V2).get(E), "from then on the V2 labels");
});

test("an allocation_config promotion leaves local statistics unchanged", () => {
  const config: AllocationConfig = { ...ALLOCATION_CONFIG_INITIAL, onThreshold: 0.55 };
  const run = runWorld(STATE_RULES_V1, 16, (i, records) => {
    if (i === 14) promoteByHand(records, "allocation_config", "allocation_config", config, FORWARD[15]!);
  });
  const prior = run.records.slice(0, run.records.findIndex((r) => r.type === "SegmentStarted" && r.payload.date === FORWARD[15]));
  const events = run.days[15]!;
  assert.ok(!events.some((e) => e.type === "MarketStateLabeled" && e.payload.date < FORWARD[15]!), "no relabel");
  const rec = events.flatMap((e) => (e.type === "EvidenceRecomputed" ? [e.payload] : []));
  assert.deepEqual(rec, [{
    proposalId: run.p.proposalId, date: FORWARD[15], reason: "GLOBAL_PROMOTION", baseVersionId: foldVersions(run.records).at(FORWARD[15]!).versionId, ruleVersion: V1, days: 0,
  }]);
  const after = throughRecompute(prior, events);
  assert.deepEqual(challengerSeries(inflightOf(after, run.p), after, run.p.submittedOn), challengerSeries(inflightOf(prior, run.p), prior, run.p.submittedOn));
});

test("a rollback of the state rules relabels only the days the restored rules have not labelled, and recomputes as GLOBAL_ROLLBACK", () => {
  const run = runWorld(STATE_RULES_V1, 20, (i, records) => {
    if (i === 12) promoteByHand(records, "state_rules", "state_rules", RULES_NEW, FORWARD[13]!);
    if (i === 16) {
      const cur = foldVersions(records).current();
      const v = rollbackScope(cur, "state_rules", { effectiveDate: FORWARD[17]!, proposalId: null });
      appendTo(records, [{ type: "VersionRegistered", payload: v }, { type: "Rollback", payload: { scope: "state_rules", fromVersionId: cur.versionId, toVersionId: v.versionId, effectiveDate: FORWARD[17]!, cause: "OBSERVATION", proposalId: null } }]);
    }
  });
  const relabelled = run.days[17]!.flatMap((e) => (e.type === "MarketStateLabeled" && e.payload.date < FORWARD[17]! ? [[e.payload.date, e.payload.ruleVersion]] : []));
  assert.deepEqual(relabelled, FORWARD.slice(13, 17).map((d) => [d, V1]), "only the days labelled under the new rules alone");
  const rec = run.days[17]!.flatMap((e) => (e.type === "EvidenceRecomputed" ? [e.payload] : []));
  assert.equal(rec.length, 1);
  assert.deepEqual([rec[0]!.reason, rec[0]!.ruleVersion], ["GLOBAL_ROLLBACK", V1]);
  assert.ok(rec[0]!.days > 0, "back to V1 the UNKNOWN days count again");
  // The day-21 pair equals a run that never left V1.
  const never = runWorld(STATE_RULES_V1, 20);
  assert.deepEqual(challengerSeries(inflightOf(run.records, run.p), run.records, run.p.submittedOn),
    challengerSeries(inflightOf(never.records, never.p), never.records, never.p.submittedOn));
});

test("relabelEvents labels each earlier labelled day lacking the version, in date order; it refuses a labeler of another version", () => {
  const records: LedgerRecord[] = [];
  const label = (date: IsoDate, ruleVersion: string): LedgerEvent => ({ type: "MarketStateLabeled", payload: { date, state: "UNKNOWN", candidate: "UNKNOWN", ruleVersion } });
  appendTo(records, [label(DAYS[2]!, V1), label(DAYS[1]!, V1), label(DAYS[1]!, V2), label(DAYS[3]!, V1), label(DAYS[4]!, V1)]);
  const asked: IsoDate[] = [];
  const labeler: StateLabeler = { ruleVersion: V2, label: (date) => { asked.push(date); return { date, state: "CHAOS", candidate: "CHAOS", ruleVersion: V2 }; } };
  const out = relabelEvents(records, V2, labeler, DAYS[3]!);
  assert.deepEqual(out.map((l) => l.date), [DAYS[2], DAYS[3]]);
  assert.deepEqual(asked, [DAYS[2], DAYS[3]]);
  assert.ok(out.every((l) => l.ruleVersion === V2 && l.state === "CHAOS"));
  assert.throws(() => relabelEvents(records, V1, labeler, DAYS[3]!), /labeler/);
  assert.deepEqual([...labelsFor(records, V2)], [[DAYS[1], "UNKNOWN"]]);
});

test("recomputeInFlight covers local proposals in G2 or OBSERVATION only, and refuses a local cause", () => {
  const { records, p } = promoted;
  const promo = records.find((r) => r.type === "Promotion" && r.payload.scope === "state_rules")!;
  assert.ok(promo.type === "Promotion");
  const atEffective = records.slice(0, records.findIndex((r) => r.type === "EvidenceRecomputed"));
  const out = recomputeInFlight(atEffective, promo.payload, FORWARD[EFFECTIVE]!);
  assert.deepEqual(out.map((e) => e.proposalId), [p.proposalId]);
  // A global proposal in G2 is not recomputed (its evidence is its own challenger arm).
  const g = propose(atEffective, { scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { onThreshold: 0.55 } } }, FORWARD[EFFECTIVE]!);
  const withG = [...atEffective];
  appendTo(withG, [{ type: "ProposalSubmitted", payload: { proposal: g } }, verdict(g, "G0", FORWARD[EFFECTIVE]!), verdict(g, "G1", FORWARD[EFFECTIVE]!, WIDE)]);
  assert.deepEqual(recomputeInFlight(withG, promo.payload, FORWARD[EFFECTIVE]!).map((e) => e.proposalId), [p.proposalId]);
  assert.throws(() => recomputeInFlight(atEffective, { ...promo.payload, scope: SCOPE }, FORWARD[EFFECTIVE]!), /global/);
});

// ---- Carried from E4 Task 6: a state_rules promotion through stepDay no longer throws the day after ----

const tmp = mkdtempSync(join(tmpdir(), "recompute-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

function writeSegment(dir: string, date: IsoDate, events: readonly LedgerEvent[], after: readonly LedgerRecord[]): LedgerRecord[] {
  mkdirSync(dir, { recursive: true });
  const last = after.at(-1);
  const w = LedgerWriter.create(segmentPath(dir, date), last === undefined ? undefined : { prevHash: last.hash, firstSeq: last.seq + 1 });
  const out = events.map((e) => w.append(e));
  w.commit();
  return out;
}

test("a state_rule_patch promoted through G2 relabels on its effective day; stepDay runs three more days and verify passes", () => {
  const stats: StatsConfig = { ...STATS, g2WithReplay: { ...STATS.g2WithReplay, minDays: 2, minDiffSignals: 0, checkInterval: 1, maxDays: 10 } };
  const config: EvolutionConfig = { ...CONFIG, ruler: { ...CONFIG.ruler, stats } };
  const dir = join(tmp, "state-rules");
  const gen = genesis(STATE_RULES_V1, config);
  const genRecords = encodeSegment(gen, "0".repeat(64), 1).records;
  const p = propose(genRecords, { scope: "state_rules", operator: "state_rule_patch", diff: { rules: RULES_PATCH } }, GENESIS, config);
  assert.ok(p.newDef.kind === "state_rules" && p.newDef.ruleVersion === V2);
  // A local challenger in flight too, so the effective day recomputes it. Both ride in the genesis segment (not recomputed).
  const local = propose(genRecords, LOCAL_DRAFT, GENESIS, config);
  const records = writeSegment(dir, GENESIS, [
    ...gen, { type: "ProposalSubmitted", payload: { proposal: p } }, verdict(p, "G0", GENESIS), verdict(p, "G1", GENESIS, WIDE),
    { type: "ProposalSubmitted", payload: { proposal: local } }, verdict(local, "G0", GENESIS), verdict(local, "G1", GENESIS, WIDE),
  ], []);
  let promotedOn: number | null = null;
  for (let i = 0; i < FORWARD.length && (promotedOn === null || i <= promotedOn + 4); i++) {
    const D = FORWARD[i]!;
    records.push(...writeSegment(dir, D, stepDay(records, D, config, ports(D, config)), records));
    if (promotedOn === null && records.some((r) => r.type === "Promotion" && r.payload.proposalId === p.proposalId)) promotedOn = i;
  }
  assert.ok(promotedOn !== null, `promoted (G2: ${records.flatMap((r) => (r.type === "GateVerdict" && r.payload.gate === "G2" ? [r.payload.reasons.join("+")] : [])).join(", ")})`);
  const effective = FORWARD[promotedOn + 1]!;
  assert.equal(foldVersions(records).at(effective).scopes.state_rules?.kind === "state_rules" && (foldVersions(records).at(effective).scopes.state_rules as { ruleVersion: string }).ruleVersion, V2);
  // The effective day relabelled every earlier runner day with the new rules; every later day labels with them.
  const labelled = records.filter((r) => r.type === "MarketStateLabeled" && r.payload.ruleVersion === V2).map((r) => r.type === "MarketStateLabeled" && r.payload.date);
  assert.deepEqual(labelled, FORWARD.slice(0, promotedOn + 5));
  assert.equal(foldInFlight(records).find((f) => f.proposal.proposalId === p.proposalId)!.phase, "OBSERVATION");
  const rec = records.filter((r) => r.type === "EvidenceRecomputed");
  assert.deepEqual(rec.map((r) => r.type === "EvidenceRecomputed" && [r.payload.proposalId, r.payload.date, r.payload.reason, r.payload.ruleVersion]),
    [[local.proposalId, effective, "GLOBAL_PROMOTION", V2]]);
  assert.deepEqual(verifyEvolution(dir, config, (D) => ports(D, config)), { ok: true, firstMismatch: null, reason: null });
});

// ---- Carried from E4 Task 6 (minor): the first observation table continues the replaced config's live trajectory ----

test("the first OBSERVATION challenger table continues the live table, not the challenger's G2 trajectory (§11.4)", () => {
  const records: LedgerRecord[] = [];
  const pb = def("R05-D-x"), hash = playbookHash(pb);
  const oldHash = defHashOf("allocation_config", ALLOCATION_CONFIG_INITIAL);
  const add = (...events: LedgerEvent[]) => { for (const e of events) validateEvent(e); appendTo(records, events); };
  add({ type: "DefinitionStored", payload: { defHash: hash, kind: "playbook", body: pb } },
    { type: "DefinitionStored", payload: { defHash: defHashOf("state_rules", STATE_RULES_V1), kind: "state_rules", body: STATE_RULES_V1 } },
    { type: "DefinitionStored", payload: { defHash: oldHash, kind: "allocation_config", body: ALLOCATION_CONFIG_INITIAL } });
  const g: VersionRegistered = genesisVersion({
    scopes: {
      "playbook:R05-D-x": { kind: "playbook", playbookId: "R05-D-x", playbookHash: hash, status: "active" },
      state_rules: { kind: "state_rules", ruleVersion: V1 }, allocation_config: { kind: "allocation_config", configHash: oldHash }, agent: { kind: "agent", configHash: null },
    },
    rulerHash: CONFIG.rulerHash, riskPolicyVersion: "risk-paper-v0", effectiveDate: DAYS[0]!,
  });
  add({ type: "VersionRegistered", payload: g });
  const p = propose(records, { scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { onThreshold: 0.55 } } }, DAYS[0]!);
  add({ type: "ProposalSubmitted", payload: { proposal: p } }, verdict(p, "G0", DAYS[0]!), verdict(p, "G1", DAYS[0]!, WIDE));
  const table = (share: number): AllocationState => ({ on: { "R05-D-x": { CLIMAX: true, UNKNOWN: true } }, shares: { "R05-D-x": { CLIMAX: share, UNKNOWN: share } } });
  const challengerG2 = table(0.9), live = table(0.1);
  // Day 1: the challenger's G2 table and the live one, both effective day 2; G2 promotes on day 2.
  add({ type: "ChallengerTableFrozen", payload: { proposalId: p.proposalId, effectiveDate: DAYS[2]!, table: challengerG2 } },
    { type: "AllocationFrozen", payload: { effectiveDate: DAYS[2]!, versionId: g.versionId, mode: "ADAPTIVE", adaptive: live, static: live, applied: live, configHash: oldHash, basis: { segment: DAYS[1]!, head: "h" } } },
    { type: "GateVerdict", payload: { proposalId: p.proposalId, gate: "G2", date: DAYS[2]!, outcome: "PROMOTE", reasons: [], stats: {}, alphaUsed: null, trialIndex: null, prediction: null } });
  assert.ok(p.newDef.kind === "allocation_config");
  const newConfig = { ...ALLOCATION_CONFIG_INITIAL, onThreshold: 0.55 };
  const v = promoteScope(g, "allocation_config", p.newDef, { proposalId: p.proposalId, effectiveDate: DAYS[3]! });
  add({ type: "DefinitionStored", payload: { defHash: p.newDef.configHash, kind: "allocation_config", body: newConfig } },
    { type: "VersionRegistered", payload: v },
    { type: "Promotion", payload: { proposalId: p.proposalId, scope: "allocation_config", fromVersionId: g.versionId, toVersionId: v.versionId, effectiveDate: DAYS[3]! } });
  const f = inflightOf(records, p);
  assert.equal(f.phase, "OBSERVATION");
  const defs = foldDefinitions(records, CONFIG.ruler);
  const first = challengerTables(records, f, { version: v, defs, effectiveDate: DAYS[3]!, replayPriors: new Map() });
  assert.ok(first !== null);
  const posteriors = cellPosteriors(allocationEvidence(records, v, defs, new Map()), ALLOCATION_CONFIG_INITIAL);
  const allowed = { "R05-D-x": [...pb.allowedStates] as MarketState[] };
  const fromLive = nextAllocation(live, posteriors, allowed, ALLOCATION_CONFIG_INITIAL);
  const fromChallenger = nextAllocation(challengerG2, posteriors, allowed, ALLOCATION_CONFIG_INITIAL);
  assert.notDeepEqual(fromLive, fromChallenger, "the two starting points lead to different tables");
  assert.deepEqual(first.table, fromLive);
  // The next observation table continues the first one.
  appendTo(records, [{ type: "ChallengerTableFrozen", payload: first }]);
  const second = challengerTables(records, f, { version: v, defs, effectiveDate: DAYS[4]!, replayPriors: new Map() });
  assert.deepEqual(second!.table, nextAllocation(first.table, posteriors, allowed, ALLOCATION_CONFIG_INITIAL));
});
