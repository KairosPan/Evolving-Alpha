// E5 Task 7: the agent phase (stepAgentPhase), the move of the ExecutionRef to the agent segment, the budget order and the
// verify replay of agent segments. All data here is synthetic; no model is called and no key is needed: recordings are
// written by the test into a scratch namespace exactly as the CLI stores them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { LedgerWriter, segmentPath } from "#ledger/ledger.ts";
import type { AgentAction, AgentConfig, ArmDayScore, LedgerEvent, LedgerRecord, Proposal } from "#ledger/types.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { REVIEWER_TOOLS, agentConfigHash } from "#evolution/agent-config.ts";
import { AgentSnapshotError, snapshotHash } from "#evolution/agent-snapshot.ts";
import type { AgentSnapshot } from "#evolution/agent-snapshot.ts";
import { agentRecordingPath, agentRecordingsPort } from "#evolution/agent-port.ts";
import { agentChallengerArmScores, agentPair } from "#evolution/agent-scoring.ts";
import {
  AGENT_SNAPSHOT_DIR, AGENT_UNAVAILABLE, AgentPhaseError, agentPhaseNeeded, agentWork, decisionIdOf, reservedAhead, reviewCeiling, stepAgentPhase,
} from "#evolution/agent-phase.ts";
import type { AgentPhasePorts } from "#evolution/agent-phase.ts";
import { testEvolutionConfig } from "#evolution/config.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { foldDefinitions } from "#evolution/definitions.ts";
import { SHADOW_EXECUTION, instructionHash } from "#evolution/execution-port.ts";
import type { BudgetInstruction, ExecutionPort } from "#evolution/execution-port.ts";
import { labelsAsOfDay } from "#evolution/labels.ts";
import { buildProposal } from "#evolution/proposals.ts";
import { ingestDrafts } from "#evolution/proposer.ts";
import type { Recording } from "#evolution/proposer.ts";
import { pinStore } from "#evolution/runner-ports.ts";
import { genesisEvents, stepDay } from "#evolution/step-day.ts";
import { foldVersions, genesisVersion, promoteScope } from "#evolution/versions.ts";
import { verifyEvolution } from "#evolution/verify.ts";
import { BATCH, FORWARD, GENESIS, appendTo, makePorts, revisedConfig, storeUpTo } from "./runner-fixture.ts";
import { manualSegmentPath } from "#ledger/ledger.ts";
import { HUMAN_PROPOSAL } from "#evolution/step-day.ts";
import { RULER_REVISION, assertSingleCaliber, calibrated, chainKey, chainOf, rulerArchivePath } from "#evolution/revision.ts";
import { challengerArmId } from "#evolution/challenger-arms.ts";
import { foldInFlight } from "#evolution/gates.ts";

