// E4 Task 6: the two G2 columns (WITH_REPLAY, NO_REPLAY) and challenger arms for global proposals. All data is synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { IsoDate } from "#data/types.ts";
import { ALLOCATION_CONFIG_INITIAL, cellPosteriors } from "#evaluation/allocation.ts";
import type { Prediction } from "#evaluation/decide.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import type { StateLabeler } from "#features/state-labeler.ts";
import { createStateLabeler } from "#features/state-labeler.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { validateEvent } from "#ledger/ledger.ts";
import type {
  AllocationFrozen, GateVerdict, LedgerEvent, LedgerRecord, MarketState, Outcome, PlaybookDayScore, Proposal, ProposalDraft, Signal, VersionRegistered,
} from "#ledger/types.ts";
import { playbookHash } from "#playbooks/compile.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { ADAPTIVE_ARM_ID, INCUMBENT_ARM_ID, STATIC_ARM_ID, devReplayPriors, freezeAllocation } from "#evolution/allocation-layer.ts";
import { challengerArmId, challengerArmScores, challengerSeries, challengerTables } from "#evolution/challenger-arms.ts";
import { testEvolutionConfig } from "#evolution/config.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import { advanceGates, foldInFlight, GateStateError } from "#evolution/gates.ts";
import type { InFlight } from "#evolution/gates.ts";
import { activationProposal, buildProposal } from "#evolution/proposals.ts";
import { pinStore } from "#evolution/runner-ports.ts";
import { devLedgerHead, emittingDefinitions, genesisEvents, stepDay } from "#evolution/step-day.ts";
import type { Ports } from "#evolution/step-day.ts";
import { trialIndex } from "#evolution/trials.ts";
import { encodeSegment } from "#evolution/verify.ts";
import { foldVersions, genesisVersion, promoteScope } from "#evolution/versions.ts";
import { BATCH, EMPTY_LOCAL_REPLAY, FORWARD, GENESIS, appendTo, makePorts, storeUpTo } from "./runner-fixture.ts";

const CONFIG = testEvolutionConfig();
const STATS: StatsConfig = CONFIG.ruler.stats;
const P: Prediction = { mean: [-0.001, 0.004], signalsPerDay: [0, 10], fillRate: [0, 1] };

const CAL: IsoDate[] = [];
for (let t = Date.parse("2026-01-05T00:00:00Z"); CAL.length < 120; t += 86_400_000) {
  const d = new Date(t);
  if (d.getUTCDay() % 6 !== 0) CAL.push(d.toISOString().slice(0, 10));
}
const next = (d: IsoDate): IsoDate => CAL[CAL.indexOf(d) + 1]!;
const prev = (d: IsoDate): IsoDate | null => CAL[CAL.indexOf(d) - 1] ?? null;

const pbDef = (id: string, allowedStates: MarketState[] = ["REPAIR", "EXPANSION"]): PlaybookDef => ({
  id, family: id.slice(0, 3), title: "t", sources: ["P0001"], dataTier: "D", allowedStates, params: { minBoards: 1 },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "",
});

function verdict(p: Proposal, gate: GateVerdict["gate"], outcome: GateVerdict["outcome"], date: IsoDate, prediction: Prediction | null = null): LedgerEvent {
  return { type: "GateVerdict", payload: { proposalId: p.proposalId, gate, date, outcome, reasons: [], stats: {}, alphaUsed: null, trialIndex: gate === "G1" ? 1 : null, prediction } };
}
function outcome(signalId: string, r = 0.01): Outcome {
  return {
    signalId, rulerHash: "r", profile: "base", status: "FILLED", fillModel: null, entry: null, exit: null, blockedDays: 0,
    corporateActionFactor: 1, r, b: null, a: null, tags: [], touchedDates: null,
  };
}

