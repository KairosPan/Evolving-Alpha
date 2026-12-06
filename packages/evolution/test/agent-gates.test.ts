// E5 Task 9: the gates of agent-scope proposals — G1 over the clean archive (decision 6), the forward pair in G2 and
// OBSERVATION, recomputation after a global change, and their wiring into stepDay. All data here is synthetic; no model is
// called and no key is needed: challenger "recordings" come from scripted ports or files written by the test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { AllocationState } from "#evaluation/allocation.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { LedgerWriter, segmentPath } from "#ledger/ledger.ts";
import type {
  AgentAction, AgentConfig, AgentSnapshotArchived, GateVerdict, LedgerEvent, LedgerRecord, MarketState, Outcome, Proposal, Signal, VersionRegistered,
} from "#ledger/types.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { REVIEWER_TOOLS, agentConfigHash } from "#evolution/agent-config.ts";
import { AgentPortError, agentRecordingPath, agentRecordingsPort } from "#evolution/agent-port.ts";
import type { AgentPort, AgentRecording } from "#evolution/agent-port.ts";
import { AgentSnapshotError, reviewBatch } from "#evolution/agent-snapshot.ts";
import type { AgentSnapshot } from "#evolution/agent-snapshot.ts";
import {
  AGENT_ARCHIVE_REVIEWS, AWAITING_RECORDINGS, agentG1Evidence, agentInvalidations, archiveReplayPlan, cleanSealedWeeks,
} from "#evolution/agent-gates.ts";
import { AGENT_EVIDENCE_INVALIDATED, agentG2Series, agentPair } from "#evolution/agent-scoring.ts";
import { AGENT_SNAPSHOT_DIR, agentPhaseNeeded, agentWork, stepAgentPhase } from "#evolution/agent-phase.ts";
import type { AgentPhasePorts } from "#evolution/agent-phase.ts";
import { INCUMBENT_ARM_ID } from "#evolution/allocation-layer.ts";
import { challengerArmId } from "#evolution/challenger-arms.ts";
import { testEvolutionConfig } from "#evolution/config.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { foldDefinitions } from "#evolution/definitions.ts";
import { SHADOW_EXECUTION } from "#evolution/execution-port.ts";
import { MONITOR_ROLLBACK, advanceGates, foldInFlight } from "#evolution/gates.ts";
import type { GateContext } from "#evolution/gates.ts";
import { runMonitors } from "#evolution/monitor-wiring.ts";
import { buildProposal } from "#evolution/proposals.ts";
import { recomputeInFlight } from "#evolution/recompute.ts";
import { SealedReuseError, readG1Archive, storeReplayEvidence } from "#evolution/replay-evidence.ts";
import type { G1Evidence } from "#evolution/replay-evidence.ts";
import { pinStore } from "#evolution/runner-ports.ts";
import { G1_EVIDENCE_NOTICE, genesisEvents, stepDay } from "#evolution/step-day.ts";
import { trialIndex } from "#evolution/trials.ts";
import { foldVersions, genesisVersion, promoteScope } from "#evolution/versions.ts";
import { verifyEvolution } from "#evolution/verify.ts";
import { BATCH, FORWARD, GENESIS, appendTo, makePorts, storeUpTo, weekdays } from "./runner-fixture.ts";