const tmp = mkdtempSync(join(tmpdir(), "agent-phase-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
let worlds = 0;

const PRICES = {
  "deepseek-flash": { inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.5 },
  "deepseek-v4-pro": { inputPerMTok: 4, outputPerMTok: 16, cacheReadPerMTok: 1 },
};
const BASE = testEvolutionConfig();
const CONFIG: EvolutionConfig = { ...BASE, addendum4: { ...BASE.addendum4, llm: { dailyBudgetCny: 10, prices: PRICES } } };
const K = CONFIG.ruler.slotsPerPlaybook;

const CFG_A: AgentConfig = {
  schema: "agent-config/1", systemPrompt: "Review the given signals only.", sections: [{ id: "role", text: "Confirm or veto each signal." }],
  tools: [...REVIEWER_TOOLS], requestedModel: "deepseek-flash", modelCutoff: null, reasoningEffort: "low", maxSteps: 4, maxToolCalls: 6,
};
const A = agentConfigHash(CFG_A);
const T = FORWARD[10]!; // 2027-02-02: the first day whose review batch is not empty in this world
const LAST = FORWARD[FORWARD.length - 1]!;
const prev = (d: IsoDate): IsoDate | null => storeUpTo(LAST).prevTradingDay(d);
const next = (d: IsoDate): IsoDate => storeUpTo(LAST).nextTradingDay(d)!;

/** The genesis with both playbooks active (so tables give shares) and the agent layer on with `agent` (or off). */
function genesis(agent: AgentConfig | null): LedgerEvent[] {
  const reg = buildRegistry(BATCH);
  const events = genesisEvents({
    registry: reg, lock: makeLock(reg, stateRulesVersion(STATE_RULES_V1), "t", GENESIS), config: CONFIG, effectiveDate: GENESIS,
    stateRuleVersion: stateRulesVersion(STATE_RULES_V1), datasetHash: pinStore(storeUpTo(GENESIS), GENESIS).datasetHash, devLedgerHead: "none",
  });
  return events.flatMap((e): LedgerEvent[] => {
    if (e.type !== "VersionRegistered") return [e];
    const scopes = structuredClone(e.payload.scopes);
    for (const [k, s] of Object.entries(scopes)) if (s.kind === "playbook") scopes[k] = { ...s, status: "active" };
    scopes.agent = { kind: "agent", configHash: agent === null ? null : agentConfigHash(agent) };
    const v: LedgerEvent = { type: "VersionRegistered", payload: genesisVersion({ scopes, rulerHash: e.payload.rulerHash, riskPolicyVersion: e.payload.riskPolicyVersion, effectiveDate: e.payload.effectiveDate }) };
    return agent === null ? [v] : [{ type: "DefinitionStored", payload: { defHash: agentConfigHash(agent), kind: "agent", body: structuredClone(agent) } }, v];
  });
}

interface World { ns: string; llm: string; dir: string; records: LedgerRecord[] }

function world(agent: AgentConfig | null = CFG_A): World {
  const ns = join(tmp, `ns-${worlds++}`), dir = join(ns, "segments");
  mkdirSync(dir, { recursive: true });
  const w: World = { ns, llm: join(ns, "llm"), dir, records: [] };
  commit(w, segmentPath(dir, GENESIS), genesis(agent));
  return w;
}

function commit(w: World, path: string, events: readonly LedgerEvent[]): LedgerRecord[] {
  const last = w.records.at(-1);
  const writer = LedgerWriter.create(path, last === undefined ? undefined : { prevHash: last.hash, firstSeq: last.seq + 1 });
  const out = events.map((e) => writer.append(e));
  writer.commit();
  w.records.push(...out);
  return out;
}

function phasePorts(w: World, D: IsoDate, over: Partial<AgentPhasePorts> = {}): AgentPhasePorts {
  return {
    store: pinStore(storeUpTo(D), D), agents: agentRecordingsPort(w.llm), snapshotsDir: join(w.ns, AGENT_SNAPSHOT_DIR), execution: SHADOW_EXECUTION,
    nextTradingDay: next, ...over,
  };
}

/** A capturing execution port: the instructions it was handed. */
function capturing(): { port: ExecutionPort; seen: BudgetInstruction[] } {
  const seen: BudgetInstruction[] = [];
  return { seen, port: { ...SHADOW_EXECUTION, submitDailyBudget: (i) => { seen.push(structuredClone(i)); return SHADOW_EXECUTION.submitDailyBudget(i); } } };
}

/** Writes a recording as the CLI stores it: <ns>/llm/agent/<configHash>/<snapshotHash>/{input,reviews,run}.json. */
function writeRecording(w: World, cfg: AgentConfig, s: AgentSnapshot, o: {
  decide?: (signalId: string) => AgentAction; reviews?: unknown; costCny?: number | null; outcome?: "SUBMITTED" | "NO_SUBMISSION" | "ERROR";
  responseModels?: string[] | null; requestedModel?: string;
} = {}): string {
  const h = snapshotHash(s), d = join(w.llm, agentRecordingPath(agentConfigHash(cfg), h));
  mkdirSync(d, { recursive: true });
  const reviews = o.reviews ?? s.items.map((i) => ({ signalId: i.signalId, action: o.decide?.(i.signalId) ?? "CONFIRM", reason: "synthetic" }));
  writeFileSync(join(d, "input.json"), JSON.stringify(s));
  writeFileSync(join(d, "reviews.json"), JSON.stringify(reviews));
  writeFileSync(join(d, "run.json"), JSON.stringify({
    runId: `run-${h.slice(0, 8)}-${agentConfigHash(cfg).slice(0, 8)}`, role: "AGENT", inputHash: h, presetHash: "e".repeat(64), harnessVersion: "test",
    requestedModel: o.requestedModel ?? cfg.requestedModel, responseModels: o.responseModels === undefined ? ["deepseek-flash-2027-01"] : o.responseModels,
    usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, reasoningTokens: 0 }, costCny: o.costCny === undefined ? 0.01 : o.costCny,
    outcome: o.outcome ?? "SUBMITTED", outputHash: sha256Hex(JSON.stringify(reviews)),
  }));
  return d;
}

/**
 * Runner days: each main segment, then (when it left the ExecutionRef out) the incumbent's recording — unless `skip(D)` —
 * and the agent segment. `mainOnly` stops after the main segment of the last day.
 */
function runDays(w: World, days: readonly IsoDate[], o: { skip?: (D: IsoDate) => boolean; mainOnly?: boolean; config?: EvolutionConfig } = {}): void {
  const cfg = o.config ?? CONFIG;
  days.forEach((D, i) => {
    commit(w, segmentPath(w.dir, D), stepDay(w.records, D, cfg, makePorts(cfg, D)));
    if (o.mainOnly === true && i === days.length - 1) return;
    if (!agentPhaseNeeded(w.records, D)) return;
    const work = agentWork(w.records, D, cfg, pinStore(storeUpTo(D), D));
    for (const j of work.jobs) if (j.role === "INCUMBENT" && o.skip?.(D) !== true) writeRecording(w, j.config, work.snapshot);
    commit(w, segmentPath(w.dir, D, "agent"), stepAgentPhase(w.records, D, cfg, phasePorts(w, D)));
  });
}

const upTo = (d: IsoDate): IsoDate[] => FORWARD.filter((x) => x <= d);
const types = (events: readonly LedgerEvent[]): string[] => events.map((e) => e.type);

/** An HUMAN agent_patch (NO_REPLAY: G0 PASS goes straight to G2), its G0 PASS on `date`, appended to `records`. */
function challengerInG2(records: LedgerRecord[], date: IsoDate, patch: Partial<AgentConfig>): Proposal {
  const p = buildProposal({
    scope: "agent", operator: "agent_patch", diff: { config: patch }, hypothesis: { text: "a stricter reviewer helps", direction: "UP", magnitude: null, states: [] },
    basis: { ledgerRefs: [], tags: [], passages: [] },
  }, { source: "HUMAN", submittedOn: date, version: foldVersions(records).current(), defs: foldDefinitions(records, CONFIG.ruler), ruler: CONFIG.ruler, stats: CONFIG.ruler.stats });
  assert.equal(p.channel, "NO_REPLAY");
  appendTo(records, [
    { type: "ProposalSubmitted", payload: { proposal: p } },
    { type: "GateVerdict", payload: { proposalId: p.proposalId, gate: "G0", date, outcome: "PASS", reasons: [], stats: {}, alphaUsed: null, trialIndex: null, prediction: null } },
  ]);
  return p;
}

/** A proposer run of `date` that cost `costCny` (the day's spend before the agent phase). */
const proposerRun = (date: IsoDate, costCny: number): LedgerEvent => ({
  type: "LlmRunRecorded",
  payload: {
    runId: "proposer-run", role: "PROPOSER", date, inputHash: "a".repeat(64), presetHash: "b".repeat(64), harnessVersion: "test", requestedModel: "deepseek-flash",
    responseModels: null, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, reasoningTokens: 0 }, costCny, outcome: "SUBMITTED", outputHash: null, recording: `llm/${"a".repeat(64)}`,
  },
});

