import { test } from "node:test";
import assert from "node:assert/strict";
import type { IsoDate } from "#data/types.ts";
import type { Prediction } from "#evaluation/decide.ts";
import { boundarySchedule } from "#evaluation/sequential.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import { validateEvent } from "#ledger/ledger.ts";
import type { GateVerdict, LedgerEvent, LedgerRecord, Outcome, Proposal, ScopeDef, VersionRegistered } from "#ledger/types.ts";
import { testEvolutionConfig } from "#evolution/config.ts";
import { activationProposal, proposalIdOf } from "#evolution/proposals.ts";
import { foldVersions, genesisVersion, monitorVersion, promoteScope } from "#evolution/versions.ts";
import { advanceGates, canEnterG2, canPromote, challengerSeries, foldInFlight } from "#evolution/gates.ts";
import type { GateContext, InFlight } from "#evolution/gates.ts";

// All data here is synthetic. Statistics come from the unsigned test candidate (buildR1Candidate(STATS_R1_INITIAL)).
const STATS: StatsConfig = testEvolutionConfig().ruler.stats;
const P: Prediction = { mean: [-0.001, 0.004], signalsPerDay: [1, 3], fillRate: [0.6, 0.9] };

const CAL: IsoDate[] = [];
for (let t = Date.parse("2026-01-05T00:00:00Z"); CAL.length < 300; t += 86_400_000) {
  const d = new Date(t);
  if (d.getUTCDay() % 6 !== 0) CAL.push(d.toISOString().slice(0, 10));
}
const next = (d: IsoDate): IsoDate => CAL[CAL.indexOf(d) + 1]!;

/** First observation look at or after minLookDays under the passed StatsConfig (not hardcoded). */
const FIRST_OBS_LOOK = boundarySchedule(STATS.observation.days, STATS.observation.checkInterval, STATS.observation.alpha)
  .find((l) => l.day >= STATS.observation.minLookDays)!.day;

const pb = (id: string, status: "shadow" | "active"): ScopeDef => ({ kind: "playbook", playbookId: id, playbookHash: `h-${id}`, status });

class World {
  records: LedgerRecord[] = [];
  private seq = 0;
  private sig = 0;
  genesis: VersionRegistered;
  constructor(genesis: VersionRegistered) {
    this.genesis = genesis;
    this.add({ type: "VersionRegistered", payload: genesis });
  }
  add(e: LedgerEvent): void {
    validateEvent(e);
    this.records.push({ ...e, seq: this.seq, prevHash: "p", hash: `h${this.seq}` } as LedgerRecord);
    this.seq += 1;
  }
  /** Submits an activation proposal and records G0 PASS and G1 PASS (with the prediction) on the same day. */
  inG2(scope: string, on: IsoDate, prediction: Prediction = P, g1On: IsoDate = on): Proposal {
    const p = activationProposal({
      scope, version: this.genesis, submittedOn: on, source: "ACTIVATION_SCAN", basis: { ledgerRefs: [], tags: [], passages: [] }, stats: STATS,
    });
    this.add({ type: "ProposalSubmitted", payload: { proposal: p } });
    this.add({ type: "GateVerdict", payload: verdict(p.proposalId, "G0", "PASS", on) });
    this.passG1(p, g1On, prediction);
    return p;
  }
  submitOnly(scope: string, on: IsoDate): Proposal {
    const p = activationProposal({
      scope, version: this.genesis, submittedOn: on, source: "ACTIVATION_SCAN", basis: { ledgerRefs: [], tags: [], passages: [] }, stats: STATS,
    });
    this.add({ type: "ProposalSubmitted", payload: { proposal: p } });
    this.add({ type: "GateVerdict", payload: verdict(p.proposalId, "G0", "PASS", on) });
    return p;
  }
  passG1(p: Proposal, on: IsoDate, prediction: Prediction = P): void {
    this.add({ type: "GateVerdict", payload: { ...verdict(p.proposalId, "G1", "PASS", on), prediction } });
  }
  /** One base-profile day score; the k-th scored day of a playbook selects 1 or 2 signals alternately, 4 of 5 filled. */
  score(id: string, decisionDate: IsoDate, score: number, k: number): void {
    const selected: string[] = [];
    for (let j = 0; j < (k % 2 === 0 ? 1 : 2); j++) {
      const signalId = `s${this.sig}`;
      const filled = this.sig % 5 !== 4;
      this.sig += 1;
      selected.push(signalId);
      this.add({ type: "OutcomeSettled", payload: outcome(signalId, filled) });
    }
    this.add({
      type: "PlaybookDayScored",
      payload: { playbookId: id, playbookHash: `h-${id}`, decisionDate, profile: "base", status: "SCORED", score, selected },
    });
  }
  /** Scores `count` consecutive decision days from CAL[from]. */
  scores(id: string, from: number, count: number, score: number | ((k: number) => number)): void {
    for (let k = 0; k < count; k++) this.score(id, CAL[from + k]!, typeof score === "number" ? score : score(k), k);
  }
  ctx(date: IsoDate, over: Partial<GateContext> = {}): GateContext {
    return {
      records: this.records, versions: foldVersions(this.records), stats: STATS, date, nextTradingDay: next,
      gatesPaused: false, promotionsPaused: false, slowLoopFrozen: false, ...over,
    };
  }
  /** Runs advanceGates for `date`, appends its events and returns them. */
  step(date: IsoDate, over: Partial<GateContext> = {}): LedgerEvent[] {
    const out = advanceGates(this.ctx(date, over));
    for (const e of out) this.add(e);
    return out;
  }
  /** Day by day from CAL[from]: scores the decision day, then runs advanceGates on it (no future scores in the ledger). */
  live(id: string, from: number, count: number, score: number | ((k: number) => number), over: Partial<GateContext> = {}): LedgerEvent[][] {
    const days: LedgerEvent[][] = [];
    for (let k = 0; k < count; k++) {
      this.score(id, CAL[from + k]!, typeof score === "number" ? score : score(k), k);
      days.push(this.step(CAL[from + k]!, over));
    }
    return days;
  }
  phase(p: Proposal): InFlight {
    return foldInFlight(this.records).find((f) => f.proposal.proposalId === p.proposalId)!;
  }
}

