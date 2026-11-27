import { test } from "node:test";
import assert from "node:assert/strict";
import type { IsoDate } from "#data/types.ts";
import type { AllocationState } from "#evaluation/allocation.ts";
import { playbookDayScore } from "#evaluation/day-score.ts";
import type {
  AgentAction, ArmDayScore, LedgerEvent, LedgerRecord, MarketState, Outcome, PlaybookDayScore, Proposal, Signal,
} from "#ledger/types.ts";
import { ADAPTIVE_ARM_ID, INCUMBENT_ARM_ID, STATIC_ARM_ID, dynamicArmScores } from "#evolution/allocation-layer.ts";
import type { AgentScoring } from "#evolution/allocation-layer.ts";
import { challengerArmId } from "#evolution/challenger-arms.ts";
import { foldVersions, genesisVersion, promoteScope } from "#evolution/versions.ts";
import {
  RULE_ARM_ID, agentChallengerArmScores, agentPair, agentPlaybookDayScore, agentValueAdd, approvalsFor,
} from "#evolution/agent-scoring.ts";

// All data here is synthetic.
const K = 2, HP = "hash-p", A = "agent-a", B = "agent-b", PID = "L4-1";
const DAY0 = Date.UTC(2027, 0, 4);
const DAYS: IsoDate[] = Array.from({ length: 40 }, (_, i) => new Date(DAY0 + i * 86_400_000).toISOString().slice(0, 10));
const prev = (d: IsoDate): IsoDate | null => DAYS[DAYS.indexOf(d) - 1] ?? null;
const next = (d: IsoDate): IsoDate => DAYS[DAYS.indexOf(d) + 1]!;

const version = (agent: string | null) => genesisVersion({
  scopes: {
    "playbook:p": { kind: "playbook", playbookId: "p", playbookHash: HP, status: "active" },
    allocation_config: { kind: "allocation_config", configHash: "c0" },
    agent: { kind: "agent", configHash: agent },
  },
  rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: DAYS[0]!,
});
const table = (share: number): AllocationState => ({ on: { p: { REPAIR: share > 0 } }, shares: { p: { REPAIR: share } } });

function records(events: LedgerEvent[]): LedgerRecord[] {
  return events.map((e, i) => ({ ...e, seq: i, prevHash: "", hash: "" }) as LedgerRecord);
}

interface Spec { id: string; priority: number; status: Outcome["status"]; r: number | null }
const sig = (id: string, t: IsoDate, priority: number): Signal => ({
  signalId: id, playbookId: "p", playbookHash: HP, code: `c-${id}`, signalDate: t, decisionDate: next(t), priority,
  entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
  state: { state: "REPAIR", ruleVersion: "v" }, snapshotId: "snap", env: "shadow",
});
const outcome = (id: string, status: Outcome["status"], r: number | null): Outcome => ({
  signalId: id, rulerHash: "r1", profile: "base", status, fillModel: null, entry: null, exit: null, blockedDays: 0,
  corporateActionFactor: 1, r, b: null, a: null, tags: [], touchedDates: null,
});
const outcomeMap = (specs: readonly Spec[]) => new Map(specs.map((s) => [s.id, outcome(s.id, s.status, s.r)]));