/** A small in-memory ledger: one playbook (stored definition), the V1 state rules and the initial allocation config. */
class World {
  records: LedgerRecord[] = [];
  private seq = 0;
  readonly def: PlaybookDef;
  readonly hash: string;
  readonly genesis: VersionRegistered;
  constructor(status: "shadow" | "active" = "active", allowed: MarketState[] = ["REPAIR", "EXPANSION"]) {
    this.def = pbDef("R05-D-x", allowed);
    this.hash = playbookHash(this.def);
    const allocHash = defHashOf("allocation_config", ALLOCATION_CONFIG_INITIAL);
    this.add({ type: "DefinitionStored", payload: { defHash: this.hash, kind: "playbook", body: this.def } });
    this.add({ type: "DefinitionStored", payload: { defHash: defHashOf("state_rules", STATE_RULES_V1), kind: "state_rules", body: STATE_RULES_V1 } });
    this.add({ type: "DefinitionStored", payload: { defHash: allocHash, kind: "allocation_config", body: ALLOCATION_CONFIG_INITIAL } });
    this.genesis = genesisVersion({
      scopes: {
        "playbook:R05-D-x": { kind: "playbook", playbookId: "R05-D-x", playbookHash: this.hash, status },
        state_rules: { kind: "state_rules", ruleVersion: stateRulesVersion(STATE_RULES_V1) },
        allocation_config: { kind: "allocation_config", configHash: allocHash },
        agent: { kind: "agent", configHash: null },
      },
      rulerHash: CONFIG.rulerHash, riskPolicyVersion: "risk-paper-v0", effectiveDate: CAL[0]!,
    });
    this.add({ type: "VersionRegistered", payload: this.genesis });
  }
  add(...events: LedgerEvent[]): void {
    for (const e of events) {
      validateEvent(e);
      this.records.push({ ...e, seq: this.seq, prevHash: "p", hash: `h${this.seq}` } as LedgerRecord);
      this.seq += 1;
    }
  }
  defs() {
    return foldDefinitions(this.records, CONFIG.ruler);
  }
  propose(draft: Omit<ProposalDraft, "basis" | "hypothesis">, source: Proposal["source"], on: IsoDate): Proposal {
    return buildProposal({ ...draft, hypothesis: { text: "h", direction: draft.operator === "ablate" ? "NONINFERIOR" : "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] } },
      { source, submittedOn: on, version: foldVersions(this.records).current(), defs: this.defs(), ruler: CONFIG.ruler, stats: STATS });
  }
  /** Submits and passes G0 (and G1 with a prediction for a WITH_REPLAY proposal) on `on`. */
  inG2(p: Proposal, on: IsoDate): void {
    this.add({ type: "ProposalSubmitted", payload: { proposal: p } }, verdict(p, "G0", "PASS", on));
    if (p.channel === "WITH_REPLAY") this.add(verdict(p, "G1", "PASS", on, P));
  }
  label(date: IsoDate, state: MarketState): void {
    this.add({ type: "MarketStateLabeled", payload: { date, state, candidate: state, ruleVersion: stateRulesVersion(STATE_RULES_V1) } });
  }
  day(hash: string, decisionDate: IsoDate, score: number, selected: string[]): void {
    for (const id of selected) this.add({ type: "OutcomeSettled", payload: outcome(id) });
    const payload: PlaybookDayScore = { playbookId: "R05-D-x", playbookHash: hash, decisionDate, profile: "base", status: "SCORED", score, selected };
    this.add({ type: "PlaybookDayScored", payload });
  }
  step(date: IsoDate): GateVerdict[] {
    const out = advanceGates({
      records: this.records, versions: foldVersions(this.records), stats: STATS, date, nextTradingDay: next,
      gatesPaused: false, promotionsPaused: false, slowLoopFrozen: false,
    });
    this.add(...out);
    return out.flatMap((e) => (e.type === "GateVerdict" ? [e.payload] : []));
  }
  inflight(p: Proposal): InFlight {
    return foldInFlight(this.records).find((f) => f.proposal.proposalId === p.proposalId)!;
  }
}

// ---- NO_REPLAY column ----

test("NO_REPLAY (human): G0 PASS goes straight to G2 without a prediction; a G1 verdict for it is a broken ledger", () => {
  const w = new World("shadow");
  const p = activationProposal({ scope: "playbook:R05-D-x", version: w.genesis, submittedOn: CAL[0]!, source: "HUMAN", basis: { ledgerRefs: [], tags: [], passages: [] }, stats: STATS });
  assert.equal(p.channel, "NO_REPLAY");
  w.inG2(p, CAL[0]!);
  assert.deepEqual([w.inflight(p).phase, w.inflight(p).prediction], ["G2", null]);
  assert.throws(() => foldInFlight([...w.records, { ...verdict(p, "G1", "PASS", CAL[1]!, P), seq: 99, prevHash: "p", hash: "x" } as LedgerRecord]), GateStateError);
});

test("NO_REPLAY: a constant daily difference of 0.01 is MIN_DURATION on day 15 and PROMOTE on day 20 (the E2 boundaries)", () => {
  const w = new World("shadow");
  const p = activationProposal({ scope: "playbook:R05-D-x", version: w.genesis, submittedOn: CAL[0]!, source: "HUMAN", basis: { ledgerRefs: [], tags: [], passages: [] }, stats: STATS });
  w.inG2(p, CAL[0]!);
  const byDay = new Map<number, GateVerdict>();
  for (let k = 1; k <= 20; k++) {
    w.day(w.hash, CAL[k]!, 0.01, [`s${k}`]);
    const v = w.step(CAL[k]!).find((x) => x.proposalId === p.proposalId && x.gate === "G2")!;
    byDay.set(k, v);
  }
  assert.deepEqual([byDay.get(15)!.outcome, byDay.get(15)!.reasons], ["CONTINUE", ["MIN_DURATION"]]);
  assert.deepEqual([byDay.get(20)!.outcome, byDay.get(20)!.reasons], ["PROMOTE", ["BOUNDARY_CROSSED"]]);
  assert.equal(byDay.get(20)!.alphaUsed, STATS.g2NoReplay.alpha);
  for (let k = 1; k < 20; k++) assert.notEqual(byDay.get(k)!.outcome, "PROMOTE", `day ${k}`);
});

// ---- Local challenger series ----

test("local: days whose signal-day label the playbook does not allow (RETREAT) are left out of the pair and of diffSignals", () => {
  const w = new World("active", ["REPAIR", "EXPANSION"]);
  const p = w.propose({ scope: "playbook:R05-D-x", operator: "param_patch", diff: { params: { minBoards: 2 } } }, "LLM", CAL[0]!);
  assert.ok(p.newDef.kind === "playbook");
  const newHash = p.newDef.playbookHash;
  w.inG2(p, CAL[0]!);
  const repair: IsoDate[] = [];
  for (let k = 1; k <= 12; k++) {
    const t = CAL[k]!, D = CAL[k + 1]!, state: MarketState = k % 3 === 0 ? "RETREAT" : "REPAIR";
    w.label(t, state);
    if (state === "REPAIR") repair.push(D);
    // RETREAT days carry a large difference that must not reach the statistic.
    w.day(w.hash, D, 0, [`o${k}`]);
    w.day(newHash, D, state === "RETREAT" ? 0.05 : 0.01, [`n${k}a`, `n${k}b`]);
  }
  const s = challengerSeries(w.inflight(p), w.records, CAL[0]!);
  assert.deepEqual(s.challenger.map((d) => d.date), repair);
  assert.deepEqual(s.incumbent.map((d) => d.date), repair);
  assert.ok(s.challenger.every((d) => d.score === 0.01));
  assert.ok(s.incumbent.every((d) => d.score === 0));
  // Symmetric difference of the selected codes (ids here): 1 old + 2 new per counted day.
  assert.equal(s.diffSignals, 3 * repair.length);
  assert.deepEqual(s.observed, { signalsPerDay: 2, fillRate: 1 });
});

test("ablate (decision 4): both sides equal for 30 days is non-inferior and PROMOTEs at the first look past the minimum", () => {
  const w = new World("active");
  const p = w.propose({ scope: "playbook:R05-D-x", operator: "ablate", diff: { target: { kind: "playbook" } } }, "SUBTRACTION_SCAN", CAL[0]!);
  assert.equal(p.channel, "WITH_REPLAY");
  w.inG2(p, CAL[0]!);
  // A retirement-style ablation scores the new side 0, so the incumbent scores 0 too: equal days, different selections.
  const vs: GateVerdict[] = [];
  for (let k = 1; k <= 30; k++) {
    w.label(CAL[k]!, "REPAIR");
    w.day(w.hash, CAL[k + 1]!, 0, [`o${k}`]);
    const v = w.step(CAL[k + 1]!).find((x) => x.proposalId === p.proposalId && x.gate === "G2");
    if (v === undefined) break; // promoted: now in OBSERVATION
    vs.push(v);
  }
  const promote = vs.findIndex((v) => v.outcome === "PROMOTE");
  assert.ok(promote >= 0, `verdicts: ${vs.map((v) => `${v.outcome}/${v.reasons.join("+")}`).join(", ")}`);
  assert.deepEqual(vs[promote]!.reasons, ["NONINFERIOR"]);
  assert.equal(vs[promote]!.stats.n, STATS.nonInferiority.minDays);
  assert.ok(vs.slice(0, promote).every((v) => v.outcome === "CONTINUE"));
});

test("ablate: a challenger below the incumbent by more than the margin is not promoted", () => {
  const w = new World("active");
  const p = w.propose({ scope: "playbook:R05-D-x", operator: "ablate", diff: { target: { kind: "playbook" } } }, "SUBTRACTION_SCAN", CAL[0]!);
  w.inG2(p, CAL[0]!);
  const outcomes = new Set<string>();
  for (let k = 1; k <= 30; k++) {
    w.label(CAL[k]!, "REPAIR");
    w.day(w.hash, CAL[k + 1]!, 0.002 + (k % 2) * 0.001, [`o${k}`]);
    for (const v of w.step(CAL[k + 1]!)) if (v.proposalId === p.proposalId) outcomes.add(v.outcome);
  }
  assert.ok(!outcomes.has("PROMOTE"), [...outcomes].join(","));
});

// ---- Global challengers ----

/** n FILLED returns alternating m ± 0.04 for the playbook in `state`, signal days CAL[1..n]: pPositive ≈ 0.58 for m 0.0025. */
function filledRows(w: World, n: number, m: number, state: MarketState): void {
  for (let i = 0; i < n; i++) {
    const signalId = `f${i}`, t = CAL[1 + i]!;
    const s: Signal = {
      signalId, playbookId: "R05-D-x", playbookHash: w.hash, code: `sh60000${i % 10}`, signalDate: t, decisionDate: next(t), priority: 1,
      entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
      state: { state, ruleVersion: stateRulesVersion(STATE_RULES_V1) }, snapshotId: "s", env: "shadow",
    };
    w.add({ type: "SignalEmitted", payload: s }, { type: "OutcomeSettled", payload: outcome(signalId, i % 2 === 0 ? m + 0.04 : m - 0.04) });
  }
}

test("allocation_config_patch: with onThreshold 0.55 a cell at pPositive 0.58 opens in the challenger table and stays closed for the incumbent", () => {
  const w = new World("active");
  filledRows(w, 10, 0.0025, "REPAIR");
  const D = CAL[12]!, t = CAL[11]!;
  const pRepair = cellPosteriors([{ playbookId: "x", family: "R05", state: "REPAIR", returns: Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? 0.0425 : -0.0375)) }],
    ALLOCATION_CONFIG_INITIAL).get("x|REPAIR")!.pPositive;
  assert.equal(pRepair.toFixed(2), "0.58");
  const p = w.propose({ scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { onThreshold: 0.55 } } }, "LLM", CAL[0]!);
  w.inG2(p, CAL[0]!);
  const version = foldVersions(w.records).current(), defs = w.defs();
  const incumbent = freezeAllocation({
    records: w.records, version, defs, config: ALLOCATION_CONFIG_INITIAL, configHash: defHashOf("allocation_config", ALLOCATION_CONFIG_INITIAL),
    mode: "ADAPTIVE", effectiveDate: D, basis: { segment: t, head: "h" }, replayPriors: new Map(),
  });
  assert.equal(incumbent.applied.on["R05-D-x"]?.REPAIR, false);
  w.add({ type: "AllocationFrozen", payload: incumbent });
  const c = challengerTables(w.records, w.inflight(p), { version, defs, effectiveDate: D, replayPriors: new Map() });
  assert.ok(c !== null);
  assert.equal(c.proposalId, p.proposalId);
  assert.equal(c.effectiveDate, D);
  assert.equal(c.table.on["R05-D-x"]?.REPAIR, true);
  assert.ok((c.table.shares["R05-D-x"]?.REPAIR ?? 0) > 0);
  // Only an allocation change has a table; nothing for a state-rule change or a proposal outside G2/OBSERVATION.
  const sr = w.propose({ scope: "state_rules", operator: "state_rule_patch", diff: { rules: { confirmDays: 3 } } }, "LLM", CAL[0]!);
  assert.equal(challengerTables(w.records, { proposal: sr, phase: "G2", registeredOn: CAL[0]!, prediction: P, promotedOn: null }, { version, defs, effectiveDate: D, replayPriors: new Map() }), null);
  assert.equal(challengerTables(w.records, { ...w.inflight(p), phase: "G1" }, { version, defs, effectiveDate: D, replayPriors: new Map() }), null);