function verdict(proposalId: string, gate: GateVerdict["gate"], outcome: GateVerdict["outcome"], date: IsoDate): GateVerdict {
  return { proposalId, gate, date, outcome, reasons: [], stats: {}, alphaUsed: null, trialIndex: null, prediction: null };
}
function outcome(signalId: string, filled: boolean): Outcome {
  return {
    signalId, rulerHash: "r", profile: "base", status: filled ? "FILLED" : "UNFILLABLE", fillModel: null, entry: null, exit: null,
    blockedDays: 0, corporateActionFactor: 1, r: filled ? 0.01 : null, b: null, a: null, tags: [], touchedDates: null,
  };
}
const verdicts = (events: readonly LedgerEvent[]): GateVerdict[] => events.flatMap((e) => (e.type === "GateVerdict" ? [e.payload] : []));
const types = (events: readonly LedgerEvent[]): string[] => events.map((e) => e.type);

const genesis = (extra: Record<string, ScopeDef> = {}): VersionRegistered => genesisVersion({
  scopes: { "playbook:A": pb("A", "shadow"), allocation_config: { kind: "allocation_config", configHash: "c0" }, ...extra },
  rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: CAL[0]!,
});

/** A world where playbook A was registered on CAL[20] and promoted at its first look (CAL[30]). */
function promotedWorld(): { w: World; p: Proposal; promotedOn: IsoDate } {
  const w = new World(genesis());
  const p = w.inG2("playbook:A", CAL[20]!);
  w.scores("A", 21, 10, 0.002);
  const out = w.step(CAL[30]!);
  assert.equal(verdicts(out)[0]!.outcome, "PROMOTE");
  return { w, p, promotedOn: CAL[30]! };
}