/** One runner day t: its label, signals, settled outcomes, the table effective D = next(t) and p's rule day score of D. */
function day(t: IsoDate, specs: readonly Spec[], share = 0.5): LedgerEvent[] {
  const D = next(t), signals = specs.map((s) => sig(s.id, t, s.priority));
  const d = playbookDayScore(signals, outcomeMap(specs), K);
  if (d.status === "PENDING") throw new Error("fixture day is pending");
  const score: PlaybookDayScore = { playbookId: "p", playbookHash: HP, decisionDate: D, profile: "base", status: d.status, score: d.score, selected: d.selected };
  return [
    { type: "MarketStateLabeled", payload: { date: t, state: "REPAIR", candidate: "REPAIR", ruleVersion: "v" } },
    ...signals.map((payload): LedgerEvent => ({ type: "SignalEmitted", payload })),
    ...specs.map((s): LedgerEvent => ({ type: "OutcomeSettled", payload: outcome(s.id, s.status, s.r) })),
    {
      type: "AllocationFrozen",
      payload: { effectiveDate: D, versionId: "v", mode: "ADAPTIVE", adaptive: table(share), static: table(share), applied: table(share), configHash: "c0", basis: { segment: t, head: "h" } },
    },
    { type: "PlaybookDayScored", payload: score },
  ];
}
const snap = (t: IsoDate, ids: string[]): LedgerEvent => ({
  type: "AgentSnapshotArchived", payload: { date: t, decisionDate: next(t), snapshotHash: `snap-${t}`, path: `agent/${t}.json`, signalIds: ids },
});
const review = (t: IsoDate, signalId: string, action: AgentAction, cfg: string, role: "INCUMBENT" | "CHALLENGER" = "INCUMBENT",
  proposalId: string | null = null): LedgerEvent => ({
  type: "AgentReviewed",
  payload: {
    signalId, decisionId: `${signalId}-${cfg}`, action, reason: "r", agentConfigHash: cfg, role, proposalId, snapshotHash: `snap-${t}`,
    runId: `run-${t}-${cfg}`, requestedModel: "m", responseModel: null,
  },
});
const unavailable = (t: IsoDate, cfg: string, role: "INCUMBENT" | "CHALLENGER" = "INCUMBENT", proposalId: string | null = null): LedgerEvent => ({
  type: "AgentUnavailable", payload: { date: t, agentConfigHash: cfg, role, proposalId, reason: role === "INCUMBENT" ? "ERROR" : "BUDGET" },
});
const header = (agent: string | null, rule = true): LedgerEvent[] => [
  { type: "VersionRegistered", payload: version(agent) },
  ...(rule ? [{ type: "ArmRegistered", payload: { armId: RULE_ARM_ID, kind: "RULE", shares: [], holdDays: null } } as LedgerEvent] : []),
];
const labelsOf = (recs: readonly LedgerRecord[]): Map<IsoDate, MarketState> =>
  new Map(recs.flatMap((r) => (r.type === "MarketStateLabeled" ? [[r.payload.date, r.payload.state] as [IsoDate, MarketState]] : [])));
const AGENT: AgentScoring = { k: K, newOutcomes: [] };
/** `agent` "none" passes no scoring inputs (a default parameter would swallow an explicit undefined). */
const arms = (recs: readonly LedgerRecord[], agent: AgentScoring | "none" = AGENT): ArmDayScore[] =>
  dynamicArmScores(recs, [], labelsOf(recs), foldVersions(recs), prev, "base", agent === "none" ? undefined : agent);
const withArms = (recs: readonly LedgerRecord[], scores: readonly ArmDayScore[]): LedgerRecord[] =>
  records([...recs, ...scores.map((payload): LedgerEvent => ({ type: "ArmDayScored", payload }))]);
const byArm = (scores: readonly ArmDayScore[], armId: string): ArmDayScore[] => scores.filter((a) => a.armId === armId);

const AB: Spec[] = [{ id: "a", priority: 2, status: "FILLED", r: 0.04 }, { id: "b", priority: 1, status: "FILLED", r: -0.02 }];