test("the main segment leaves the ExecutionRef to the agent segment, which archives the snapshot first and writes the instruction last", () => {
  const w = world();
  runDays(w, upTo(T), { mainOnly: true });
  const mainOfT = w.records.slice(w.records.findIndex((r) => r.type === "SegmentStarted" && r.payload.date === T));
  assert.equal(mainOfT.some((r) => r.type === "ExecutionRef"), false);
  assert.equal(agentPhaseNeeded(w.records, T), true);
  const work = agentWork(w.records, T, CONFIG, pinStore(storeUpTo(T), T));
  assert.ok(work.snapshot.items.length >= 1, "the fixture day must review at least one signal");
  assert.deepEqual(work.jobs.map((j) => [j.kind, j.agentConfigHash]), [["INCUMBENT", A]]);
  // Earlier days observed deepseek-flash-2027-01; today the provider reports a new identity.
  assert.equal(w.records.filter((r) => r.type === "ModelIdentityObserved").length, 1);
  writeRecording(w, CFG_A, work.snapshot, { responseModels: ["deepseek-flash-2027-03"] });
  const cap = capturing();
  const events = stepAgentPhase(w.records, T, CONFIG, phasePorts(w, T, { execution: cap.port }));
  const n = work.snapshot.items.length;
  assert.deepEqual(types(events), ["SegmentStarted", "AgentSnapshotArchived", "LlmRunRecorded", "ModelIdentityObserved", ...Array<string>(n).fill("AgentReviewed"), "ExecutionRef"]);
  const [started, snap, run, seen] = events;
  assert.ok(seen?.type === "ModelIdentityObserved");
  assert.deepEqual(seen.payload, { agentConfigHash: A, requestedModel: "deepseek-flash", responseModel: "deepseek-flash-2027-03", date: T, previous: "deepseek-flash-2027-01" });
  assert.ok(started?.type === "SegmentStarted" && started.payload.date === T && started.payload.datasetHash === pinStore(storeUpTo(T), T).datasetHash);
  // Carry: the archive path is relative to the namespace (never absolute) and names the content-addressed file.
  assert.ok(snap?.type === "AgentSnapshotArchived");
  assert.deepEqual(snap.payload, { date: T, decisionDate: next(T), snapshotHash: work.snapshotHash, path: `${AGENT_SNAPSHOT_DIR}/${work.snapshotHash}.json`, signalIds: work.snapshot.items.map((i) => i.signalId) });
  assert.equal(isAbsolute(snap.payload.path), false);
  assert.equal(readFileSync(join(w.ns, snap.payload.path), "utf8"), canonicalJson(work.snapshot));
  assert.ok(run?.type === "LlmRunRecorded" && run.payload.role === "AGENT" && run.payload.date === T && run.payload.recording === `llm/${agentRecordingPath(A, work.snapshotHash)}`);
  for (const e of events.filter((x) => x.type === "AgentReviewed")) {
    assert.ok(e.type === "AgentReviewed");
    assert.deepEqual([e.payload.agentConfigHash, e.payload.role, e.payload.proposalId, e.payload.snapshotHash, e.payload.requestedModel, e.payload.responseModel],
      [A, "INCUMBENT", null, work.snapshotHash, "deepseek-flash", "deepseek-flash-2027-03"]);
    assert.equal(e.payload.decisionId, decisionIdOf(e.payload.signalId, A, work.snapshotHash));
  }
  // Everything confirmed: the instruction is the rule's, entry for entry.
  assert.deepEqual(cap.seen[0]!.entries.map((e) => e.signalId), work.snapshot.items.map((i) => i.signalId));
  const ref = events.at(-1)!;
  assert.ok(ref.type === "ExecutionRef" && ref.payload.instructionHash === instructionHash(cap.seen[0]!) && ref.payload.date === T);
  // With the agent layer off nothing changes for E3/E4: the main segment writes the ExecutionRef and there is no agent phase.
  const off = world(null);
  runDays(off, upTo(T));
  assert.equal(off.records.filter((r) => r.type === "ExecutionRef").length, upTo(T).length);
  assert.equal(agentPhaseNeeded(off.records, T), false);
  assert.throws(() => stepAgentPhase(off.records, T, CONFIG, phasePorts(off, T)), AgentPhaseError);
});