const tmp = mkdtempSync(join(tmpdir(), "agent-gates-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

const BASE = testEvolutionConfig();
const STATS = BASE.ruler.stats;
const K = 2;

const cfgOf = (over: Partial<AgentConfig> = {}): AgentConfig => ({
  schema: "agent-config/1", systemPrompt: "Review the given signals only.", sections: [{ id: "role", text: "Confirm or veto each signal." }],
  tools: [...REVIEWER_TOOLS], requestedModel: "deepseek-flash", modelCutoff: null, reasoningEffort: "low", maxSteps: 4, maxToolCalls: 6, ...over,
});
const CFG_A = cfgOf(), A = agentConfigHash(CFG_A);
const CFG_B = cfgOf({ maxSteps: 3 }), B = agentConfigHash(CFG_B);

// ---------------------------------------------------------------------------------------------------------------------
// Synthetic ledgers: one runner day per signal day t (decision day D = the next weekday), two playbooks, an applied table
// per day, labels, signals, settled outcomes and the archived snapshot of each day's review batch. Arms are written by the
// tests that need them.
const CAL = weekdays("2027-02-26", "2028-06-30"); // starts on a Friday: the first decision day is a Monday
const nextOf = (d: IsoDate): IsoDate => CAL[CAL.indexOf(d) + 1]!;
const prevOf = (d: IsoDate): IsoDate | null => CAL[CAL.indexOf(d) - 1] ?? null;
const SEALED = { roleOf: (): string => "FORWARD_SEALED" };
const R1 = "rules-1", R2 = "rules-2";
const HP1 = "1".repeat(64), HP2 = "2".repeat(64);
const SHARES_X: AllocationState = { on: { P1: { EXPANSION: true, REPAIR: true }, P2: { REPAIR: true } }, shares: { P1: { EXPANSION: 0.5, REPAIR: 0.5 }, P2: { REPAIR: 0.5 } } };

const genesisOf = (agent: string | null): VersionRegistered => genesisVersion({
  scopes: {
    "playbook:P1": { kind: "playbook", playbookId: "P1", playbookHash: HP1, status: "active" },
    "playbook:P2": { kind: "playbook", playbookId: "P2", playbookHash: HP2, status: "active" },
    state_rules: { kind: "state_rules", ruleVersion: R1 }, allocation_config: { kind: "allocation_config", configHash: "c0" }, agent: { kind: "agent", configHash: agent },
  },
  rulerHash: "r", riskPolicyVersion: "risk-paper-v0", effectiveDate: CAL[0]!,
});

const signal = (id: string, playbookId: string, hash: string, t: IsoDate, priority: number, state: MarketState): Signal => ({
  signalId: id, playbookId, playbookHash: hash, code: `sh60${String(priority).padStart(4, "0")}`, signalDate: t, decisionDate: nextOf(t), priority,
  entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null }, state: { state, ruleVersion: R1 },
  snapshotId: "synthetic", env: "shadow",
});
const filled = (signalId: string, r: number, profile: Outcome["profile"] = "base"): Outcome => ({
  signalId, rulerHash: "r", profile, status: "FILLED", fillModel: "D_OPEN_APPROX", entry: null, exit: null, blockedDays: 0, corporateActionFactor: 1,
  r, b: null, a: null, tags: [], touchedDates: null,
});

interface Synth { records: LedgerRecord[]; days: { t: IsoDate; D: IsoDate; snap: AgentSnapshotArchived }[]; genesis: VersionRegistered }

/**
 * `n` runner days from CAL[0]. Each day: label `stateOf(i)` (rules R1), two P1 signals (r = 0.02 and 0.01 + 0.001·(i mod 5))
 * and one P2 signal, the applied table SHARES_X, and the archived snapshot of decision 1's batch (K = 2). With the agent
 * layer on (`agent`), the incumbent's recorded reviews confirm the first P1 signal and veto the rest.
 */
function synth(n: number, o: { agent?: string | null; stateOf?: (i: number) => MarketState } = {}): Synth {
  const agent = o.agent ?? null, genesis = genesisOf(agent);
  const records: LedgerRecord[] = [];
  appendTo(records, [{ type: "VersionRegistered", payload: genesis }]);
  for (let i = 0; i < n; i++) {
    const t = CAL[i]!, D = nextOf(t), state = o.stateOf?.(i) ?? "EXPANSION";
    const sigs = [signal(`p1a-${t}`, "P1", HP1, t, 9, state), signal(`p1b-${t}`, "P1", HP1, t, 8, state), signal(`p2-${t}`, "P2", HP2, t, 7, state)];
    appendTo(records, [
      { type: "MarketStateLabeled", payload: { date: t, state, candidate: state, ruleVersion: R1 } },
      ...sigs.map((payload): LedgerEvent => ({ type: "SignalEmitted", payload })),
      { type: "OutcomeSettled", payload: filled(sigs[0]!.signalId, 0.02) },
      { type: "OutcomeSettled", payload: filled(sigs[1]!.signalId, 0.01 + 0.001 * (i % 5)) },
      { type: "OutcomeSettled", payload: filled(sigs[2]!.signalId, 0.005) },
      { type: "AllocationFrozen", payload: { effectiveDate: D, versionId: genesis.versionId, mode: "ADAPTIVE", adaptive: SHARES_X, static: SHARES_X, applied: SHARES_X, configHash: "c0", basis: { segment: t, head: "x" } } },
    ]);
  }
  const days: Synth["days"] = [];
  for (let i = 0; i < n; i++) {
    const t = CAL[i]!, batch = reviewBatch(records, t, K).map((s) => s.signalId);
    const snap: AgentSnapshotArchived = { date: t, decisionDate: nextOf(t), snapshotHash: sha256Hex(`snap|${t}`), path: `${AGENT_SNAPSHOT_DIR}/x.json`, signalIds: batch };
    appendTo(records, [{ type: "AgentSnapshotArchived", payload: snap }]);
    if (agent !== null) {
      appendTo(records, batch.map((signalId, k): LedgerEvent => ({ type: "AgentReviewed", payload: {
        signalId, decisionId: `d-${signalId}`, action: k === 0 ? "CONFIRM" : "VETO", reason: "synthetic", agentConfigHash: agent, role: "INCUMBENT", proposalId: null,
        snapshotHash: snap.snapshotHash, runId: "r", requestedModel: "deepseek-flash", responseModel: null,
      } })));
    }
    days.push({ t, D: nextOf(t), snap });
  }
  return { records, days, genesis };
}

/** The runner day's SegmentStarted (G1 dates its sealed access on it). */
const started = (records: LedgerRecord[], date: IsoDate): void => {
  appendTo(records, [{ type: "SegmentStarted", payload: { date, rulerHash: "r", addendumHash: "a", datasetHash: "d", stateRuleVersion: R1, env: "shadow" } }]);
};

const agentProposal = (id: string, newHash: string, submittedOn: IsoDate, baseVersionId: string, channel: Proposal["channel"]): Proposal => ({
  proposalId: id, scope: "agent", operator: "agent_patch", diff: { config: { maxSteps: 3 } },
  hypothesis: { text: "a stricter reviewer helps", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] },
  preregistration: { minDays: 20, minDiffSignals: 0, maxDays: 120 }, source: "LLM", submittedOn, baseVersionId, newDef: { kind: "agent", configHash: newHash }, channel,
});

/** A scripted challenger recording of a snapshot: confirms every batch signal unless `decide` says otherwise. */
function recording(hash: string, snap: AgentSnapshotArchived, cfg: AgentConfig, decide: (id: string) => AgentAction = () => "CONFIRM"): AgentRecording {
  const reviews = snap.signalIds.map((signalId) => ({ signalId, action: decide(signalId), reason: "scripted" }));
  return {
    snapshotHash: snap.snapshotHash, agentConfigHash: hash, reviews,
    run: {
      runId: `run-${snap.snapshotHash.slice(0, 8)}`, role: "AGENT", inputHash: snap.snapshotHash, presetHash: "p", harnessVersion: "test", requestedModel: cfg.requestedModel,
      responseModels: null, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 }, costCny: 0, outcome: "SUBMITTED", outputHash: null,
    },
  };
}
const portOf = (hash: string, cfg: AgentConfig, snaps: readonly AgentSnapshotArchived[], o: { broken?: string } = {}): AgentPort => {
  const by = new Map(snaps.map((s) => [s.snapshotHash, s]));
  return {
    lookup(h, s) {
      if (s === o.broken) throw new AgentPortError(`recording ${h}/${s}: unreadable`);
      const snap = by.get(s);
      return h === hash && snap !== undefined ? recording(hash, snap, cfg) : null;
    },
  };
};
const noConservative = (): ReadonlyMap<string, Outcome> => new Map();
const isEvidence = (r: G1Evidence | { waiting: number }): r is G1Evidence => !("waiting" in r);
const datesOf = (ev: G1Evidence): IsoDate[] => [
  ...ev.input.val.challenger, ...ev.input.val.incumbent, ...ev.input.valConservative.challenger, ...ev.input.valConservative.incumbent,
  ...ev.input.sealed.flatMap((p) => [...p.challenger, ...p.incumbent]), ...ev.input.byState.flatMap((p) => [...p.challenger, ...p.incumbent]),
].map((d) => d.date);