test("Review Focus 1: value-add equals the approved-only arm minus the all-signals arm", () => {
  /* p 份额 0.5；入选 a（r 0.04）、b（r −0.02）；代理否决 b →
     agentPlaybookDayScore = 0.02、playbookDayScore = 0.01 → arm:incumbent 0.01、arm:rule 0.005、增值 0.005（容差 1e-15） */
  const t = DAYS[1]!, D = DAYS[2]!;
  const signals = AB.map((s) => sig(s.id, t, s.priority));
  assert.ok(Math.abs(agentPlaybookDayScore(signals, outcomeMap(AB), K, new Set(["a"])).score! - 0.02) < 1e-15);
  assert.ok(Math.abs(playbookDayScore(signals, outcomeMap(AB), K).score! - 0.01) < 1e-15);
  const recs = records([...header(A), ...day(t, AB), snap(t, ["a", "b"]), review(t, "a", "CONFIRM", A), review(t, "b", "VETO", A)]);
  const scores = arms(recs);
  const inc = byArm(scores, INCUMBENT_ARM_ID)[0]!, rule = byArm(scores, RULE_ARM_ID)[0]!;
  assert.ok(Math.abs(inc.score! - 0.01) < 1e-15);
  assert.ok(Math.abs(rule.score! - 0.005) < 1e-15);
  assert.deepEqual([inc.status, inc.decisionDate, inc.components.map((c) => c.share)], ["SCORED", D, [0.5]]);
  assert.ok(Math.abs(inc.components[0]!.score! - 0.02) < 1e-15); // the component carries the agent-filtered day score
  // The adaptive and static arms are not agent-filtered.
  assert.ok(Math.abs(byArm(scores, ADAPTIVE_ARM_ID)[0]!.score! - 0.005) < 1e-15);
  assert.ok(Math.abs(byArm(scores, STATIC_ARM_ID)[0]!.score! - 0.005) < 1e-15);
  const va = agentValueAdd(withArms(recs, scores), prev);
  assert.equal(va.length, 1);
  assert.deepEqual([va[0]!.date, va[0]!.complete], [D, true]);
  assert.ok(Math.abs(va[0]!.score! - 0.005) < 1e-15);
  // Scored days are never scored again.
  assert.deepEqual(arms(withArms(recs, scores)), []);
});

/** 30 decision days, 3 signals a day (k = 2: two in the batch); the incumbent A and the challenger B both review. */
function pairLedger(challenger: (t: IsoDate, id: string, incumbent: AgentAction) => AgentAction): LedgerRecord[] {
  const proposal = {
    proposalId: PID, scope: "agent", operator: "agent_patch", diff: {}, newDef: { kind: "agent", configHash: B }, channel: "NO_REPLAY",
  } as unknown as Proposal;
  const events: LedgerEvent[] = [
    ...header(A),
    { type: "ProposalSubmitted", payload: { proposal } },
    { type: "GateVerdict", payload: { proposalId: PID, gate: "G0", date: DAYS[0]!, outcome: "PASS", reasons: [], stats: {}, alphaUsed: null, trialIndex: null, prediction: null } },
  ];
  for (let i = 1; i <= 30; i++) {
    const t = DAYS[i]!;
    const ids = [`x${i}`, `y${i}`, `z${i}`];
    const specs: Spec[] = ids.map((id, j) => ({ id, priority: 3 - j, status: "FILLED", r: ((i * 7 + j * 3) % 11 - 5) / 100 }));
    events.push(...day(t, specs), snap(t, ids.slice(0, 2)));
    ids.slice(0, 2).forEach((id, j) => {
      const inc: AgentAction = (i + j) % 3 === 0 ? "VETO" : "CONFIRM";
      events.push(review(t, id, inc, A), review(t, id, challenger(t, id, inc), B, "CHALLENGER", PID));
    });
  }
  const recs = records(events);
  const all = [...arms(recs), ...agentChallengerArmScores(recs, PID, [], labelsOf(recs), foldVersions(recs), prev, "base", AGENT)];
  return withArms(recs, all);
}

test("two agents that agree on every signal have zero daily differences and zero diff signals", () => {
  /* 现役与挑战者在 30 个决策日上对每个信号表态相同 → agentPair 的 challenger 与 incumbent 逐日 deepEqual，diffSignals === 0 */
  const recs = pairLedger((_t, _id, inc) => inc);
  const pair = agentPair(recs, PID);
  assert.equal(pair.challenger.length, 30);
  assert.deepEqual(pair.challenger, pair.incumbent);
  assert.equal(pair.diffSignals, 0);
  assert.ok(pair.incumbent.every((d) => d.complete));
  assert.ok(pair.incumbent.some((d) => d.score !== 0)); // not trivially zero
  // One opposite stance on one signal: one diff signal and a different score on that day only.
  const flipped = agentPair(pairLedger((t, id, inc) => (t === DAYS[5] && id === "x5" ? (inc === "VETO" ? "CONFIRM" : "VETO") : inc)), PID);
  assert.equal(flipped.diffSignals, 1);
  const differ = flipped.challenger.filter((d, i) => d.score !== flipped.incumbent[i]!.score).map((d) => d.date);
  assert.deepEqual(differ, [DAYS[6]]);
});