  // The challenger arm scores by its own table and pairs with arm:incumbent; diffSignals = selected signals of the playbook
  // whose share differs between the arms.
  w.add({ type: "ChallengerTableFrozen", payload: c });
  w.label(t, "REPAIR");
  w.day(w.hash, D, 0.02, ["d1", "d2"]);
  w.add({ type: "ArmDayScored", payload: { armId: INCUMBENT_ARM_ID, decisionDate: D, profile: "base", state: "REPAIR", status: "SCORED", score: 0, components: [] } });
  const arms = challengerArmScores(w.records, w.inflight(p), [], () => { throw new Error("no relabel for an allocation change"); }, prev);
  assert.equal(arms.length, 1);
  const a = arms[0]!, share = c.table.shares["R05-D-x"]!.REPAIR!;
  assert.deepEqual([a.armId, a.decisionDate, a.state, a.status], [challengerArmId(p.proposalId), D, "REPAIR", "SCORED"]);
  assert.equal(a.armId, `arm:challenger:${p.proposalId}`);
  assert.deepEqual(a.components, [{ playbookId: "R05-D-x", share, score: 0.02 }]);
  assert.equal(a.score, share * 0.02);
  w.add({ type: "ArmDayScored", payload: a });
  assert.deepEqual(challengerArmScores(w.records, w.inflight(p), [], () => { throw new Error("x"); }, prev), [], "each arm day once");
  const s = challengerSeries(w.inflight(p), w.records, CAL[0]!);
  assert.deepEqual(s.challenger, [{ date: D, score: share * 0.02, complete: true }]);
  assert.deepEqual(s.incumbent, [{ date: D, score: 0, complete: true }]);
  assert.equal(s.diffSignals, 2);
  assert.deepEqual(s.observed, { signalsPerDay: 2, fillRate: 1 });
});