test("Review Focus 3: with the budget spent the incumbent still reviews and the challenger day is incomplete", () => {
  /* 当日已花 = 日预算；现役有录制、挑战者无录制 → 代理段含现役 AgentReviewed 与挑战者 AgentUnavailable{reason "BUDGET"}；
     agentPair 中该日 complete 为 false */
  const w = world();
  runDays(w, upTo(T), { mainOnly: true });
  const R = [...w.records];
  const p = challengerInG2(R, T, { maxSteps: 3 });
  const B = (p.newDef as { configHash: string }).configHash;
  appendTo(R, [proposerRun(T, CONFIG.addendum4.llm.dailyBudgetCny)]); // the day's budget is spent before the agent phase
  const work = agentWork(R, T, CONFIG, pinStore(storeUpTo(T), T));
  assert.deepEqual(work.jobs.map((j) => [j.kind, j.agentConfigHash, j.proposalId]), [["INCUMBENT", A, null], ["CHALLENGER_FORWARD", B, p.proposalId]]);
  writeRecording(w, CFG_A, work.snapshot);
  const events = stepAgentPhase(R, T, CONFIG, phasePorts(w, T));
  const reviewed = events.filter((e) => e.type === "AgentReviewed");
  assert.equal(reviewed.length, work.snapshot.items.length);
  assert.ok(reviewed.every((e) => e.type === "AgentReviewed" && e.payload.role === "INCUMBENT"));
  const unavailable = events.flatMap((e) => (e.type === "AgentUnavailable" ? [e.payload] : []));
  assert.deepEqual(unavailable, [{ date: T, agentConfigHash: B, role: "CHALLENGER", proposalId: p.proposalId, reason: "BUDGET" }]);
  assert.equal(events.filter((e) => e.type === "Notice").length, 0); // a skipped challenger is routine, not a warning
  // The same day with room in the budget: the missing challenger recording is NO_RECORDING, not BUDGET.
  const roomy = [...w.records];
  challengerInG2(roomy, T, { maxSteps: 3 });
  const free = stepAgentPhase(roomy, T, CONFIG, phasePorts(w, T)).flatMap((e) => (e.type === "AgentUnavailable" ? [e.payload.reason] : []));
  assert.deepEqual(free, ["NO_RECORDING"]);

  // The pair: the decision day of T is incomplete for the challenger, complete for the incumbent.
  const L2 = [...w.records];
  appendTo(L2, events);
  const at = L2.length;
  for (const D of FORWARD.filter((d) => d > T).slice(0, 4)) {
    appendTo(L2, stepDay(L2, D, CONFIG, makePorts(CONFIG, D)));
    const wk = agentWork(L2, D, CONFIG, pinStore(storeUpTo(D), D));
    writeRecording(w, CFG_A, wk.snapshot);
    appendTo(L2, stepAgentPhase(L2, D, CONFIG, phasePorts(w, D)));
  }
  const all = [...R];
  appendTo(all, events);
  appendTo(all, L2.slice(at).map((r): LedgerEvent => ({ type: r.type, payload: r.payload }) as LedgerEvent));
  const rows: ArmDayScore[] = agentChallengerArmScores(all, p.proposalId, [], labelsAsOfDay(all, foldVersions(all)), foldVersions(all), prev, "base", { k: K, newOutcomes: [] });
  const D = next(T);
  assert.equal(rows.find((r) => r.decisionDate === D)?.status, "INCOMPLETE");
  appendTo(all, rows.map((payload): LedgerEvent => ({ type: "ArmDayScored", payload })));
  const pair = agentPair(all, p.proposalId);
  assert.deepEqual(pair.challenger.find((d) => d.date === D), { date: D, score: null, complete: false });
  assert.equal(pair.incumbent.find((d) => d.date === D)?.complete, true);
});

test("an unavailable incumbent vetoes every entry of the instruction", () => {
  /* ExecutionRef 对应指令 entries 为空；Notice WARN */
  const w = world();
  runDays(w, upTo(T), { mainOnly: true });
  const work = agentWork(w.records, T, CONFIG, pinStore(storeUpTo(T), T));
  const n = work.snapshot.items.length;
  const run = (ports: Partial<AgentPhasePorts>) => {
    const cap = capturing();
    const events = stepAgentPhase(w.records, T, CONFIG, phasePorts(w, T, { ...ports, execution: cap.port }));
    const ref = events.at(-1)!;
    assert.ok(ref.type === "ExecutionRef" && ref.payload.instructionHash === instructionHash(cap.seen[0]!));
    return { events, instruction: cap.seen[0]!, unavailable: events.flatMap((e) => (e.type === "AgentUnavailable" ? [e.payload] : [])),
      notices: events.flatMap((e) => (e.type === "Notice" ? [e.payload] : [])) };
  };
  const warn = (reason: string, detail: string | null) => ({
    date: T, level: "WARN", code: AGENT_UNAVAILABLE, text: canonicalJson({ agentConfigHash: A, role: "INCUMBENT", proposalId: null, reason, detail }),
  });

  // No recording (null lookup): NO_RECORDING, a WARN notice, an empty instruction (the rule's lines are kept).
  const none = run({});
  assert.deepEqual(none.unavailable, [{ date: T, agentConfigHash: A, role: "INCUMBENT", proposalId: null, reason: "NO_RECORDING" }]);
  assert.deepEqual(none.notices, [warn("NO_RECORDING", null)]);
  assert.deepEqual(none.instruction.entries, []);
  assert.ok(none.instruction.lines.length > 0);
  assert.ok(!none.events.some((e) => e.type === "AgentReviewed" || e.type === "LlmRunRecorded"));

  // The runner's refusal (no key): NO_CREDENTIAL with its detail.
  const nokey = run({ skipped: () => ({ reason: "NO_CREDENTIAL", detail: null }) });
  assert.deepEqual([nokey.unavailable[0]!.reason, nokey.instruction.entries], ["NO_CREDENTIAL", []]);

  // Ruling: an unreadable recording (AgentPortError at the lookup) is ERROR with the message; never a crash.
  const dir = writeRecording(w, CFG_A, work.snapshot);
  writeFileSync(join(dir, "reviews.json"), "{ not json");
  const broken = run({});
  assert.deepEqual([broken.unavailable[0]!.reason, broken.instruction.entries], ["ERROR", []]);
  assert.match(JSON.parse(broken.notices[0]!.text).detail as string, /reviews\.json unreadable/);
  assert.ok(!broken.events.some((e) => e.type === "LlmRunRecorded"));

  // Reviews that do not cover the batch: the run is on the ledger (it was spent), then NO_SUBMISSION.
  writeRecording(w, CFG_A, work.snapshot, { reviews: [] });
  const partial = run({});
  assert.deepEqual(types(partial.events), ["SegmentStarted", "AgentSnapshotArchived", "LlmRunRecorded", "AgentUnavailable", "Notice", "ExecutionRef"]);
  assert.equal(partial.unavailable[0]!.reason, "NO_SUBMISSION");
  assert.deepEqual(partial.instruction.entries, []);

  // A recording of another model than the configuration names is not this agent's run: ERROR, no run written.
  writeRecording(w, CFG_A, work.snapshot, { requestedModel: "deepseek-v4-pro" });
  const foreign = run({});
  assert.equal(foreign.unavailable[0]!.reason, "ERROR");
  assert.ok(!foreign.events.some((e) => e.type === "LlmRunRecorded"));

  // A veto is not an unavailability: the vetoed entries leave, the rest stay, no notice.
  writeRecording(w, CFG_A, work.snapshot, { decide: (id) => (id === work.snapshot.items[0]!.signalId ? "VETO" : "CONFIRM") });
  const vetoed = run({});
  assert.deepEqual(vetoed.unavailable, []);
  assert.deepEqual(vetoed.notices, []);
  assert.deepEqual(vetoed.instruction.entries.map((e) => e.signalId), work.snapshot.items.slice(1).map((i) => i.signalId));
  assert.equal(vetoed.events.filter((e) => e.type === "AgentReviewed").length, n);
});