test("an unavailable incumbent day is incomplete for comparisons", () => {
  /* AgentUnavailable → arm:incumbent status INCOMPLETE */
  const t = DAYS[1]!, D = DAYS[2]!;
  const recs = records([...header(A), ...day(t, AB), snap(t, ["a", "b"]), unavailable(t, A)]);
  assert.equal(approvalsFor(recs, D, A, "INCUMBENT", null), "UNAVAILABLE");
  const scores = arms(recs);
  const inc = byArm(scores, INCUMBENT_ARM_ID)[0]!;
  assert.deepEqual([inc.status, inc.score, inc.components], ["INCOMPLETE", null, [{ playbookId: "p", share: 0.5, score: null }]]);
  assert.equal(byArm(scores, RULE_ARM_ID)[0]!.status, "SCORED");
  assert.deepEqual(agentValueAdd(withArms(recs, scores), prev), [{ date: D, score: null, complete: false }]);
  // An agent-on day without any trace of the incumbent (no agent segment, or a batch it left unanswered) is incomplete too.
  for (const extra of [[], [snap(t, ["a", "b"])]] as LedgerEvent[][]) {
    const bare = records([...header(A), ...day(t, AB), ...extra]);
    assert.equal(approvalsFor(bare, D, A, "INCUMBENT", null), null);
    assert.equal(byArm(arms(bare), INCUMBENT_ARM_ID)[0]!.status, "INCOMPLETE");
  }
  // A challenger that was skipped (budget) is unavailable for its own pair only.
  const skipped = records([...header(A), ...day(t, AB), snap(t, ["a", "b"]), review(t, "a", "CONFIRM", A), review(t, "b", "CONFIRM", A),
    unavailable(t, B, "CHALLENGER", PID)]);
  assert.equal(approvalsFor(skipped, D, B, "CHALLENGER", PID), "UNAVAILABLE");
  assert.equal(byArm(arms(skipped), INCUMBENT_ARM_ID)[0]!.status, "SCORED");
});

test("with the agent layer off, incumbent and rule arms are identical", () => {
  /* configHash null → 两臂逐日 deepEqual */
  const events: LedgerEvent[] = [...header(null)];
  for (let i = 1; i <= 5; i++) {
    events.push(...day(DAYS[i]!, [{ id: `a${i}`, priority: 2, status: "FILLED", r: 0.01 * i }, { id: `b${i}`, priority: 1, status: i === 3 ? "MISSING" : "FILLED", r: i === 3 ? null : -0.005 }]));
  }
  const recs = records(events);
  for (const agent of [AGENT, "none"] as const) {
    const scores = arms(recs, agent);
    const inc = byArm(scores, INCUMBENT_ARM_ID), rule = byArm(scores, RULE_ARM_ID);
    assert.equal(inc.length, 5);
    assert.deepEqual(rule.map((a) => ({ ...a, armId: INCUMBENT_ARM_ID })), inc);
    assert.equal(inc[2]!.status, "INCOMPLETE");
    assert.deepEqual(agentValueAdd(withArms(recs, scores), prev), []); // no agent-on day
  }
  // Without the rule arm's registration it is scored only on agent-on days: an agent-off ledger (every E3/E4 one) has none.
  const unregistered = records([...header(null, false), ...day(DAYS[1]!, AB)]);
  assert.deepEqual(arms(unregistered, "none").map((a) => a.armId), [INCUMBENT_ARM_ID, ADAPTIVE_ARM_ID, STATIC_ARM_ID]);
  const t = DAYS[1]!;
  const agentOn = records([...header(A, false), ...day(t, AB), snap(t, ["a", "b"]), review(t, "a", "CONFIRM", A), review(t, "b", "VETO", A)]);
  assert.deepEqual(arms(agentOn).map((a) => a.armId), [INCUMBENT_ARM_ID, ADAPTIVE_ARM_ID, STATIC_ARM_ID, RULE_ARM_ID]);
});