/** arm:challenger:<id> and arm:incumbent rows for decision day D (SCORED). */
const armRows = (id: string, D: IsoDate, challenger: number, incumbent: number): LedgerEvent[] => [
  { type: "ArmDayScored", payload: { armId: challengerArmId(id), decisionDate: D, profile: "base", state: "EXPANSION", status: "SCORED", score: challenger, components: [] } },
  { type: "ArmDayScored", payload: { armId: INCUMBENT_ARM_ID, decisionDate: D, profile: "base", state: "EXPANSION", status: "SCORED", score: incumbent, components: [] } },
];
const g0Pass = (p: Proposal, date: IsoDate): LedgerEvent[] => [
  { type: "ProposalSubmitted", payload: { proposal: p } },
  { type: "GateVerdict", payload: { proposalId: p.proposalId, gate: "G0", date, outcome: "PASS", reasons: [], stats: {}, alphaUsed: null, trialIndex: null, prediction: null } },
];
const gateCtx = (records: readonly LedgerRecord[], date: IsoDate, cfgFor: (p: Proposal) => AgentConfig): GateContext => ({
  records, versions: foldVersions(records), stats: STATS, date, nextTradingDay: nextOf, gatesPaused: false, promotionsPaused: false, slowLoopFrozen: false,
  agentConfigFor: cfgFor,
});

test("Review Focus 4: no snapshot before the model cutoff enters any L4 evaluation", () => {
  /* 归档 12 个封存周，其中前 5 周在 modelCutoff 之前 → cleanSealedWeeks 只有 7 周；G1 输入与 G2 序列中的每个日期都 > cutoff */
  const w = synth(60);
  const cutoff = w.days[24]!.t; // the last signal day of the 5th decision week
  const cfg = cfgOf({ maxSteps: 3, modelCutoff: cutoff }), hash = agentConfigHash(cfg);
  assert.equal(cleanSealedWeeks(w.records, cfgOf(), SEALED).length, 12, "without a cutoff the whole archive is clean");
  const weeks = cleanSealedWeeks(w.records, cfg, SEALED);
  assert.equal(weeks.length, 7);
  const signalDay = new Map(w.days.map((d) => [d.D, d.t]));
  assert.ok(weeks.flatMap((x) => x.dates).every((D) => signalDay.get(D)! > cutoff));

  // G1: every date of every pair (val, conservative, sealed, by state) has a signal day after the cutoff.
  const submittedOn = nextOf(w.days.at(-1)!.D);
  started(w.records, submittedOn);
  const p = agentProposal("agent-g1", hash, submittedOn, w.genesis.versionId, "WITH_REPLAY");
  const plan = archiveReplayPlan(w.records, p, cfg, SEALED);
  assert.equal(plan.length, 35);
  assert.ok(plan.every((x) => x.date > cutoff));
  const ev = agentG1Evidence(w.records, p, cfg, portOf(hash, cfg, w.days.map((d) => d.snap)), SEALED, 1, noConservative, { k: K, stats: STATS });
  assert.ok(isEvidence(ev));
  const dates = datesOf(ev);
  assert.ok(dates.length >= 2 * 35, "the pairs are not empty");
  assert.ok(dates.every((D) => signalDay.get(D)! > cutoff), "a G1 date at or before the cutoff");
  assert.ok(ev.sealedAccess.ranges.flat().every((D) => signalDay.get(D)! > cutoff));

  // G2: a forward challenger whose (declared) cutoff falls inside its own G2 window. Its pair holds only later days, though
  // both arms were scored on every day; the gate's verdict counts those days only.
  const q = agentProposal("agent-g2", hash, w.days[0]!.t, w.genesis.versionId, "NO_REPLAY");
  appendTo(w.records, g0Pass(q, w.days[0]!.t));
  for (const d of w.days.slice(1)) appendTo(w.records, armRows(q.proposalId, d.D, 0.02, 0.01));
  const all = agentPair(w.records, q.proposalId);
  assert.ok(all.challenger.some((x) => signalDay.get(x.date)! <= cutoff), "non-vacuous: earlier days exist and are scored");
  const s = agentG2Series(w.records, q.proposalId, "G2", cfg, STATS).series;
  assert.equal(s.challenger.length, 35);
  assert.ok([...s.challenger, ...s.incumbent].every((x) => signalDay.get(x.date)! > cutoff), "a G2 date at or before the cutoff");
  const v = advanceGates(gateCtx(w.records, w.days.at(-1)!.D, () => cfg)).find((e) => e.type === "GateVerdict" && e.payload.proposalId === q.proposalId);
  assert.ok(v?.type === "GateVerdict" && v.payload.gate === "G2");
  assert.equal(v.payload.stats.n, 35);
});