test("state_rule_patch: the challenger arm takes the incumbent's applied table and rows by the new rules' label", () => {
  const w = new World("active");
  const p = w.propose({ scope: "state_rules", operator: "state_rule_patch", diff: { rules: { confirmDays: 3 } } }, "LLM", CAL[0]!);
  assert.ok(p.newDef.kind === "state_rules");
  const newVersion = p.newDef.ruleVersion;
  w.inG2(p, CAL[0]!);
  const applied = { on: { "R05-D-x": { REPAIR: true, EXPANSION: false } }, shares: { "R05-D-x": { REPAIR: 0.5, EXPANSION: 0 } } };
  const frozen = (D: IsoDate): AllocationFrozen => ({
    effectiveDate: D, versionId: w.genesis.versionId, mode: "ADAPTIVE", adaptive: applied, static: applied, applied, configHash: "c", basis: { segment: prev(D)!, head: "h" },
  });
  // Days 2 and 3: the incumbent labels REPAIR; the new rules call day 1 REPAIR and day 2 RETREAT (no share).
  for (const k of [1, 2]) {
    w.label(CAL[k]!, "REPAIR");
    w.add({ type: "AllocationFrozen", payload: frozen(CAL[k + 1]!) });
    w.day(w.hash, CAL[k + 1]!, 0.02, [`x${k}`]);
  }
  const asked: string[] = [];
  const labelerFor = (v: string): StateLabeler => {
    asked.push(v);
    return { ruleVersion: v, label: (d) => ({ date: d, state: d === CAL[1] ? "REPAIR" : "RETREAT", candidate: "HOLD", ruleVersion: v }) };
  };
  const arms = challengerArmScores(w.records, w.inflight(p), [], labelerFor, prev);
  assert.ok(asked.length > 0 && asked.every((v) => v === newVersion));
  assert.deepEqual(arms.map((a) => [a.decisionDate, a.state, a.score, a.components.length]), [[CAL[2], "REPAIR", 0.01, 1], [CAL[3], "RETREAT", 0, 0]]);
});