test("agentPlaybookDayScore without a filter is playbookDayScore; a rejected slot scores 0 and is never refilled", () => {
  const t = DAYS[1]!;
  const cases: Spec[][] = [
    AB,
    [{ id: "a", priority: 2, status: "MISSING", r: null }, { id: "b", priority: 1, status: "FILLED", r: 0.01 }],
    [{ id: "a", priority: 2, status: "OPEN", r: null }, { id: "b", priority: 1, status: "FILLED", r: 0.01 }],
    [{ id: "a", priority: 1, status: "UNFILLABLE", r: null }, { id: "b", priority: 1, status: "FILLED", r: 0.03 }, { id: "c", priority: 0, status: "FILLED", r: 0.5 }],
    [],
  ];
  for (const specs of cases) {
    const signals = specs.map((s) => sig(s.id, t, s.priority));
    assert.deepEqual(agentPlaybookDayScore(signals, outcomeMap(specs), K, null), playbookDayScore(signals, outcomeMap(specs), K));
  }
  // Vetoing the top pick keeps the selection [a, b]: c is not promoted into the freed slot.
  const three: Spec[] = [{ id: "a", priority: 3, status: "FILLED", r: 0.04 }, { id: "b", priority: 2, status: "FILLED", r: 0.02 }, { id: "c", priority: 1, status: "FILLED", r: 0.5 }];
  const s3 = three.map((s) => sig(s.id, t, s.priority));
  const vetoA = agentPlaybookDayScore(s3, outcomeMap(three), K, new Set(["b", "c"]));
  assert.deepEqual(vetoA.selected, ["a", "b"]);
  assert.ok(Math.abs(vetoA.score! - 0.01) < 1e-15);
  assert.deepEqual(agentPlaybookDayScore(s3, outcomeMap(three), K, new Set()), { status: "SCORED", score: 0, selected: ["a", "b"] });
  // A vetoed slot is not traded: its MISSING or OPEN outcome neither makes the day incomplete nor holds it pending.
  for (const status of ["MISSING", "OPEN"] as const) {
    const specs: Spec[] = [{ id: "a", priority: 2, status, r: null }, { id: "b", priority: 1, status: "FILLED", r: 0.02 }];
    const r = agentPlaybookDayScore(specs.map((s) => sig(s.id, t, s.priority)), outcomeMap(specs), K, new Set(["b"]));
    assert.deepEqual(r.status, "SCORED");
    assert.ok(Math.abs(r.score! - 0.01) < 1e-15);
  }
});

test("approvals: only confirmed signals of the batch; an unreviewed batch signal counts as rejected", () => {
  const t = DAYS[1]!, D = DAYS[2]!;
  const recs = records([...header(A), ...day(t, AB), snap(t, ["a", "b"]),
    review(t, "a", "CONFIRM", A),
    review(t, "b", "CONFIRM", "other-config"), // another configuration's stance does not count
    review(t, "b", "CONFIRM", A, "CHALLENGER", PID), // nor a challenger's
    review(t, "zz", "CONFIRM", A), // a signal outside the batch is never approved
  ]);
  assert.deepEqual(approvalsFor(recs, D, A, "INCUMBENT", null), new Set(["a"]));
  assert.deepEqual(approvalsFor(recs, D, A, "CHALLENGER", PID), new Set(["b"]));
  assert.equal(approvalsFor(recs, D, B, "CHALLENGER", PID), null);
  assert.equal(approvalsFor(recs, DAYS[3]!, A, "INCUMBENT", null), null); // no agent run for that decision day
  // b was not reviewed by A: it scores 0, so the incumbent arm is 0.5 · 0.04 / 2.
  assert.ok(Math.abs(byArm(arms(recs), INCUMBENT_ARM_ID)[0]!.score! - 0.01) < 1e-15);
  // An empty batch has nothing to approve.
  const empty = records([...header(A), ...day(t, []), snap(t, [])]);
  assert.deepEqual(approvalsFor(empty, D, A, "INCUMBENT", null), new Set());
  assert.deepEqual(byArm(arms(empty), INCUMBENT_ARM_ID).map((a) => [a.status, a.score]), [["SCORED", 0]]);
  // Two stances of one agent on one signal are a broken ledger.
  const twice = records([...header(A), ...day(t, AB), snap(t, ["a", "b"]), review(t, "a", "CONFIRM", A), review(t, "a", "VETO", A)]);
  assert.throws(() => approvalsFor(twice, D, A, "INCUMBENT", null), /twice/);
});