test("G1 waits for recordings, then splits clean sealed weeks two to one", () => {
  /* 9 个干净封存周，录制缺 1 个快照 → { waiting: 1 }；补齐后 val 覆盖前 6 周、sealed 覆盖后 3 周 */
  const w = synth(45, { agent: A });
  const submittedOn = nextOf(w.days.at(-1)!.D);
  started(w.records, submittedOn);
  const p = agentProposal("agent-g1", B, submittedOn, w.genesis.versionId, "WITH_REPLAY");
  const snaps = w.days.map((d) => d.snap);
  assert.equal(cleanSealedWeeks(w.records, CFG_B, SEALED).length, 9);
  assert.equal(archiveReplayPlan(w.records, p, CFG_B, SEALED).length, 45);
  const missing = agentG1Evidence(w.records, p, CFG_B, portOf(B, CFG_B, snaps.slice(0, -1)), SEALED, 1, noConservative, { k: K, stats: STATS });
  assert.deepEqual(missing, { waiting: 1 });

  const ev = agentG1Evidence(w.records, p, CFG_B, portOf(B, CFG_B, snaps), SEALED, 3, noConservative, { k: K, stats: STATS });
  assert.ok(isEvidence(ev));
  const D = w.days.map((d) => d.D);
  assert.deepEqual(ev.input.val.challenger.map((x) => x.date), D.slice(0, 30));
  assert.deepEqual(ev.input.sealed.length, 1);
  assert.deepEqual(ev.input.sealed[0]!.challenger.map((x) => x.date), D.slice(30));
  assert.deepEqual(ev.sealedAccess, { proposalId: p.proposalId, scope: "agent", roles: ["FORWARD_SEALED"], ranges: [[D[0]!, D[29]!], [D[30]!, D[44]!]], date: submittedOn });
  assert.equal(ev.input.trialIndex, 3);
  assert.deepEqual(ev.input.neighborMeans, []); // decision 6: no neighbour test
  // The incumbent side is the recorded incumbent (it vetoed the second P1 signal); the challenger confirmed both.
  const day0 = (xs: readonly { date: IsoDate; score: number | null }[]) => xs.find((x) => x.date === D[0])!.score!;
  assert.ok(Math.abs(day0(ev.input.val.incumbent) - 0.5 * (0.02 / K)) < 1e-12);
  assert.ok(Math.abs(day0(ev.input.val.challenger) - 0.5 * ((0.02 + 0.01) / K)) < 1e-12);
  // An unreadable recording is an unavailable (incomplete) day, never "waiting" and never a crash.
  const broken = agentG1Evidence(w.records, p, CFG_B, portOf(B, CFG_B, snaps, { broken: snaps[3]!.snapshotHash }), SEALED, 1, noConservative, { k: K, stats: STATS });
  assert.ok(isEvidence(broken));
  assert.deepEqual(broken.input.val.challenger[3], { date: D[3], score: null, complete: false });
});

test("carry: an AgentSnapshotError from the archive is never swallowed by the agent gates", () => {
  // A snapshot whose day lost its frozen table is a broken ledger: reviewBatch throws AgentSnapshotError and so does G1.
  const w = synth(10);
  const broken = w.records.findIndex((r) => r.type === "AllocationFrozen" && r.payload.basis.segment === w.days[2]!.t);
  const records = w.records.filter((_, i) => i !== broken);
  started(records, nextOf(w.days.at(-1)!.D));
  const p = agentProposal("agent-g1", B, nextOf(w.days.at(-1)!.D), w.genesis.versionId, "WITH_REPLAY");
  assert.throws(() => agentG1Evidence(records, p, CFG_B, portOf(B, CFG_B, w.days.map((d) => d.snap)), SEALED, 1, noConservative, { k: K, stats: STATS }), AgentSnapshotError);
});

test("a forward challenger agent with a constant edge is promoted on the no-replay column", () => {
  /* 挑战者每日比现役多 0.01、表态差异信号充足 → 第 20 个决策日 PROMOTE；生效后 agent.configHash 为挑战者配置 */
  const w = synth(40);
  const p = agentProposal("agent-fwd", B, w.days[0]!.t, w.genesis.versionId, "NO_REPLAY");
  appendTo(w.records, g0Pass(p, w.days[0]!.t));
  const cfgFor = (): AgentConfig => CFG_B;
  let promotedOn: IsoDate | null = null, n = 0;
  for (const d of w.days.slice(1)) {
    // The challenger vetoes the second P1 signal of every batch (the incumbent layer is off: it confirms all): one diff a day.
    appendTo(w.records, d.snap.signalIds.map((signalId, k): LedgerEvent => ({ type: "AgentReviewed", payload: {
      signalId, decisionId: `c-${signalId}`, action: k === 1 ? "VETO" : "CONFIRM", reason: "scripted", agentConfigHash: B, role: "CHALLENGER", proposalId: p.proposalId,
      snapshotHash: d.snap.snapshotHash, runId: "r", requestedModel: "deepseek-flash", responseModel: null,
    } })));
    const inc = 0.01 + 0.002 * (n % 3);
    appendTo(w.records, armRows(p.proposalId, d.D, inc + 0.01, inc));
    n += 1;
    const out = advanceGates(gateCtx(w.records, d.D, cfgFor));
    appendTo(w.records, out);
    const v = out.find((e) => e.type === "GateVerdict" && e.payload.proposalId === p.proposalId)?.payload as GateVerdict;
    if (v.outcome === "PROMOTE") { promotedOn = d.D; break; }
    assert.equal(v.outcome, "CONTINUE", `day ${n}: ${v.reasons.join(",")}`);
  }
  assert.equal(n, 20);
  assert.ok(promotedOn !== null);
  const v = w.records.findLast((r) => r.type === "GateVerdict" && r.payload.outcome === "PROMOTE");
  assert.ok(v?.type === "GateVerdict" && v.payload.stats.diffSignals === 20);
  const effective = nextOf(promotedOn);
  assert.deepEqual(foldVersions(w.records).at(effective).scopes.agent, { kind: "agent", configHash: B });
  assert.deepEqual(foldVersions(w.records).at(promotedOn).scopes.agent, { kind: "agent", configHash: null });
  // Task 8 landed first: the promoted agent is watched by AGENT_VS_RULE from its effective day.
  const check = runMonitors({ records: w.records, versions: foldVersions(w.records), stats: STATS, date: effective, nextTradingDay: nextOf, prevTradingDay: prevOf, port: SHADOW_EXECUTION, decisionDayIndex: (d) => CAL.indexOf(d) })
    .find((e) => e.type === "MonitorChecked" && e.payload.monitor === "AGENT_VS_RULE");
  assert.ok(check?.type === "MonitorChecked" && check.payload.status !== "NOT_APPLICABLE");

  // OBSERVATION, side swap: the new configuration (arm:incumbent) against the previous one — the layer was off, so the
  // unfiltered challenger arm (the rule arm). No crash in advanceGates (carry: challengerSeries has no agent kind).
  const after = w.days.filter((d) => d.t >= effective);
  for (const d of after.slice(0, 3)) appendTo(w.records, [...armRows(p.proposalId, d.D, 0.01, 0.015)]);
  const pair = agentPair(w.records, p.proposalId, { phase: "OBSERVATION", cfg: CFG_B });
  assert.deepEqual(pair.challenger.map((x) => x.score), [0.015, 0.015, 0.015]); // new = arm:incumbent
  assert.deepEqual(pair.incumbent.map((x) => x.score), [0.01, 0.01, 0.01]); // old = the rule arm
  const obs = advanceGates(gateCtx(w.records, after[2]!.D, cfgFor)).find((e) => e.type === "GateVerdict" && e.payload.proposalId === p.proposalId);
  assert.ok(obs?.type === "GateVerdict" && obs.payload.gate === "OBSERVATION");
  assert.equal(foldInFlight(w.records).find((f) => f.proposal.proposalId === p.proposalId)?.phase, "OBSERVATION");
  // Ruling: AGENT_VS_RULE's MONITOR rollback ends the observation at once (ROLLBACK MONITOR_ROLLBACK, no new version).
  const cur = foldVersions(w.records).current();
  appendTo(w.records, [{ type: "Rollback", payload: { scope: "agent", fromVersionId: cur.versionId, toVersionId: cur.versionId, effectiveDate: nextOf(after[2]!.D), cause: "MONITOR", proposalId: p.proposalId } }]);
  const ended = advanceGates(gateCtx(w.records, after[3]!.D, cfgFor));
  assert.deepEqual(ended.map((e) => e.type), ["GateVerdict"]);
  const g = ended[0]!;
  assert.ok(g.type === "GateVerdict" && g.payload.outcome === "ROLLBACK");
  assert.deepEqual(g.payload.reasons, [MONITOR_ROLLBACK]);
});