test("the agent segment is reproducible from recordings", () => {
  /* 两次 stepAgentPhase 逐字节相同；verify ok */
  const w = world();
  const days = FORWARD.slice(0, 13);
  const quiet = FORWARD[2]!; // a day whose incumbent recording was never made (NO_RECORDING)
  runDays(w, days.slice(0, 11), { skip: (D) => D === quiet, mainOnly: true });
  const work = agentWork(w.records, T, CONFIG, pinStore(storeUpTo(T), T));
  writeRecording(w, CFG_A, work.snapshot);
  const once = canonicalJson(stepAgentPhase(w.records, T, CONFIG, phasePorts(w, T)));
  const twice = canonicalJson(stepAgentPhase(w.records, T, CONFIG, phasePorts(w, T)));
  assert.equal(once, twice);
  commit(w, segmentPath(w.dir, T, "agent"), stepAgentPhase(w.records, T, CONFIG, phasePorts(w, T)));
  runDays(w, days.slice(11));
  const ports = (D: IsoDate) => makePorts(CONFIG, D), agentPortsOf = (D: IsoDate) => phasePorts(w, D);
  assert.deepEqual(verifyEvolution(w.dir, CONFIG, ports, agentPortsOf), { ok: true, firstMismatch: null, reason: null });
  // A day that found no recording finds none again, even if one is made later.
  const qWork = agentWork(w.records.slice(0, w.records.findLastIndex((r) => r.type === "SegmentStarted" && r.payload.date === quiet)), quiet, CONFIG, pinStore(storeUpTo(quiet), quiet));
  writeRecording(w, CFG_A, qWork.snapshot);
  assert.deepEqual(verifyEvolution(w.dir, CONFIG, ports, agentPortsOf), { ok: true, firstMismatch: null, reason: null });
  // verify reads only recordings: no model, no key. A recorded run whose files are now corrupt or gone is AGENT_RECORDING.
  const rec = join(w.llm, agentRecordingPath(A, work.snapshotHash));
  const reviews = readFileSync(join(rec, "reviews.json"), "utf8");
  writeFileSync(join(rec, "reviews.json"), "[");
  assert.deepEqual(verifyEvolution(w.dir, CONFIG, ports, agentPortsOf), { ok: false, firstMismatch: T, reason: "AGENT_RECORDING" });
  rmSync(rec, { recursive: true });
  assert.deepEqual(verifyEvolution(w.dir, CONFIG, ports, agentPortsOf), { ok: false, firstMismatch: T, reason: "AGENT_RECORDING" });
  mkdirSync(rec, { recursive: true });
  writeRecording(w, CFG_A, work.snapshot);
  assert.equal(readFileSync(join(rec, "reviews.json"), "utf8"), reviews);
  assert.equal(verifyEvolution(w.dir, CONFIG, ports, agentPortsOf).ok, true);
  // Changed reviews under the same name: the replay differs (LOGIC). Without agent ports an agent segment cannot verify.
  writeRecording(w, CFG_A, work.snapshot, { decide: () => "VETO" });
  assert.deepEqual(verifyEvolution(w.dir, CONFIG, ports, agentPortsOf), { ok: false, firstMismatch: T, reason: "LOGIC" });
  writeRecording(w, CFG_A, work.snapshot);
  assert.equal(verifyEvolution(w.dir, CONFIG, ports).reason, "AGENT_RECORDING");
  // A runner day whose agent segment is missing does not verify.
  const lastDay = days.at(-1)!;
  rmSync(segmentPath(w.dir, lastDay, "agent"));
  assert.deepEqual(verifyEvolution(w.dir, CONFIG, ports, agentPortsOf), { ok: false, firstMismatch: lastDay, reason: "LOGIC" });
});