test("a challenger arm is never scored before the proposal reaches G2 nor after it is DONE, and not for a local proposal", () => {
  const w = new World("active");
  const p = w.propose({ scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { onThreshold: 0.55 } } }, "LLM", CAL[0]!);
  const no = (): StateLabeler => { throw new Error("x"); };
  assert.deepEqual(challengerArmScores(w.records, { proposal: p, phase: "G1", registeredOn: CAL[0]!, prediction: null, promotedOn: null }, [], no, prev), []);
  assert.deepEqual(challengerArmScores(w.records, { proposal: p, phase: "DONE", registeredOn: CAL[0]!, prediction: null, promotedOn: null }, [], no, prev), []);
  const local = w.propose({ scope: "playbook:R05-D-x", operator: "param_patch", diff: { params: { minBoards: 2 } } }, "LLM", CAL[0]!);
  assert.deepEqual(challengerArmScores(w.records, { proposal: local, phase: "G2", registeredOn: CAL[0]!, prediction: P, promotedOn: null }, [], no, prev), []);
});

test("a local proposal in OBSERVATION keeps its replaced definition emitting, so new can be paired against old", () => {
  const w = new World("active");
  const p = w.propose({ scope: "playbook:R05-D-x", operator: "param_patch", diff: { params: { minBoards: 2 } } }, "LLM", CAL[0]!);
  assert.ok(p.newDef.kind === "playbook");
  const newHash = p.newDef.playbookHash, defs = w.defs();
  const promoted = promoteScope(w.genesis, p.scope, p.newDef, { proposalId: p.proposalId, effectiveDate: CAL[1]! });
  const f: InFlight = { proposal: p, phase: "OBSERVATION", registeredOn: CAL[0]!, prediction: P, promotedOn: CAL[0]! };
  const resolve = () => ({ playbookHash: newHash }) as never;
  const hashes = (fs: InFlight[], prevOf?: (q: Proposal) => string | null) => emittingDefinitions(promoted, fs, {
    ...defs, playbook: (h: string) => (h === newHash ? ({ playbookHash: newHash } as never) : defs.playbook(h)),
  }, resolve, prevOf).map((c) => c.playbookHash).sort();
  assert.deepEqual(hashes([f], () => w.hash), [newHash, w.hash].sort());
  assert.deepEqual(hashes([{ ...f, phase: "DONE" }], () => w.hash), [newHash]);
});

// ---- stepDay: NO_REPLAY skips G1; ChallengerTableFrozen every day; challenger arms never touch live outputs ----

const reg = buildRegistry(BATCH);
const lock = makeLock(reg, stateRulesVersion(STATE_RULES_V1), "t", GENESIS);
const hashA = reg.entries[0]!.compiled!.playbookHash;
const fake = (event: LedgerEvent, k: number): LedgerRecord => ({ ...event, seq: k + 1, prevHash: "0".repeat(64), hash: `dev-${k}` } as LedgerRecord);
/** Development-ledger results of R05-D-a: priors that open its cells in the allocation table. */
const DEV_LEDGER: LedgerRecord[] = (() => {
  const out: LedgerEvent[] = [];
  const devDays = ["2019-03-04", "2019-03-05", "2019-03-06", "2019-03-07", "2019-03-08", "2019-03-11", "2019-03-12", "2019-03-13", "2019-03-14",
    "2019-03-15", "2019-03-18", "2019-03-19", "2019-03-20", "2019-03-21", "2019-03-22"];
  devDays.forEach((d, i) => {
    const selected: string[] = [];
    for (const code of ["sh600001", "sh600002"]) {
      const signalId = `dev-${d}-${code}`;
      selected.push(signalId);
      out.push({
        type: "SignalEmitted", payload: {
          signalId, playbookId: "R05-D-a", playbookHash: hashA, code, signalDate: d, decisionDate: devDays[i + 1] ?? "2019-03-25", priority: 1,
          entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
          state: { state: "UNKNOWN", ruleVersion: "none" }, snapshotId: "dev", env: "replay",
        },
      }, { type: "OutcomeSettled", payload: { ...outcome(signalId, code === "sh600001" ? 0.05 : -0.01), rulerHash: CONFIG.rulerHash, fillModel: "D_OPEN_APPROX", touchedDates: [d, d] } });
    }
    out.push({ type: "PlaybookDayScored", payload: { playbookId: "R05-D-a", playbookHash: hashA, decisionDate: d, profile: "base", status: "SCORED", score: 0.02, selected } });
  });
  return out.map(fake);
})();

const ports = (D: IsoDate, over: Partial<Ports> = {}): Ports => makePorts(CONFIG, D, {
  devLedger: DEV_LEDGER, labelerFor: (rules) => createStateLabeler(pinStore(storeUpTo(D), D), rules), ...over,
});

/** Genesis and runner days through FORWARD[k], with R05-D-a made active from FORWARD[1]. */
function runnerWorld(k: number): LedgerRecord[] {
  const records: LedgerRecord[] = [];
  appendTo(records, genesisEvents({
    registry: reg, lock, config: CONFIG, effectiveDate: GENESIS, stateRuleVersion: stateRulesVersion(STATE_RULES_V1),
    datasetHash: pinStore(storeUpTo(GENESIS), GENESIS).datasetHash, devLedgerHead: devLedgerHead(DEV_LEDGER),
  }));
  appendTo(records, stepDay(records, FORWARD[0]!, CONFIG, ports(FORWARD[0]!)));
  const cur = foldVersions(records).current(), was = cur.scopes["playbook:R05-D-a"]!;
  assert.ok(was.kind === "playbook");
  appendTo(records, [{ type: "VersionRegistered", payload: promoteScope(cur, "playbook:R05-D-a", { ...was, status: "active" }, { proposalId: "p-hand", effectiveDate: FORWARD[1]! }) }]);
  for (let i = 1; i <= k; i++) appendTo(records, stepDay(records, FORWARD[i]!, CONFIG, ports(FORWARD[i]!)));
  return records;
}
const BASE = runnerWorld(3);