test("after a state_rules promotion, days whose review batch changed without a recording are invalidated", () => {
  /* 新规则使第 31–35 日的入选批次多出 1 个信号、且无挑战者录制 → agentInvalidations 列出这 5 天；
     agentPair 中这些日子 complete 为 false；批次未变的日子沿用原录制、数值不变 */
  // Rules R1 label every day EXPANSION (P1 only); rules R2 label days 31–35 REPAIR, where P2 has a share too.
  const w = synth(40);
  const p = agentProposal("agent-rc", B, w.days[0]!.t, w.genesis.versionId, "NO_REPLAY");
  appendTo(w.records, g0Pass(p, w.days[0]!.t));
  for (const [i, d] of w.days.entries()) {
    if (i === 0) continue;
    appendTo(w.records, d.snap.signalIds.map((signalId): LedgerEvent => ({ type: "AgentReviewed", payload: {
      signalId, decisionId: `c-${signalId}`, action: "CONFIRM", reason: "scripted", agentConfigHash: B, role: "CHALLENGER", proposalId: p.proposalId,
      snapshotHash: d.snap.snapshotHash, runId: "r", requestedModel: "deepseek-flash", responseModel: null,
    } })));
    appendTo(w.records, armRows(p.proposalId, d.D, 0.01 + 0.001 * i, 0.01));
  }
  const before = agentPair(w.records, p.proposalId);
  const changedDays = w.days.slice(30, 35); // days 31–35
  // The state_rules promotion and the relabel stepDay writes on its effective day.
  const promoteOn = nextOf(w.days.at(-1)!.D);
  const cur = foldVersions(w.records).current();
  const v = promoteScope(cur, "state_rules", { kind: "state_rules", ruleVersion: R2 }, { proposalId: "rules-p", effectiveDate: promoteOn });
  const cause = { proposalId: "rules-p", scope: "state_rules", fromVersionId: cur.versionId, toVersionId: v.versionId, effectiveDate: promoteOn };
  appendTo(w.records, [{ type: "VersionRegistered", payload: v }, { type: "Promotion", payload: cause }]);
  started(w.records, promoteOn);
  appendTo(w.records, w.days.map((d, i): LedgerEvent => {
    const state: MarketState = i >= 30 && i < 35 ? "REPAIR" : "EXPANSION";
    return { type: "MarketStateLabeled", payload: { date: d.t, state, candidate: state, ruleVersion: R2 } };
  }));
  for (const d of changedDays) {
    assert.equal(reviewBatch(w.records, d.t, K, new Map(w.days.map((x, i) => [x.t, (i >= 30 && i < 35 ? "REPAIR" : "EXPANSION") as MarketState]))).length, d.snap.signalIds.length + 1);
  }
  const inv = agentInvalidations(w.records, cause, K);
  assert.deepEqual(inv, [{ proposalId: p.proposalId, invalidDays: changedDays.map((d) => d.D) }]);
  const recomputed = recomputeInFlight(w.records, cause, promoteOn, K);
  assert.deepEqual(recomputed.map((r) => [r.proposalId, r.reason, r.days]), [[p.proposalId, "GLOBAL_PROMOTION", 5]]);
  // The notice stepDay writes after the EvidenceRecomputed; agentPair reads it.
  appendTo(w.records, [{ type: "Notice", payload: { date: promoteOn, level: "INFO", code: AGENT_EVIDENCE_INVALIDATED, text: canonicalJson(inv[0]) } }]);
  const after = agentPair(w.records, p.proposalId);
  const changed = new Set(changedDays.map((d) => d.D));
  for (const [i, x] of after.challenger.entries()) {
    if (changed.has(x.date)) {
      assert.deepEqual([x.complete, after.incumbent[i]!.complete, x.score], [false, false, null]);
    } else {
      assert.deepEqual(x, before.challenger[i]);
      assert.deepEqual(after.incumbent[i], before.incumbent[i]);
    }
  }
  assert.equal(after.challenger.filter((x) => !x.complete).length, 5);
  // Without a recording for the extra signal the day stays invalid; with the challenger's (and no incumbent: layer off)
  // review of the whole new batch on that day it would not be.
  const covered = [...w.records];
  const d31 = changedDays[0]!;
  appendTo(covered, [{ type: "AgentReviewed", payload: {
    signalId: `p2-${d31.t}`, decisionId: "extra", action: "CONFIRM", reason: "scripted", agentConfigHash: B, role: "CHALLENGER", proposalId: p.proposalId,
    snapshotHash: d31.snap.snapshotHash, runId: "r", requestedModel: "deepseek-flash", responseModel: null,
  } }]);
  assert.deepEqual(agentInvalidations(covered, cause, K)[0]!.invalidDays, changedDays.slice(1).map((d) => d.D));
});