test("an activation in G2 is promoted with next-day effect and enters observation", () => {
  const w = new World(genesis());
  const p = w.inG2("playbook:A", CAL[20]!);
  w.scores("A", 21, 10, 0.002);
  const s = challengerSeries(w.phase(p), w.records, CAL[20]!);
  assert.equal(s.challenger.length, 10);
  assert.ok(s.incumbent.every((d) => d.score === 0 && d.complete));
  assert.deepEqual([s.diffSignals, s.observed.signalsPerDay, s.observed.fillRate], [15, 1.5, 0.8]);

  const date = CAL[30]!;
  const out = w.step(date);
  assert.deepEqual(types(out), ["GateVerdict", "VersionRegistered", "Promotion"]);
  const v = verdicts(out)[0]!;
  assert.deepEqual([v.gate, v.outcome, v.reasons, v.stats.n, v.stats.diffSignals, v.alphaUsed], ["G2", "PROMOTE", ["WITHIN_PREDICTION"], 10, 15, STATS.g2WithReplay.alpha]);
  const versions = foldVersions(w.records), cur = versions.current();
  assert.equal(cur.scopes["playbook:A"]!.kind === "playbook" && cur.scopes["playbook:A"]!.status, "active");
  assert.deepEqual([cur.effectiveDate, cur.reason, cur.proposalId], [next(date), "PROMOTION", p.proposalId]);
  assert.equal(versions.at(date).ordinal, 0, "no version change during the trading day");
  const promo = out[2]!;
  assert.deepEqual(promo.type === "Promotion" && promo.payload,
    { proposalId: p.proposalId, scope: "playbook:A", fromVersionId: w.genesis.versionId, toVersionId: cur.versionId, effectiveDate: next(date) });
  assert.deepEqual([w.phase(p).phase, w.phase(p).promotedOn, w.phase(p).prediction], ["OBSERVATION", date, P]);
});

test("days before registration are not forward evidence", () => {
  const w = new World(genesis());
  w.scores("A", 0, 30, 0.01);
  const p = w.inG2("playbook:A", CAL[29]!);
  w.scores("A", 30, 4, 0.002);
  const out = w.step(CAL[33]!);
  const v = verdicts(out)[0]!;
  assert.deepEqual([v.outcome, v.stats.n], ["CONTINUE", 4]);
  assert.equal(out.length, 1);
  assert.equal(w.phase(p).phase, "G2");
});

test("G2 continues between looks and a behaviour mismatch at a look rejects and ends the proposal", () => {
  const w = new World(genesis());
  const p = w.inG2("playbook:A", CAL[20]!, { ...P, signalsPerDay: [2, 3] });
  assert.deepEqual([w.phase(p).phase, w.phase(p).registeredOn], ["G2", CAL[20]]);
  const days = w.live("A", 21, 10, 0.002);
  assert.ok(days.slice(0, -1).every((out) => verdicts(out)[0]!.outcome === "CONTINUE"));
  const v = verdicts(days.at(-1)!)[0]!;
  assert.deepEqual([v.outcome, v.reasons, v.stats.signalsPerDay], ["REJECT", ["BEHAVIOR_MISMATCH"], 1.5]);
  assert.equal(w.phase(p).phase, "DONE");
  assert.deepEqual(w.step(CAL[31]!), [], "a finished proposal gets no more verdicts");
});

test("observation rolls back a worsening activation at the first look", () => {
  // The brief's "5 days" predates calibration: the first look that may roll back is the first look at or after
  // stats.observation.minLookDays, computed from the passed StatsConfig.
  const { w, p, promotedOn } = promotedWorld();
  const start = CAL.indexOf(promotedOn) + 1;
  const days = w.live("A", start, FIRST_OBS_LOOK, -0.01);
  for (const out of days.slice(0, -1)) assert.deepEqual(verdicts(out).map((v) => [v.gate, v.outcome]), [["OBSERVATION", "CONTINUE"]]);
  const date = CAL[start + FIRST_OBS_LOOK - 1]!;
  const out = days.at(-1)!;
  assert.deepEqual(types(out), ["GateVerdict", "VersionRegistered", "Rollback"]);
  const v = verdicts(out)[0]!;
  assert.deepEqual([v.gate, v.outcome, v.stats.n, v.alphaUsed], ["OBSERVATION", "ROLLBACK", FIRST_OBS_LOOK, STATS.observation.alpha]);
  const cur = foldVersions(w.records).current();
  assert.deepEqual(cur.scopes["playbook:A"], pb("A", "shadow"));
  assert.deepEqual(cur.scopes.allocation_config, { kind: "allocation_config", configHash: "c0" });
  assert.deepEqual([cur.reason, cur.effectiveDate, cur.changed], ["ROLLBACK", next(date), ["playbook:A"]]);
  const rb = out[2]!;
  assert.deepEqual(rb.type === "Rollback" && rb.payload, {
    scope: "playbook:A", fromVersionId: foldVersions(w.records).versions[1]!.versionId, toVersionId: cur.versionId,
    effectiveDate: next(date), cause: "OBSERVATION", proposalId: p.proposalId,
  });
  assert.equal(w.phase(p).phase, "DONE");
  assert.deepEqual(w.step(next(date)), [], "rolled back once only");
});