function submitted(records: LedgerRecord[], draft: Omit<ProposalDraft, "basis" | "hypothesis">, source: Proposal["source"], on: IsoDate): Proposal {
  const p = buildProposal({ ...draft, hypothesis: { text: "h", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] } },
    { source, submittedOn: on, version: foldVersions(records).current(), defs: foldDefinitions(records, CONFIG.ruler), ruler: CONFIG.ruler, stats: STATS });
  const events: LedgerEvent[] = [{ type: "ProposalSubmitted", payload: { proposal: p } }, verdict(p, "G0", "PASS", on)];
  if (p.channel === "WITH_REPLAY") events.push(verdict(p, "G1", "PASS", on, P));
  appendTo(records, events);
  return p;
}

test("NO_REPLAY in stepDay: a human local change skips G1 entirely — no grant, no sealed read, no trial — and is judged in G2", () => {
  const records = [...BASE];
  const p = submitted(records, { scope: "playbook:R05-D-a", operator: "exit_policy_patch", diff: { exit: { maxHoldDays: 1 } } }, "HUMAN", FORWARD[3]!);
  assert.equal(p.channel, "NO_REPLAY");
  for (const D of FORWARD.slice(4, 7)) {
    // makePorts' replay port throws on any call.
    const events = stepDay(records, D, CONFIG, ports(D));
    assert.ok(!events.some((e) => e.type === "HiddenReplayGranted" || e.type === "SealedAccessed"), D);
    assert.ok(!events.some((e) => e.type === "GateVerdict" && e.payload.gate === "G1"), D);
    const g2 = events.find((e) => e.type === "GateVerdict" && e.payload.gate === "G2" && e.payload.proposalId === p.proposalId);
    assert.ok(g2?.type === "GateVerdict" && g2.payload.outcome === "CONTINUE", D);
    appendTo(records, events);
  }
  assert.equal(trialIndex(records, p.scope), 1, "a NO_REPLAY proposal is not a trial");
  assert.equal(foldInFlight(records).find((f) => f.proposal.proposalId === p.proposalId)!.phase, "G2");
});

const LIVE_ARMS = new Set([INCUMBENT_ARM_ID, ADAPTIVE_ARM_ID, STATIC_ARM_ID, "arm:cash", "arm:literal", "arm:reference-pool"]);
/** The live outputs of a day: monitors, live arm scores, the frozen table (without the chain head) and the budget instruction. */
function live(events: readonly LedgerEvent[]): unknown {
  return events.flatMap((e): unknown[] => {
    if (e.type === "MonitorChecked" || e.type === "EvolutionFrozen") return [e];
    if (e.type === "ArmDayScored" && LIVE_ARMS.has(e.payload.armId)) return [e];
    if (e.type === "AllocationFrozen") return [{ ...e.payload, basis: { segment: e.payload.basis.segment } }];
    if (e.type === "ExecutionRef") return [e.payload.instructionHash];
    return [];
  });
}

test("allocation_config_patch in stepDay: a ChallengerTableFrozen every day between AllocationFrozen and ExecutionRef, recomputable from the ledger; live outputs unchanged", () => {
  const plain = [...BASE], withC = [...BASE];
  // shareCap 0.25 (inside the L0 bound): at the initial cap 0.33 (spec revision 2026-11-28) both tables already sit at the
  // cap in this window, so a faster share change alone no longer gives the challenger a different table.
  const p = submitted(withC, { scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { onThreshold: 0.55, maxDailyShareChange: 0.2, shareCap: 0.25 } } }, "LLM", FORWARD[3]!);
  const armId = challengerArmId(p.proposalId);
  let challengerDays = 0;
  // The days cross a month end: the subtraction scan (E4 Task 13) ablates the active playbook, vetoed at G1 here.
  const portsD = (D: IsoDate): Ports => ports(D, { replay: EMPTY_LOCAL_REPLAY });
  for (const D of FORWARD.slice(4, 12)) {
    const a = stepDay(plain, D, CONFIG, portsD(D));
    const b = stepDay(withC, D, CONFIG, portsD(D));
    assert.deepEqual(live(b), live(a), `live outputs on ${D}`);
    const types = b.map((e) => e.type);
    const i = types.indexOf("ChallengerTableFrozen");
    assert.ok(i > types.indexOf("AllocationFrozen") && i < types.indexOf("ExecutionRef"), `${D}: ${types.join(",")}`);
    assert.equal(types.filter((t) => t === "ChallengerTableFrozen").length, 1);
    const table = b[i]!;
    assert.ok(table.type === "ChallengerTableFrozen");
    assert.deepEqual([table.payload.proposalId, table.payload.effectiveDate], [p.proposalId, storeUpTo(D).nextTradingDay(D)]);
    challengerDays += b.filter((e) => e.type === "ArmDayScored" && e.payload.armId === armId).length;
    // Same prior, same day: the same events (what verify recomputes byte for byte).
    assert.equal(encodeSegment(stepDay(withC, D, CONFIG, portsD(D)), withC.at(-1)!.hash, withC.at(-1)!.seq + 1).text,
      encodeSegment(b, withC.at(-1)!.hash, withC.at(-1)!.seq + 1).text);
    appendTo(plain, a);
    appendTo(withC, b);
  }
  assert.ok(challengerDays > 0, "the challenger arm was scored");
  // Opening at 0.55 (with a faster share change and a lower cap) gave the challenger a different table from the incumbent on some day.
  const tables = withC.flatMap((r) => (r.type === "ChallengerTableFrozen" ? [r.payload] : []));
  const applied = new Map(withC.flatMap((r) => (r.type === "AllocationFrozen" ? [[r.payload.effectiveDate, r.payload.applied] as const] : [])));
  assert.equal(tables.length, 8);
  assert.ok(tables.some((t) => JSON.stringify(t.table) !== JSON.stringify(applied.get(t.effectiveDate))), "a challenger table differs from the incumbent's");
});