test("an agent-on ledger needs the scoring inputs", () => {
  const t = DAYS[1]!;
  const recs = records([...header(A), ...day(t, AB), snap(t, ["a", "b"]), review(t, "a", "CONFIRM", A), review(t, "b", "VETO", A)]);
  assert.throws(() => arms(recs, "none"), /agent/);
});

test("fix round 1: on the day a playbook promotion takes effect, picks outside the review batch make the agent arm incomplete", () => {
  /* p 的新哈希在 D 生效：复核批次（reviewBatch 按冻结表版本）是新哈希的信号 a2、b2，而臂按 version.at(t) 计旧哈希的入选 a、b →
     arm:incumbent 当日 INCOMPLETE（不是 0），arm:rule 照常计分，agentValueAdd 不把 D 计入比较 */
  const t = DAYS[1]!, D = DAYS[2]!, HP2 = "hash-p2";
  const promoted = promoteScope(version(A), "playbook:p", { kind: "playbook", playbookId: "p", playbookHash: HP2, status: "active" }, { proposalId: "x1", effectiveDate: D });
  const fresh = [sig("a2", t, 2), sig("b2", t, 1)].map((s): LedgerEvent => ({ type: "SignalEmitted", payload: { ...s, playbookHash: HP2 } }));
  const recs = records([...header(A), { type: "VersionRegistered", payload: promoted }, ...day(t, AB), ...fresh,
    snap(t, ["a2", "b2"]), review(t, "a2", "CONFIRM", A), review(t, "b2", "VETO", A)]);
  const scores = arms(recs);
  const inc = byArm(scores, INCUMBENT_ARM_ID)[0]!, rule = byArm(scores, RULE_ARM_ID)[0]!;
  assert.deepEqual([inc.decisionDate, inc.status, inc.score, inc.components], [D, "INCOMPLETE", null, [{ playbookId: "p", share: 0.5, score: null }]]);
  assert.equal(rule.status, "SCORED");
  assert.ok(Math.abs(rule.score! - 0.005) < 1e-15);
  const va = agentValueAdd(withArms(recs, scores), prev);
  assert.deepEqual(va, [{ date: D, score: null, complete: false }]);
  assert.ok(!va.some((d) => d.complete)); // nothing on D enters a comparison
  // The challenger arm likewise.
  const proposal = { proposalId: PID, scope: "agent", operator: "agent_patch", diff: {}, newDef: { kind: "agent", configHash: B }, channel: "NO_REPLAY" } as unknown as Proposal;
  const withChallenger = records([...recs.map(({ seq: _s, prevHash: _p, hash: _h, ...e }) => e as LedgerEvent),
    { type: "ProposalSubmitted", payload: { proposal } },
    { type: "GateVerdict", payload: { proposalId: PID, gate: "G0", date: DAYS[0]!, outcome: "PASS", reasons: [], stats: {}, alphaUsed: null, trialIndex: null, prediction: null } },
    review(t, "a2", "CONFIRM", B, "CHALLENGER", PID)]);
  const ch = agentChallengerArmScores(withChallenger, PID, [], labelsOf(withChallenger), foldVersions(withChallenger), prev, "base", AGENT);
  assert.deepEqual(ch.map((a) => [a.armId, a.status, a.score]), [[challengerArmId(PID), "INCOMPLETE", null]]);
});