test("observation passes after the configured number of days", () => {
  const { w, p, promotedOn } = promotedWorld();
  const start = CAL.indexOf(promotedOn) + 1;
  const days = w.live("A", start, STATS.observation.days, (k) => (k % 2 === 0 ? 0.003 : -0.001));
  assert.ok(days.slice(0, -1).every((out) => verdicts(out)[0]!.outcome === "CONTINUE"));
  const last = verdicts(days.at(-1)!)[0];
  assert.deepEqual([last!.gate, last!.outcome, last!.stats.n], ["OBSERVATION", "PASSED", STATS.observation.days]);
  assert.equal(w.phase(p).phase, "DONE");
  assert.equal(foldVersions(w.records).current().ordinal, 1, "no version change on PASSED");
});

test("Review Focus 2: a global observation defers local promotions until it ends", () => {
  const w = new World(genesis());
  // allocation_config promoted on day 50 (effective day 51): written directly, there is no proposal for it.
  const g = promoteScope(w.genesis, "allocation_config", { kind: "allocation_config", configHash: "c1" }, { proposalId: "p-alloc", effectiveDate: CAL[51]! });
  w.add({ type: "VersionRegistered", payload: g });
  w.add({ type: "Promotion", payload: { proposalId: "p-alloc", scope: "allocation_config", fromVersionId: w.genesis.versionId, toVersionId: g.versionId, effectiveDate: CAL[51]! } });
  assert.equal(STATS.observation.days, 20);

  const p = w.inG2("playbook:A", CAL[45]!);
  const seen: [number, string, string[]][] = [];
  w.live("A", 46, 30, 0.002).forEach((out, k) => {
    const v = verdicts(out)[0]!;
    if (v.outcome !== "CONTINUE") seen.push([46 + k, v.outcome, v.reasons]);
  });
  // Looks at days 55, 60, 65, 70 fall inside the observation window [51, 70]; the next look after it ends is day 75.
  assert.deepEqual(seen, [
    [55, "DEFERRED", ["GLOBAL_OBSERVATION"]], [60, "DEFERRED", ["GLOBAL_OBSERVATION"]], [65, "DEFERRED", ["GLOBAL_OBSERVATION"]],
    [70, "DEFERRED", ["GLOBAL_OBSERVATION"]], [75, "PROMOTE", ["WITHIN_PREDICTION"]],
  ]);
  const versions = foldVersions(w.records);
  assert.deepEqual(versions.versions.map((v) => v.reason), ["GENESIS", "PROMOTION", "PROMOTION"], "no version while deferred");
  assert.equal(versions.current().effectiveDate, CAL[76]);
  assert.equal(w.phase(p).phase, "OBSERVATION");
  assert.equal(seen.length, 5, "after PROMOTE the proposal is in observation, not G2");
  assert.deepEqual(canPromote("playbook:A", w.ctx(CAL[70]!)), { ok: false, reason: "GLOBAL_OBSERVATION" });
  assert.deepEqual(canPromote("playbook:A", w.ctx(CAL[71]!)), { ok: true });
  assert.deepEqual(canPromote("playbook:A", w.ctx(CAL[50]!)), { ok: false, reason: "GLOBAL_OBSERVATION" }, "pending effect counts");
});