test("challenger tables recompute exactly from the ledger with the development-ledger priors", () => {
  const records = [...BASE];
  const p = submitted(records, { scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { onThreshold: 0.55 } } }, "LLM", FORWARD[3]!);
  for (const D of FORWARD.slice(4, 8)) appendTo(records, stepDay(records, D, CONFIG, ports(D)));
  const priors = devReplayPriors(DEV_LEDGER);
  let checked = 0;
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    if (r.type !== "ChallengerTableFrozen") continue;
    const before = records.slice(0, i);
    const f = foldInFlight(before).find((x) => x.proposal.proposalId === p.proposalId)!;
    const again = challengerTables(before, f, {
      version: foldVersions(before).current(), defs: foldDefinitions(before, CONFIG.ruler), effectiveDate: r.payload.effectiveDate,
      replayPriors: priors,
    });
    assert.deepEqual(again, r.payload);
    checked += 1;
  }
  assert.equal(checked, 4);
});

// ---- Fix round 1 ----

test("fix 1 (I1): the preregistration overrides the column — a tighter maxDays ends G2 at its own horizon", () => {
  const run = (pre: Proposal["preregistration"] | null): GateVerdict => {
    const w = new World("shadow");
    const base = activationProposal({ scope: "playbook:R05-D-x", version: w.genesis, submittedOn: CAL[0]!, source: "HUMAN", basis: { ledgerRefs: [], tags: [], passages: [] }, stats: STATS });
    const p = pre === null ? base : { ...base, proposalId: "p-pre", preregistration: pre };
    w.inG2(p, CAL[0]!);
    let v: GateVerdict | undefined;
    for (let k = 1; k <= 25; k++) {
      w.day(w.hash, CAL[k]!, 0, [`s${k}`]);
      v = w.step(CAL[k]!).find((x) => x.proposalId === p.proposalId && x.gate === "G2");
    }
    return v!;
  };
  assert.equal(STATS.g2NoReplay.maxDays, 120);
  assert.deepEqual([run(null).outcome, run(null).reasons], ["CONTINUE", ["NOT_YET"]]);
  const tight = run({ minDays: 20, minDiffSignals: 0, maxDays: 25 });
  assert.deepEqual([tight.outcome, tight.reasons], ["INSUFFICIENT", ["MAX_DAYS"]]);
});

test("fix 1 (I2): local days count on the union of old and new allowedStates — an added state shows its gain", () => {
  const w = new World("active", ["REPAIR", "EXPANSION"]);
  const p = w.propose({ scope: "playbook:R05-D-x", operator: "allowed_states_patch", diff: { add: ["RETREAT"], remove: [] } }, "LLM", CAL[0]!);
  assert.ok(p.newDef.kind === "playbook");
  const newHash = p.newDef.playbookHash;
  w.inG2(p, CAL[0]!);
  const counted: IsoDate[] = [];
  for (let k = 1; k <= 9; k++) {
    const state: MarketState = k % 3 === 0 ? "RETREAT" : k % 3 === 1 ? "REPAIR" : "CHAOS";
    w.label(CAL[k]!, state);
    if (state !== "CHAOS") counted.push(CAL[k + 1]!);
    w.day(w.hash, CAL[k + 1]!, 0, state === "RETREAT" ? [] : [`o${k}`]);
    w.day(newHash, CAL[k + 1]!, state === "RETREAT" ? 0.02 : 0, state === "RETREAT" ? [`r${k}`] : [`o${k}`]);
  }
  const s = challengerSeries(w.inflight(p), w.records, CAL[0]!);
  assert.deepEqual(s.challenger.map((d) => d.date), counted, "REPAIR and the added RETREAT count; CHAOS is allowed by neither");
  assert.equal(s.challenger.filter((d) => d.score === 0.02).length, 3);
  assert.equal(s.diffSignals, 3, "one new RETREAT signal per RETREAT day; REPAIR days select the same code");
});