test("the incumbent is the agent in force on the review day; AgentReviewed carries its configuration hash", () => {
  const w = world();
  runDays(w, upTo(T), { mainOnly: true });
  const cfgB: AgentConfig = { ...CFG_A, maxSteps: 3 }, B = agentConfigHash(cfgB);
  const R = [...w.records];
  // A promotion written today takes effect tomorrow: today's batch is still the old incumbent's.
  appendTo(R, [
    { type: "DefinitionStored", payload: { defHash: B, kind: "agent", body: cfgB } },
    { type: "VersionRegistered", payload: promoteScope(foldVersions(R).current(), "agent", { kind: "agent", configHash: B }, { proposalId: "x", effectiveDate: next(T) }) },
  ]);
  const work = agentWork(R, T, CONFIG, pinStore(storeUpTo(T), T));
  assert.deepEqual(work.jobs.map((j) => j.agentConfigHash), [A]);
  writeRecording(w, CFG_A, work.snapshot);
  const events = stepAgentPhase(R, T, CONFIG, phasePorts(w, T));
  const reviewed = events.filter((e) => e.type === "AgentReviewed");
  assert.ok(reviewed.length > 0 && reviewed.every((e) => e.type === "AgentReviewed" && e.payload.agentConfigHash === A));
  // AgentSnapshotArchived (the join key, with its decision date) precedes every review.
  assert.ok(types(events).indexOf("AgentSnapshotArchived") < types(events).indexOf("AgentReviewed"));
});

test("no agent phase on the genesis date, twice on a day, or without a signed r1-e5; AgentSnapshotError is never swallowed", () => {
  const w = world();
  assert.throws(() => stepAgentPhase(w.records, GENESIS, CONFIG, phasePorts(w, GENESIS)), (e) => e instanceof AgentPhaseError && /genesis/.test(e.message));
  assert.throws(() => agentWork(w.records, GENESIS, CONFIG, pinStore(storeUpTo(GENESIS), GENESIS)), AgentPhaseError);
  runDays(w, upTo(T));
  assert.throws(() => stepAgentPhase(w.records, T, CONFIG, phasePorts(w, T)), (e) => e instanceof AgentPhaseError && /already run/.test(e.message));
  const v = world();
  runDays(v, upTo(FORWARD[0]!), { mainOnly: true });
  assert.throws(() => stepAgentPhase(v.records, FORWARD[0]!, { ...CONFIG, addendum5: null, addendum5Hash: null }, phasePorts(v, FORWARD[0]!)), (e) => e instanceof AgentPhaseError && /r1-e5/.test(e.message));
  // A forged archive file under the snapshot's name: archiveSnapshot refuses, and the agent phase does not catch it.
  const s = agentWork(v.records, FORWARD[0]!, CONFIG, pinStore(storeUpTo(FORWARD[0]!), FORWARD[0]!));
  mkdirSync(join(v.ns, AGENT_SNAPSHOT_DIR), { recursive: true });
  writeFileSync(join(v.ns, AGENT_SNAPSHOT_DIR, `${s.snapshotHash}.json`), "{}");
  assert.throws(() => stepAgentPhase(v.records, FORWARD[0]!, CONFIG, phasePorts(v, FORWARD[0]!)), AgentSnapshotError);
  // snapshotsDir must be the namespace's agent-snapshots directory, so the recorded relative path is true.
  rmSync(join(v.ns, AGENT_SNAPSHOT_DIR), { recursive: true });
  assert.throws(() => stepAgentPhase(v.records, FORWARD[0]!, CONFIG, phasePorts(v, FORWARD[0]!, { snapshotsDir: join(v.ns, "elsewhere") })), AgentPhaseError);
});

test("budget order: an empty batch costs 0 without a price, and the proposer leaves room for the agent work ahead of it", () => {
  const w = world();
  runDays(w, upTo(FORWARD[0]!), { mainOnly: true });
  const quiet = agentWork(w.records, FORWARD[0]!, CONFIG, pinStore(storeUpTo(FORWARD[0]!), FORWARD[0]!));
  assert.equal(quiet.snapshot.items.length, 0);
  assert.equal(reviewCeiling(quiet.snapshot, CFG_A, {}), 0); // carry: an empty batch is priced at 0
  const v = world();
  runDays(v, upTo(T), { mainOnly: true });
  const work = agentWork(v.records, T, CONFIG, pinStore(storeUpTo(T), T));
  assert.equal(reviewCeiling(work.snapshot, CFG_A, {}), null); // no signed price: no run
  const ceiling = reviewCeiling(work.snapshot, CFG_A, PRICES)!;
  assert.ok(ceiling > 0);
  const a5 = CONFIG.addendum5!;
  assert.equal(reservedAhead(work, "PROPOSER", a5, PRICES, () => false), ceiling);
  assert.equal(reservedAhead(work, "PROPOSER", a5, PRICES, () => true), 0); // already recorded: nothing to reserve
  assert.equal(reservedAhead(work, "PROPOSER", { ...a5, budgetOrder: ["PROPOSER", "INCUMBENT", "CHALLENGER_FORWARD", "CHALLENGER_ARCHIVE"] }, PRICES, () => false), 0);
  // An agent challenger ahead of the proposer reserves its ceiling too.
  const R = [...v.records];
  challengerInG2(R, T, { maxSteps: 2 });
  const both = agentWork(R, T, CONFIG, pinStore(storeUpTo(T), T));
  assert.equal(reservedAhead(both, "PROPOSER", a5, PRICES, () => false), ceiling + reviewCeiling(both.snapshot, both.jobs[1]!.config, PRICES)!);
});