test("which promotions hold a global observation", () => {
  // A local scope in observation holds nothing.
  const { w } = promotedWorld();
  assert.deepEqual(canPromote("playbook:B", w.ctx(CAL[31]!)), { ok: true });
  // An untracked global promotion holds until a later rollback of that scope.
  const g = promoteScope(foldVersions(w.records).current(), "allocation_config", { kind: "allocation_config", configHash: "c1" }, { proposalId: "p-g", effectiveDate: CAL[32]! });
  w.add({ type: "VersionRegistered", payload: g });
  w.add({ type: "Promotion", payload: { proposalId: "p-g", scope: "allocation_config", fromVersionId: g.parentId!, toVersionId: g.versionId, effectiveDate: CAL[32]! } });
  assert.deepEqual(canPromote("playbook:B", w.ctx(CAL[33]!)), { ok: false, reason: "GLOBAL_OBSERVATION" });
  w.add({ type: "Rollback", payload: { scope: "allocation_config", fromVersionId: g.versionId, toVersionId: g.versionId, effectiveDate: CAL[34]!, cause: "MONITOR", proposalId: null } });
  assert.deepEqual(canPromote("playbook:B", w.ctx(CAL[33]!)), { ok: true });

  // A tracked global proposal holds exactly while it is in OBSERVATION, whatever the calendar window says.
  const t = new World(genesis());
  const gp = { ...activationProposal({ scope: "playbook:A", version: t.genesis, submittedOn: CAL[1]!, source: "LLM", basis: { ledgerRefs: [], tags: [], passages: [] }, stats: STATS }),
    proposalId: "p-tracked", scope: "allocation_config", operator: "allocation_config_patch", diff: { config: {} }, newDef: { kind: "allocation_config", configHash: "c2" } } as Proposal;
  t.add({ type: "ProposalSubmitted", payload: { proposal: gp } });
  for (const [gate, outcome] of [["G0", "PASS"], ["G1", "PASS"], ["G2", "PROMOTE"]] as const) {
    t.add({ type: "GateVerdict", payload: { ...verdict("p-tracked", gate, outcome, CAL[2]!), prediction: gate === "G1" ? P : null } });
  }
  t.add({ type: "Promotion", payload: { proposalId: "p-tracked", scope: "allocation_config", fromVersionId: "x", toVersionId: "y", effectiveDate: CAL[3]! } });
  assert.deepEqual(canPromote("playbook:A", t.ctx(CAL[100]!)), { ok: false, reason: "GLOBAL_OBSERVATION" }, "beyond the window, still in observation");
  t.add({ type: "GateVerdict", payload: verdict("p-tracked", "OBSERVATION", "PASSED", CAL[4]!) });
  assert.deepEqual(canPromote("playbook:A", t.ctx(CAL[5]!)), { ok: true }, "inside the window, observation already passed");
});

test("local and global concurrency caps", () => {
  const f = (scope: string, phase: InFlight["phase"]): InFlight => ({
    proposal: { scope } as Proposal, phase, registeredOn: CAL[0]!, prediction: P, promotedOn: null,
  });
  const locals = Array.from({ length: STATS.concurrency.local }, (_, i) => f(`playbook:x${i}`, "G2"));
  assert.equal(STATS.concurrency.local, 12);
  assert.deepEqual(canEnterG2("playbook:y", locals.slice(0, 11), STATS), { ok: true });
  assert.deepEqual(canEnterG2("playbook:y", locals, STATS), { ok: false, reason: "LOCAL_CAP" });
  assert.deepEqual(canEnterG2("playbook:y", [...locals.slice(0, 11), f("playbook:z", "OBSERVATION"), f("state_rules", "G2")], STATS), { ok: true });
  assert.deepEqual(canEnterG2("state_rules", locals, STATS), { ok: true }, "the caps are separate");
  assert.deepEqual(canEnterG2("allocation_config", [f("state_rules", "G2")], STATS), { ok: false, reason: "GLOBAL_IN_FLIGHT" });
  assert.deepEqual(canEnterG2("allocation_config", [f("state_rules", "OBSERVATION")], STATS), { ok: true });

  // In advanceGates the slots go by G1 PASS order: the earliest submission passed G1 last and waits.
  const ids = Array.from({ length: 13 }, (_, i) => `P${i}`);
  const w = new World(genesis(Object.fromEntries(ids.map((id) => [`playbook:${id}`, pb(id, "shadow")]))));
  const late = w.submitOnly("playbook:P0", CAL[10]!);
  const rest = ids.slice(1).map((id) => w.inG2(`playbook:${id}`, CAL[11]!));
  w.passG1(late, CAL[12]!);
  for (const id of ids) w.scores(id, 13, 3, 0.002);
  const vs = verdicts(w.step(CAL[15]!));
  const byId = new Map(vs.map((v) => [v.proposalId, v]));
  assert.equal(vs.length, 13);
  assert.deepEqual([byId.get(late.proposalId)!.outcome, byId.get(late.proposalId)!.reasons], ["CONTINUE", ["LOCAL_CAP"]]);
  for (const p of rest) assert.deepEqual(byId.get(p.proposalId)!.reasons, ["NOT_A_LOOK_DAY"]);
  assert.equal(w.phase(late).phase, "G2", "waiting proposals stay in G2 with G1 passed");
});