test("fix 1 (minor): a G2 proposal whose scope moved since its base version is rejected BASE_MOVED instead of promoted", () => {
  const w = new World("shadow");
  const p = activationProposal({ scope: "playbook:R05-D-x", version: w.genesis, submittedOn: CAL[0]!, source: "HUMAN", basis: { ledgerRefs: [], tags: [], passages: [] }, stats: STATS });
  w.inG2(p, CAL[0]!);
  for (let k = 1; k <= 19; k++) { w.day(w.hash, CAL[k]!, 0.01, [`s${k}`]); w.step(CAL[k]!); }
  const cur = foldVersions(w.records).current(), was = cur.scopes[p.scope]!;
  assert.ok(was.kind === "playbook");
  w.add({ type: "VersionRegistered", payload: promoteScope(cur, p.scope, { ...was, playbookHash: "moved" }, { proposalId: "p-other", effectiveDate: CAL[19]! }) });
  w.day(w.hash, CAL[20]!, 0.01, ["s20"]);
  const v = w.step(CAL[20]!).find((x) => x.proposalId === p.proposalId)!;
  assert.deepEqual([v.gate, v.outcome, v.reasons], ["G2", "REJECT", ["BASE_MOVED"]]);
  assert.ok(!w.records.some((r) => r.type === "Promotion" && r.payload.proposalId === p.proposalId));
  assert.equal(w.inflight(p).phase, "DONE");
});

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LedgerWriter, segmentPath } from "#ledger/ledger.ts";
import { verifyEvolution } from "#evolution/verify.ts";
import type { EvolutionConfig } from "#evolution/config.ts";

const tmp = mkdtempSync(join(tmpdir(), "g2-columns-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

function writeSegment(dir: string, date: IsoDate, events: readonly LedgerEvent[], after: readonly LedgerRecord[]): LedgerRecord[] {
  mkdirSync(dir, { recursive: true });
  const last = after.at(-1);
  const w = LedgerWriter.create(segmentPath(dir, date), last === undefined ? undefined : { prevHash: last.hash, firstSeq: last.seq + 1 });
  const out = events.map((e) => w.append(e));
  w.commit();
  return out;
}

/**
 * A promotion through stepDay that verify can recompute: the proposal and its G0/G1 PASS ride in the genesis segment (not
 * recomputed), and a short G2 lane (minDays 2, a look every day) promotes a pair within its wide prediction quickly.
 */
function promotionRun(draft: Omit<ProposalDraft, "basis" | "hypothesis">, name: string): void {
  const stats: StatsConfig = { ...STATS, g2WithReplay: { ...STATS.g2WithReplay, minDays: 2, minDiffSignals: 0, checkInterval: 1, maxDays: 10 } };
  const config: EvolutionConfig = { ...CONFIG, ruler: { ...CONFIG.ruler, stats } };
  const dir = join(tmp, name);
  // No development ledger: the weekly activation scan stays quiet (its proposals would need a G1 replay).
  const dayPorts = (D: IsoDate): Ports => ports(D, { devLedger: [] });
  const gen = genesisEvents({
    registry: reg, lock, config, effectiveDate: GENESIS, stateRuleVersion: stateRulesVersion(STATE_RULES_V1),
    datasetHash: pinStore(storeUpTo(GENESIS), GENESIS).datasetHash, devLedgerHead: devLedgerHead([]),
  });
  const genRecords = encodeSegment(gen, "0".repeat(64), 1).records;
  const p = buildProposal({ ...draft, hypothesis: { text: "h", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] } },
    { source: "LLM", submittedOn: GENESIS, version: foldVersions(genRecords).current(), defs: foldDefinitions(genRecords, config.ruler), ruler: config.ruler, stats });
  const wide: Prediction = { mean: [-1, 1], signalsPerDay: [0, 100], fillRate: [0, 1] };
  const records = writeSegment(dir, GENESIS, [...gen, { type: "ProposalSubmitted", payload: { proposal: p } }, verdict(p, "G0", "PASS", GENESIS), verdict(p, "G1", "PASS", GENESIS, wide)], []);
  let promotedOn: number | null = null;
  for (let i = 0; i < FORWARD.length && (promotedOn === null || i <= promotedOn + 2); i++) {
    const D = FORWARD[i]!;
    records.push(...writeSegment(dir, D, stepDay(records, D, config, dayPorts(D)), records));
    if (promotedOn === null && records.some((r) => r.type === "Promotion" && r.payload.proposalId === p.proposalId)) promotedOn = i;
  }
  assert.ok(promotedOn !== null, `${name}: promoted (G2: ${records.flatMap((r) => (r.type === "GateVerdict" && r.payload.gate === "G2" ? [r.payload.reasons.join("+")] : [])).join(", ")})`);
  // The new definition is stored right before the version that puts it in force.
  const i = records.findIndex((r) => r.type === "VersionRegistered" && r.payload.proposalId === p.proposalId);
  const stored = records[i - 1]!;
  const want = p.newDef.kind === "playbook" ? p.newDef.playbookHash : p.newDef.kind === "allocation_config" ? p.newDef.configHash : null;
  assert.ok(stored.type === "DefinitionStored" && stored.payload.defHash === want, `${name}: DefinitionStored before VersionRegistered`);
  assert.equal(foldInFlight(records).find((f) => f.proposal.proposalId === p.proposalId)!.phase, "OBSERVATION");
  assert.deepEqual(verifyEvolution(dir, config, dayPorts), { ok: true, firstMismatch: null, reason: null });
}

test("fix 1 (I3): an allocation_config_patch promotion stores its config; stepDay runs that day and the next two, and verify passes", () => {
  promotionRun({ scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { onThreshold: 0.55 } } }, "alloc");
});

test("fix 1 (I3): a param_patch promotion stores its playbook; stepDay runs that day and the next two, and verify passes", () => {
  promotionRun({ scope: "playbook:R05-D-a", operator: "param_patch", diff: { params: { minBoards: 2 } } }, "param");
});