test("carry: the agent lane context (split, r1-e5) reaches G0 in stepDay and the proposer's intake", () => {
  // One clean forward-sealed week with one reviewed signal is enough under these (test) minimums.
  const config: EvolutionConfig = { ...CONFIG, addendum5: { ...CONFIG.addendum5!, archive: { minCleanSealedWeeks: 1, minReviewedSignals: 1 } } };
  const w = world(null);
  runDays(w, FORWARD.slice(0, 5));
  const records = [...w.records];
  const sealed = FORWARD[0]!; // decision day FORWARD[1], a FORWARD_SEALED day of this split
  appendTo(records, [{ type: "AgentSnapshotArchived", payload: { date: sealed, decisionDate: FORWARD[1]!, snapshotHash: "f".repeat(64), path: `${AGENT_SNAPSHOT_DIR}/x.json`, signalIds: ["x"] } },
    // Reviewed that day (final review minor: an unreviewed snapshot counts no signals).
    { type: "LlmRunRecorded", payload: {
      runId: "r-x", role: "AGENT", date: sealed, inputHash: "f".repeat(64), presetHash: "p", harnessVersion: "scripted", requestedModel: "deepseek-flash", responseModels: null,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 }, costCny: 0, outcome: "SUBMITTED", outputHash: null, recording: `llm/agent/a/${"f".repeat(64)}`,
    } }]);
  const D = FORWARD[5]!, ports = makePorts(config, D);
  const draft = {
    scope: "agent", operator: "agent_patch", diff: { config: CFG_A }, hypothesis: { text: "a reviewer helps", direction: "UP", magnitude: null, states: [] },
    basis: { ledgerRefs: [], tags: [], passages: [] },
  } as const;
  const ctx = { submittedOn: D, version: foldVersions(records).current(), defs: foldDefinitions(records, config.ruler), ruler: config.ruler, stats: config.ruler.stats };
  const p = buildProposal(structuredClone(draft) as never, { ...ctx, source: "LLM", agent: { records, split: ports.split, addendum5: config.addendum5! } });
  assert.equal(p.channel, "WITH_REPLAY");
  // The proposer's intake passes the same context through.
  const rec = { input: { passageIds: [], maxProposals: 5 }, drafts: [structuredClone(draft)], run: {} } as unknown as Recording;
  assert.equal(ingestDrafts(rec, { ...ctx, split: ports.split, agent: { records, split: ports.split, addendum5: config.addendum5! } }).proposals[0]?.channel, "WITH_REPLAY");
  assert.equal(ingestDrafts(rec, { ...ctx, split: ports.split }).proposals[0]?.channel, "NO_REPLAY");
  // stepDay judges it with the same lane: no CHANNEL veto. Without r1-e5 the lane is NO_REPLAY, so this proposal is vetoed CHANNEL.
  appendTo(records, [{ type: "ProposalSubmitted", payload: { proposal: p } }]);
  const verdict = (cfg: EvolutionConfig) => stepDay(records, D, cfg, makePorts(cfg, D)).flatMap((e) => (e.type === "GateVerdict" && e.payload.proposalId === p.proposalId ? [e.payload] : []))[0]!;
  assert.ok(!verdict(config).reasons.includes("CHANNEL"), JSON.stringify(verdict(config)));
  assert.ok(verdict({ ...config, addendum5: null, addendum5Hash: null }).reasons.includes("CHANNEL"));
});

test("final review I3: without r1-e5 an agent-scope proposal is vetoed AGENT_ADDENDUM_UNSIGNED at G0, so no day needs an agent phase", () => {
  const unsigned: EvolutionConfig = { ...CONFIG, addendum5: null, addendum5Hash: null };
  const w = world(null);
  runDays(w, FORWARD.slice(0, 5));
  const records = [...w.records];
  const D = FORWARD[5]!;
  const draft = {
    scope: "agent", operator: "agent_patch", diff: { config: CFG_A }, hypothesis: { text: "a reviewer helps", direction: "UP", magnitude: null, states: [] },
    basis: { ledgerRefs: [], tags: [], passages: [] },
  } as const;
  const p = buildProposal(structuredClone(draft) as never, {
    submittedOn: D, version: foldVersions(records).current(), defs: foldDefinitions(records, unsigned.ruler), ruler: unsigned.ruler, stats: unsigned.ruler.stats, source: "LLM",
  });
  appendTo(records, [{ type: "ProposalSubmitted", payload: { proposal: p } }]);
  const events = stepDay(records, D, unsigned, makePorts(unsigned, D));
  const v = events.flatMap((e) => (e.type === "GateVerdict" && e.payload.proposalId === p.proposalId ? [e.payload] : []))[0]!;
  assert.deepEqual([v.gate, v.outcome], ["G0", "VETO"]);
  assert.ok(v.reasons.includes("AGENT_ADDENDUM_UNSIGNED"), JSON.stringify(v.reasons));
  // The day keeps its own ExecutionRef (no agent phase is needed), so the runner can write it and every later day.
  assert.ok(events.some((e) => e.type === "ExecutionRef"));
  appendTo(records, events);
  assert.equal(agentPhaseNeeded(records, FORWARD[6]!), false);
  // With r1-e5 signed the same proposal is not vetoed for it.
  const signedEvents = stepDay(records.slice(0, records.length - events.length), D, CONFIG, makePorts(CONFIG, D));
  const sv = signedEvents.flatMap((e) => (e.type === "GateVerdict" && e.payload.proposalId === p.proposalId ? [e.payload] : []))[0]!;
  assert.ok(!sv.reasons.includes("AGENT_ADDENDUM_UNSIGNED"));
});