test("frozen slow loop defers promotions but still rolls back", () => {
  const w = new World(genesis());
  w.inG2("playbook:A", CAL[20]!);
  w.scores("A", 21, 10, 0.002);
  const frozen = w.step(CAL[30]!, { slowLoopFrozen: true });
  assert.deepEqual(verdicts(frozen).map((v) => [v.outcome, v.reasons]), [["DEFERRED", ["SLOW_LOOP_FROZEN"]]]);
  assert.equal(frozen.length, 1);
  assert.deepEqual(canPromote("playbook:A", w.ctx(CAL[30]!, { promotionsPaused: true })), { ok: false, reason: "PROMOTIONS_PAUSED" });

  const { w: o, promotedOn } = promotedWorld();
  const start = CAL.indexOf(promotedOn) + 1;
  const out = o.live("A", start, FIRST_OBS_LOOK, -0.01, { slowLoopFrozen: true, promotionsPaused: true }).at(-1)!;
  assert.deepEqual(types(out), ["GateVerdict", "VersionRegistered", "Rollback"]);
});

test("paused gates write PAUSED without deciding, then resume", () => {
  const w = new World(genesis());
  const p = w.inG2("playbook:A", CAL[20]!);
  w.scores("A", 21, 10, 0.002);
  const out = w.step(CAL[30]!, { gatesPaused: true });
  assert.deepEqual(verdicts(out).map((v) => [v.gate, v.outcome, v.reasons, v.alphaUsed]), [["G2", "PAUSED", ["GATES_PAUSED"], null]]);
  assert.equal(out.length, 1);
  assert.equal(w.phase(p).phase, "G2");

  const { w: o, p: q, promotedOn } = promotedWorld();
  o.scores("A", CAL.indexOf(promotedOn) + 1, 1, -0.01);
  assert.deepEqual(verdicts(o.step(next(promotedOn), { gatesPaused: true })).map((v) => [v.gate, v.outcome]), [["OBSERVATION", "PAUSED"]]);
  assert.equal(o.phase(q).phase, "OBSERVATION");
});

test("final review I5: INCUMBENT_VS_CASH demoting an activated scope does not turn its observation rollback into SCOPE_CHANGED", () => {
  const { w, p, promotedOn } = promotedWorld();
  const cur = foldVersions(w.records).current();
  w.add({ type: "VersionRegistered", payload: monitorVersion(cur, { "playbook:A": pb("A", "shadow") }, next(promotedOn)) });
  const start = CAL.indexOf(promotedOn) + 1;
  const out = w.live("A", start, FIRST_OBS_LOOK, -0.01).at(-1)!;
  // Same definition (hash) as the promotion's, only its status moved: a real rollback, here already back on the replaced
  // definition (shadow), so no version change is needed.
  assert.deepEqual(types(out), ["GateVerdict"]);
  assert.deepEqual([verdicts(out)[0]!.outcome, verdicts(out)[0]!.reasons], ["ROLLBACK", []]);
  assert.deepEqual(foldVersions(w.records).current().scopes["playbook:A"], pb("A", "shadow"));
  assert.equal(w.phase(p).phase, "DONE");
});

test("an observation rollback does not undo a scope another version moved to a different definition", () => {
  const { w, p, promotedOn } = promotedWorld();
  const cur = foldVersions(w.records).current();
  const other: ScopeDef = { kind: "playbook", playbookId: "A", playbookHash: "h-A-other", status: "active" };
  w.add({ type: "VersionRegistered", payload: monitorVersion(cur, { "playbook:A": other }, next(promotedOn)) });
  const start = CAL.indexOf(promotedOn) + 1;
  const out = w.live("A", start, FIRST_OBS_LOOK, -0.01).at(-1)!;
  assert.deepEqual(types(out), ["GateVerdict"]);
  assert.deepEqual([verdicts(out)[0]!.outcome, verdicts(out)[0]!.reasons], ["ROLLBACK", ["SCOPE_CHANGED"]]);
  assert.deepEqual(foldVersions(w.records).current().scopes["playbook:A"], other);
  assert.equal(w.phase(p).phase, "DONE");
});