// ---------------------------------------------------------------------------------------------------------------------
// stepDay wiring over the runner fixture: the agent layer on with CFG_A, G1 of an agent_patch in the WITH_REPLAY lane.
const PRICES = { "deepseek-flash": { inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.5 } };
const CONFIG: EvolutionConfig = {
  ...BASE, addendum4: { ...BASE.addendum4, llm: { dailyBudgetCny: 10, prices: PRICES } },
  addendum5: { ...BASE.addendum5!, archive: { minCleanSealedWeeks: 1, minReviewedSignals: 1 } },
};
const LAST = FORWARD[FORWARD.length - 1]!;
const fnext = (d: IsoDate): IsoDate => storeUpTo(LAST).nextTradingDay(d)!;

function runnerGenesis(): LedgerEvent[] {
  const reg = buildRegistry(BATCH);
  return genesisEvents({
    registry: reg, lock: makeLock(reg, stateRulesVersion(STATE_RULES_V1), "t", GENESIS), config: CONFIG, effectiveDate: GENESIS,
    stateRuleVersion: stateRulesVersion(STATE_RULES_V1), datasetHash: pinStore(storeUpTo(GENESIS), GENESIS).datasetHash, devLedgerHead: "none",
  }).flatMap((e): LedgerEvent[] => {
    if (e.type !== "VersionRegistered") return [e];
    const scopes = structuredClone(e.payload.scopes);
    for (const [k, s] of Object.entries(scopes)) if (s.kind === "playbook") scopes[k] = { ...s, status: "active" };
    scopes.agent = { kind: "agent", configHash: A };
    return [{ type: "DefinitionStored", payload: { defHash: A, kind: "agent", body: structuredClone(CFG_A) } },
      { type: "VersionRegistered", payload: genesisVersion({ scopes, rulerHash: e.payload.rulerHash, riskPolicyVersion: e.payload.riskPolicyVersion, effectiveDate: e.payload.effectiveDate }) }];
  });
}

/** Writes a recording as the CLI stores it (<ns>/llm/agent/<configHash>/<snapshotHash>/). */
function writeRecording(llm: string, cfg: AgentConfig, s: AgentSnapshot, decide: (id: string) => AgentAction = () => "CONFIRM"): void {
  const h = sha256Hex(canonicalJson(s)), d = join(llm, agentRecordingPath(agentConfigHash(cfg), h));
  mkdirSync(d, { recursive: true });
  const reviews = s.items.map((i) => ({ signalId: i.signalId, action: decide(i.signalId), reason: "synthetic" }));
  writeFileSync(join(d, "input.json"), JSON.stringify(s));
  writeFileSync(join(d, "reviews.json"), JSON.stringify(reviews));
  writeFileSync(join(d, "run.json"), JSON.stringify({
    runId: `run-${h.slice(0, 8)}-${agentConfigHash(cfg).slice(0, 8)}`, role: "AGENT", inputHash: h, presetHash: "e".repeat(64), harnessVersion: "test",
    requestedModel: cfg.requestedModel, responseModels: null, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, reasoningTokens: 0 }, costCny: 0.01,
    outcome: "SUBMITTED", outputHash: sha256Hex(JSON.stringify(reviews)),
  }));
}