test("fix 1: verify checks the archived snapshot read-only: missing or forged is AGENT_SNAPSHOT, and nothing is written", () => {
  const w = world();
  runDays(w, upTo(T));
  const ports = (D: IsoDate) => makePorts(CONFIG, D), agentPortsOf = (D: IsoDate) => phasePorts(w, D);
  assert.deepEqual(verifyEvolution(w.dir, CONFIG, ports, agentPortsOf), { ok: true, firstMismatch: null, reason: null });
  const snap = w.records.findLast((r) => r.type === "AgentSnapshotArchived" && r.payload.date === T);
  assert.ok(snap?.type === "AgentSnapshotArchived");
  const file = join(w.ns, snap.payload.path), text = readFileSync(file, "utf8");
  rmSync(file);
  assert.deepEqual(verifyEvolution(w.dir, CONFIG, ports, agentPortsOf), { ok: false, firstMismatch: T, reason: "AGENT_SNAPSHOT" });
  assert.equal(existsSync(file), false); // verify never recreates it
  writeFileSync(file, text.replace(/"date":"[^"]+"/, `"date":"2000-01-01"`));
  assert.deepEqual(verifyEvolution(w.dir, CONFIG, ports, agentPortsOf), { ok: false, firstMismatch: T, reason: "AGENT_SNAPSHOT" });
  assert.notEqual(readFileSync(file, "utf8"), text); // and never overwrites a forged one
  writeFileSync(file, text);
  assert.deepEqual(verifyEvolution(w.dir, CONFIG, ports, agentPortsOf), { ok: true, firstMismatch: null, reason: null });
});

test("§8.7 fix I4: an agent G2 challenger and the agent phase continue across a ruler revision; verify replays it", () => {
  const NEW = revisedConfig(CONFIG, { slippageBps: { base: 80, conservative: 120, extreme: 200 } });
  const w = world();
  runDays(w, upTo(T));
  // A human agent_patch for the next day (manual segment), judged at G0 there: NO_REPLAY, so it enters G2.
  const D1 = FORWARD[11]!;
  const p = buildProposal({
    scope: "agent", operator: "agent_patch", diff: { config: { maxSteps: 2 } }, hypothesis: { text: "a stricter reviewer helps", direction: "UP", magnitude: null, states: [] },
    basis: { ledgerRefs: [], tags: [], passages: [] },
  }, { source: "HUMAN", submittedOn: D1, version: foldVersions(w.records).current(), defs: foldDefinitions(w.records, CONFIG.ruler), ruler: CONFIG.ruler, stats: CONFIG.ruler.stats });
  commit(w, manualSegmentPath(w.dir, T, 1), [
    { type: "Notice", payload: { date: T, level: "INFO", code: HUMAN_PROPOSAL, text: canonicalJson({ by: "tester", proposalId: p.proposalId }) } },
    { type: "ProposalSubmitted", payload: { proposal: p } },
  ]);
  const before = FORWARD.slice(11, 15);
  runDays(w, before);
  const phase = () => foldInFlight(w.records).find((f) => f.proposal.proposalId === p.proposalId)?.phase;
  assert.equal(phase(), "G2");
  const last = before.at(-1)!, E = FORWARD[15]!;
  commit(w, manualSegmentPath(w.dir, last, 1), [{ type: "RulerRevised", payload: {
    date: last, from: chainOf(CONFIG), to: chainOf(NEW), signatureRef: rulerArchivePath(chainOf(NEW)), effectiveFrom: E, by: "tester", devLedgerHead: "none",
  } }]);
  runDays(w, FORWARD.slice(15, 17), { config: NEW });
  // The effective day recomputes; the challenger gets its EvidenceRecomputed and keeps its G2 on one caliber.
  const rec = w.records.flatMap((r) => (r.type === "EvidenceRecomputed" && r.payload.proposalId === p.proposalId ? [r.payload] : []));
  assert.equal(rec.length, 1);
  assert.equal(rec[0]!.reason, "RULER_REVISION");
  assert.equal(w.records.filter((r) => r.type === "Notice" && r.payload.code === RULER_REVISION).length, 1);
  const view = calibrated(w.records, NEW.rulerHash);
  assertSingleCaliber(view, NEW.rulerHash);
  const armDays = view.flatMap((r) => (r.type === "ArmDayScored" && r.payload.armId === challengerArmId(p.proposalId) ? [r.payload.decisionDate] : []));
  assert.ok(armDays.length > 0);
  assert.equal(new Set(armDays).size, armDays.length, "one challenger row per decision day");
  assert.equal(phase(), "G2");
  // The agent phase ran on the effective day and the day after, under the new ruler.
  for (const D of FORWARD.slice(15, 17)) {
    const seg = w.records.filter((r) => r.type === "SegmentStarted" && r.payload.date === D);
    assert.equal(seg.length, 2, `${D}: main and agent segment`);
    assert.ok(seg.every((r) => r.type === "SegmentStarted" && r.payload.rulerHash === NEW.rulerHash));
  }
  const archive = (c: ReturnType<typeof chainOf>) => (chainKey(c) === chainKey(chainOf(CONFIG)) ? CONFIG : null);
  const ports = (D: IsoDate, _r: readonly LedgerRecord[], c: EvolutionConfig) => makePorts(c, D);
  assert.deepEqual(verifyEvolution(w.dir, NEW, ports, (D) => phasePorts(w, D), archive), { ok: true, firstMismatch: null, reason: null });
});