/** A promoted local change of A (h-A active → h-A2 active), in observation from CAL[31]. */
function promotedLocal(): { w: World; p: Proposal } {
  const base: ScopeDef = { kind: "playbook", playbookId: "A", playbookHash: "h-A", status: "active" };
  const w = new World(genesis({ "playbook:A": base }));
  const act = activationProposal({ scope: "playbook:A", version: w.genesis, submittedOn: CAL[20]!, source: "ACTIVATION_SCAN", basis: { ledgerRefs: [], tags: [], passages: [] }, stats: STATS });
  const { proposalId: _drop, ...body } = { ...act, operator: "param_patch" as const, diff: { params: { minBoards: 2 } }, newDef: { ...base, playbookHash: "h-A2" } };
  const p: Proposal = { proposalId: proposalIdOf(body), ...body };
  w.add({ type: "ProposalSubmitted", payload: { proposal: p } });
  w.add({ type: "GateVerdict", payload: verdict(p.proposalId, "G0", "PASS", CAL[20]!) });
  w.passG1(p, CAL[20]!);
  w.add({ type: "GateVerdict", payload: verdict(p.proposalId, "G2", "PROMOTE", CAL[30]!) });
  const v = promoteScope(w.genesis, "playbook:A", p.newDef, { proposalId: p.proposalId, effectiveDate: CAL[31]! });
  w.add({ type: "VersionRegistered", payload: v });
  w.add({ type: "Promotion", payload: { proposalId: p.proposalId, scope: "playbook:A", fromVersionId: w.genesis.versionId, toVersionId: v.versionId, effectiveDate: CAL[31]! } });
  return { w, p };
}

test("final review I5: after a monitor demotes a promoted local change, its rollback restores the replaced hash and keeps shadow", () => {
  const { w, p } = promotedLocal();
  const cur = foldVersions(w.records).current();
  w.add({ type: "VersionRegistered", payload: monitorVersion(cur, { "playbook:A": { kind: "playbook", playbookId: "A", playbookHash: "h-A2", status: "shadow" } }, CAL[32]!) });
  // Its observation evidence fails (final review C1): ROLLBACK EVIDENCE_ERROR through the same guard.
  const out = w.step(CAL[33]!, { evidenceFailed: new Set([p.proposalId]) });
  assert.deepEqual(types(out), ["GateVerdict", "Notice", "VersionRegistered", "Rollback"]);
  assert.deepEqual([verdicts(out)[0]!.outcome, verdicts(out)[0]!.reasons], ["ROLLBACK", ["EVIDENCE_ERROR"]]);
  const n = out[1]!;
  assert.ok(n.type === "Notice" && n.payload.code === "EVIDENCE_FAILURE" && n.payload.level === "WARN");
  // Not the monitor's `previous` (the harmful h-A2): the definition the promotion replaced, in the status in force.
  assert.deepEqual(foldVersions(w.records).current().scopes["playbook:A"], { kind: "playbook", playbookId: "A", playbookHash: "h-A", status: "shadow" });
  assert.equal(w.phase(p).phase, "DONE");
});

test("final review C1: a G2 proposal whose evidence fails is rejected EVIDENCE_ERROR, not thrown", () => {
  const w = new World(genesis());
  const p = w.inG2("playbook:A", CAL[20]!);
  w.scores("A", 21, 3, 0.002);
  const out = w.step(CAL[23]!, { evidenceFailed: new Set([p.proposalId]) });
  assert.deepEqual(types(out), ["GateVerdict", "Notice"]);
  assert.deepEqual([verdicts(out)[0]!.gate, verdicts(out)[0]!.outcome, verdicts(out)[0]!.reasons], ["G2", "REJECT", ["EVIDENCE_ERROR"]]);
  assert.equal(w.phase(p).phase, "DONE");
});

test("foldInFlight follows the gate verdicts", () => {
  const w = new World(genesis({ "playbook:B": pb("B", "shadow") }));
  const a = w.submitOnly("playbook:A", CAL[1]!);
  const b = w.submitOnly("playbook:B", CAL[1]!);
  w.add({ type: "GateVerdict", payload: verdict(b.proposalId, "G1", "VETO", CAL[2]!) });
  assert.deepEqual(foldInFlight(w.records).map((f) => [f.proposal.proposalId, f.phase, f.prediction]), [[a.proposalId, "G1", null], [b.proposalId, "DONE", null]]);
  assert.throws(() => foldInFlight([...w.records, { ...w.records.at(-1)!, payload: verdict(b.proposalId, "G2", "CONTINUE", CAL[3]!) } as LedgerRecord]), /G2/);
});