test("carry: stepDay routes an agent G1 — AWAITING_RECORDINGS until agent-g1's runs are ledgered, then one sealed read, archived and reused", () => {
  const ns = join(tmp, "runner"), llm = join(ns, "llm"), snaps = join(ns, AGENT_SNAPSHOT_DIR), dir = join(ns, "segments");
  mkdirSync(dir, { recursive: true });
  const records: LedgerRecord[] = [];
  const commit = (path: string, events: readonly LedgerEvent[]): LedgerEvent[] => {
    const last = records.at(-1);
    const wr = LedgerWriter.create(path, last === undefined ? undefined : { prevHash: last.hash, firstSeq: last.seq + 1 });
    records.push(...events.map((e) => wr.append(e)));
    wr.commit();
    return [...events];
  };
  commit(segmentPath(dir, GENESIS), runnerGenesis());
  const lock = makeLock(buildRegistry(BATCH), stateRulesVersion(STATE_RULES_V1), "t", GENESIS);
  const replay = storeReplayEvidence({ ruler: CONFIG.ruler, lock, workDir: ns, forwardSealedMinDays: 5, load: () => { throw new Error("an agent G1 replays nothing"); } });
  const conservative = (signals: readonly Signal[]): ReadonlyMap<string, Outcome> => new Map(records.flatMap((r) =>
    (r.type === "OutcomeSettled" && signals.some((s) => s.signalId === r.payload.signalId) ? [[r.payload.signalId, { ...r.payload, profile: "conservative" as const }] as const] : [])));
  const ports = (D: IsoDate) => makePorts(CONFIG, D, { replay, agents: agentRecordingsPort(llm), conservativeOutcomes: conservative });
  const phase = (D: IsoDate): AgentPhasePorts => ({ store: pinStore(storeUpTo(D), D), agents: agentRecordingsPort(llm), snapshotsDir: snaps, execution: SHADOW_EXECUTION, nextTradingDay: fnext });
  const day = (D: IsoDate): LedgerEvent[] => {
    const main = commit(segmentPath(dir, D), stepDay(records, D, CONFIG, ports(D)));
    if (!agentPhaseNeeded(records, D)) return main;
    for (const j of agentWork(records, D, CONFIG, pinStore(storeUpTo(D), D)).jobs) if (j.role === "INCUMBENT") writeRecording(llm, j.config, agentWork(records, D, CONFIG, pinStore(storeUpTo(D), D)).snapshot);
    return [...main, ...commit(segmentPath(dir, D, "agent"), stepAgentPhase(records, D, CONFIG, phase(D)))];
  };
  const S = FORWARD[14]!; // after the forward-sealed decision week 2027-02-01..05
  for (const D of FORWARD.filter((d) => d <= S)) day(D);
  const p = buildProposal({
    scope: "agent", operator: "agent_patch", diff: { config: { maxSteps: 3 } }, hypothesis: { text: "a stricter reviewer helps", direction: "UP", magnitude: null, states: [] },
    basis: { ledgerRefs: [], tags: [], passages: [] },
  }, { source: "LLM", submittedOn: S, version: foldVersions(records).current(), defs: foldDefinitions(records, CONFIG.ruler), ruler: CONFIG.ruler, stats: CONFIG.ruler.stats,
    agent: { records, split: makePorts(CONFIG, S).split, addendum5: CONFIG.addendum5! } });
  assert.equal(p.channel, "WITH_REPLAY");
  commit(join(dir, `${S}.manual-1.jsonl`), g0Pass(p, S)); // as the proposer's G0 PASS would leave it (in-process test)
  const plan = archiveReplayPlan(records, p, CFG_B, makePorts(CONFIG, S).split);
  assert.ok(plan.length >= 1, "the fixture must plan at least one archived snapshot");
  const verdicts = (events: readonly LedgerEvent[]) => events.flatMap((e) => (e.type === "GateVerdict" && e.payload.proposalId === p.proposalId ? [e.payload] : []));

  // Day 1: nothing recorded. CONTINUE AWAITING_RECORDINGS, no trial, no grant, no sealed read.
  const [N1, N2, N3] = FORWARD.filter((d) => d > S) as [IsoDate, IsoDate, IsoDate];
  const e1 = day(N1);
  assert.deepEqual(verdicts(e1).map((v) => [v.gate, v.outcome, v.reasons, v.trialIndex, v.stats.waiting]), [["G1", "CONTINUE", [AWAITING_RECORDINGS], null, plan.length]]);
  assert.ok(!e1.some((e) => e.type === "HiddenReplayGranted" || e.type === "SealedAccessed"));
  assert.equal(trialIndex(records, "agent"), 1);
  // Day 2: recordings stored but not ledgered (a crashed agent-g1): still waiting — only the ledger decides.
  for (const x of plan) {
    const s = JSON.parse(readFileSync(join(snaps, `${x.snapshotHash}.json`), "utf8")) as AgentSnapshot;
    writeRecording(llm, CFG_B, s);
  }
  assert.deepEqual(verdicts(day(N2)).map((v) => [v.outcome, v.reasons]), [["CONTINUE", [AWAITING_RECORDINGS]]]);
  // agent-g1 ledgers the runs (manual segment of the last runner day); day 3 judges.
  const port = agentRecordingsPort(llm);
  commit(join(dir, `${N2}.manual-1.jsonl`), [
    { type: "Notice", payload: { date: N2, level: "INFO", code: AGENT_ARCHIVE_REVIEWS, text: canonicalJson({ proposalId: p.proposalId }) } },
    ...plan.map((x): LedgerEvent => ({ type: "LlmRunRecorded", payload: { ...port.lookup(B, x.snapshotHash)!.run, date: N2, recording: `llm/${agentRecordingPath(B, x.snapshotHash)}` } })),
  ]);
  const before = [...records];
  const e3 = day(N3);
  const order = e3.filter((e) => ["HiddenReplayGranted", "SealedAccessed"].includes(e.type) || (e.type === "GateVerdict" && e.payload.proposalId === p.proposalId)
    || (e.type === "Notice" && e.payload.code === G1_EVIDENCE_NOTICE)).map((e) => e.type);
  assert.deepEqual(order, ["HiddenReplayGranted", "SealedAccessed", "GateVerdict", "Notice"]);
  const g1 = verdicts(e3)[0]!;
  assert.equal(g1.gate, "G1");
  assert.equal(g1.trialIndex, 1); // the AWAITING verdicts were not trials
  assert.ok(g1.outcome === "PASS" || g1.outcome === "VETO");
  const sealed = e3.find((e) => e.type === "SealedAccessed");
  assert.ok(sealed?.type === "SealedAccessed" && sealed.payload.roles.join() === "FORWARD_SEALED" && sealed.payload.date === N3);
  assert.equal(trialIndex(records, "agent"), 2);
  // Archived for verify: readG1Archive returns it, and a recomputation that may only read the archive reproduces the day.
  const archived = readG1Archive(ns, p.proposalId);
  assert.ok(archived !== null && canonicalJson(archived.sealedAccess) === canonicalJson(sealed.payload));
  const fromArchive = { ...replay, agentEvidence: () => archived };
  const again = stepDay(before, N3, CONFIG, { ...ports(N3), replay: fromArchive, agents: { lookup: (h, s) => port.lookup(h, s) } });
  assert.equal(canonicalJson(again), canonicalJson(e3.slice(0, again.length)));
  // Sealed data is read once per proposal: with its SealedAccessed on the ledger the port refuses a second read.
  const grant = e3.find((e) => e.type === "HiddenReplayGranted");
  assert.ok(grant?.type === "HiddenReplayGranted");
  assert.throws(() => replay.agentEvidence!(p, records, grant.payload, () => archived), SealedReuseError);
  assert.notEqual(foldInFlight(records).find((f) => f.proposal.proposalId === p.proposalId)?.phase, "G1");
});

test("fix round 1: one unclean snapshot drops its whole week (mixed-week contamination)", () => {
  // 3 decision weeks; the model cutoff falls on the middle signal day of week 2, so that week mixes clean and unclean days.
  const w = synth(15);
  const cutoff = w.days[7]!.t; // week 2 holds days 5..9: 5–7 at or before the cutoff, 8–9 after it
  const cfg = cfgOf({ maxSteps: 3, modelCutoff: cutoff }), hash = agentConfigHash(cfg);
  const weeks = cleanSealedWeeks(w.records, cfg, SEALED);
  assert.deepEqual(weeks.map((x) => x.dates), [w.days.slice(10, 15).map((d) => d.D)], "only week 3 is clean");
  // Days 8–9 are after the cutoff but share week 2 with unclean days: they enter neither the plan nor any G1 pair.
  const submittedOn = nextOf(w.days.at(-1)!.D);
  started(w.records, submittedOn);
  const p = agentProposal("agent-mixed", hash, submittedOn, w.genesis.versionId, "WITH_REPLAY");
  const plan = archiveReplayPlan(w.records, p, cfg, SEALED).map((x) => x.date);
  assert.deepEqual(plan, w.days.slice(10).map((d) => d.t));
  const ev = agentG1Evidence(w.records, p, cfg, portOf(hash, cfg, w.days.map((d) => d.snap)), SEALED, 1, noConservative, { k: K, stats: STATS });
  assert.ok(isEvidence(ev));
  const used = new Set(datesOf(ev));
  for (const d of w.days.slice(8, 10)) assert.ok(!used.has(d.D), `${d.D} of the mixed week entered G1`);
});

test("fix round 1 (I2): an agent→agent promotion observes the new configuration against the replaced one (stepDay, agent phase, verify)", () => {
  // The genesis has A in force and B's agent_patch already promoted (effective FORWARD[0]); written into the genesis, which
  // verify chain-reads, so every later segment is recomputed. B vetoes the first signal of each batch, A confirms all.
  const ns = join(tmp, "obs"), llm = join(ns, "llm"), snaps = join(ns, AGENT_SNAPSHOT_DIR), dir = join(ns, "segments");
  mkdirSync(dir, { recursive: true });
  const gen = runnerGenesis();
  const tmpRecs: LedgerRecord[] = [];
  appendTo(tmpRecs, gen);
  const p = buildProposal({
    scope: "agent", operator: "agent_patch", diff: { config: { maxSteps: 3 } }, hypothesis: { text: "B beats A", direction: "UP", magnitude: null, states: [] },
    basis: { ledgerRefs: [], tags: [], passages: [] },
  }, { source: "HUMAN", submittedOn: GENESIS, version: foldVersions(tmpRecs).current(), defs: foldDefinitions(tmpRecs, CONFIG.ruler), ruler: CONFIG.ruler, stats: CONFIG.ruler.stats });
  assert.equal((p.newDef as { configHash: string }).configHash, B);
  const cur = foldVersions(tmpRecs).current();
  const v = promoteScope(cur, "agent", p.newDef, { proposalId: p.proposalId, effectiveDate: FORWARD[0]! });
  const genesis: LedgerEvent[] = [
    ...gen,
    { type: "DefinitionStored", payload: { defHash: B, kind: "agent", body: structuredClone(CFG_B) } },
    ...g0Pass(p, GENESIS),
    { type: "GateVerdict", payload: { proposalId: p.proposalId, gate: "G2", date: GENESIS, outcome: "PROMOTE", reasons: ["BOUNDARY_CROSSED"], stats: {}, alphaUsed: null, trialIndex: null, prediction: null } },
    { type: "VersionRegistered", payload: v },
    { type: "Promotion", payload: { proposalId: p.proposalId, scope: "agent", fromVersionId: cur.versionId, toVersionId: v.versionId, effectiveDate: v.effectiveDate } },
  ];
  const records: LedgerRecord[] = [];
  const commit = (path: string, events: readonly LedgerEvent[]): void => {
    const last = records.at(-1);
    const wr = LedgerWriter.create(path, last === undefined ? undefined : { prevHash: last.hash, firstSeq: last.seq + 1 });
    records.push(...events.map((e) => wr.append(e)));
    wr.commit();
  };
  commit(segmentPath(dir, GENESIS), genesis);
  assert.equal(foldInFlight(records).find((f) => f.proposal.proposalId === p.proposalId)?.phase, "OBSERVATION");
  const ports = (D: IsoDate) => makePorts(CONFIG, D, { agents: agentRecordingsPort(llm), conservativeOutcomes: () => new Map() });
  const phase = (D: IsoDate): AgentPhasePorts => ({ store: pinStore(storeUpTo(D), D), agents: agentRecordingsPort(llm), snapshotsDir: snaps, execution: SHADOW_EXECUTION, nextTradingDay: fnext });
  const vetoFirst = (s: AgentSnapshot) => (id: string): AgentAction => (id === s.items[0]?.signalId ? "VETO" : "CONFIRM");
  for (const D of FORWARD) {
    commit(segmentPath(dir, D), stepDay(records, D, CONFIG, ports(D)));
    if (!agentPhaseNeeded(records, D)) continue;
    const work = agentWork(records, D, CONFIG, pinStore(storeUpTo(D), D));
    // From the effective day: the incumbent is B, and while the observation runs A reviews as its challenger under the
    // proposal id (after the observation ends, PASSED, only the incumbent remains).
    const observing = foldInFlight(records).find((f) => f.proposal.proposalId === p.proposalId)?.phase === "OBSERVATION";
    assert.deepEqual(work.jobs.map((j) => [j.kind, j.agentConfigHash, j.role, j.proposalId]),
      [["INCUMBENT", B, "INCUMBENT", null], ...(observing ? [["CHALLENGER_FORWARD", A, "CHALLENGER", p.proposalId]] : [])]);
    for (const j of work.jobs) writeRecording(llm, j.config, work.snapshot, j.agentConfigHash === B ? vetoFirst(work.snapshot) : undefined);
    commit(segmentPath(dir, D, "agent"), stepAgentPhase(records, D, CONFIG, phase(D)));
  }
  const reviewsOfA = records.filter((r) => r.type === "AgentReviewed" && r.payload.agentConfigHash === A);
  assert.ok(reviewsOfA.length > 0);
  assert.ok(reviewsOfA.every((r) => r.type === "AgentReviewed" && r.payload.role === "CHALLENGER" && r.payload.proposalId === p.proposalId));
  const arm = records.flatMap((r) => (r.type === "ArmDayScored" && r.payload.armId === challengerArmId(p.proposalId) ? [r.payload] : []));
  assert.ok(arm.some((a) => a.status === "SCORED"), "arm:challenger:<id> scores the replaced configuration");
  const pair = agentPair(records, p.proposalId, { phase: "OBSERVATION", cfg: CFG_B });
  assert.ok(pair.diffSignals > 0, "B and A differ on the swapped pair");
  assert.ok(pair.challenger.some((d) => d.complete));
  const obs = records.flatMap((r) => (r.type === "GateVerdict" && r.payload.proposalId === p.proposalId && r.payload.gate === "OBSERVATION" ? [r.payload] : []));
  assert.ok(obs.some((x) => x.outcome !== "PAUSED" && !x.reasons.includes(MONITOR_ROLLBACK) && (x.stats.n ?? 0) > 0), JSON.stringify(obs.map((x) => [x.outcome, x.reasons, x.stats.n])));
  assert.deepEqual(verifyEvolution(dir, CONFIG, (D) => ports(D), (D) => phase(D)), { ok: true, firstMismatch: null, reason: null });
});
