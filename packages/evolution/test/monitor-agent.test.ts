// E5 Task 8: the AGENT_VS_RULE monitor (runMonitor over agentValueAdd) and the automatic switch-off of the agent layer.
// All data here is synthetic; no model is called and no key is needed. The unit world below writes arm rows directly; the
// runner world writes recordings into a scratch namespace exactly as the CLI stores them (as agent-phase.test.ts does).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { LedgerWriter, segmentPath, validateEvent } from "#ledger/ledger.ts";
import type { AgentConfig, LedgerEvent, LedgerRecord, MonitorChecked, Proposal, ScopeDef, VersionRegistered } from "#ledger/types.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { REVIEWER_TOOLS, agentConfigHash } from "#evolution/agent-config.ts";
import { snapshotHash } from "#evolution/agent-snapshot.ts";
import type { AgentSnapshot } from "#evolution/agent-snapshot.ts";
import { agentRecordingPath, agentRecordingsPort } from "#evolution/agent-port.ts";
import { AGENT_SNAPSHOT_DIR, agentPhaseNeeded, agentWork, stepAgentPhase } from "#evolution/agent-phase.ts";
import type { AgentPhasePorts } from "#evolution/agent-phase.ts";
import { INCUMBENT_ARM_ID, RULE_ARM_ID } from "#evolution/allocation-layer.ts";
import { testEvolutionConfig } from "#evolution/config.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { SHADOW_EXECUTION } from "#evolution/execution-port.ts";
import { foldInFlight } from "#evolution/gates.ts";
import { AGENT_LAYER_OFF, runMonitors } from "#evolution/monitor-wiring.ts";
import { pinStore } from "#evolution/runner-ports.ts";
import { genesisEvents, stepDay } from "#evolution/step-day.ts";
import { foldVersions, genesisVersion, promoteScope, rollbackScope } from "#evolution/versions.ts";
import { verifyEvolution } from "#evolution/verify.ts";
import { BATCH, FORWARD, GENESIS, makePorts, storeUpTo } from "./runner-fixture.ts";

// ---------------------------------------------------------------------------------------------------------------------
// Unit world: arm rows written directly. Statistics come from the unsigned test candidate; nothing hardcodes a threshold.
const STATS: StatsConfig = testEvolutionConfig().ruler.stats;

const CAL: IsoDate[] = [];
for (let t = Date.parse("2026-01-05T00:00:00Z"); CAL.length < 300; t += 86_400_000) {
  const d = new Date(t);
  if (d.getUTCDay() % 6 !== 0) CAL.push(d.toISOString().slice(0, 10));
}
const nextCal = (d: IsoDate): IsoDate => CAL[CAL.indexOf(d) + 1]!;
const prevCal = (d: IsoDate): IsoDate | null => CAL[CAL.indexOf(d) - 1] ?? null;
const dayIndex = (d: IsoDate): number => CAL.indexOf(d);

const AGENT_ON: ScopeDef = { kind: "agent", configHash: "a".repeat(64) };
const AGENT_OFF: ScopeDef = { kind: "agent", configHash: null };

const unitGenesis = (agent: ScopeDef): VersionRegistered => genesisVersion({
  scopes: {
    allocation_config: { kind: "allocation_config", configHash: "c0" }, agent,
    "playbook:A": { kind: "playbook", playbookId: "A", playbookHash: "h-A", status: "active" },
  },
  rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: CAL[0]!,
});

class UnitWorld {
  records: LedgerRecord[] = [];
  constructor(g: VersionRegistered) { this.add({ type: "VersionRegistered", payload: g }); }
  add(e: LedgerEvent): void {
    validateEvent(e);
    const seq = this.records.length;
    this.records.push({ ...e, seq, prevHash: "p", hash: `h${seq}` } as LedgerRecord);
  }
  arm(armId: string, day: number, score: number | null): void {
    this.add({
      type: "ArmDayScored",
      payload: { armId, decisionDate: CAL[day]!, profile: "base", state: "UNKNOWN", status: score === null ? "INCOMPLETE" : "SCORED", score, components: [] },
    });
  }
  /**
   * arm:incumbent and arm:rule of CAL[day] with value-add `add` (null = the incumbent's day is INCOMPLETE; a null rule day
   * is INCOMPLETE too). The rule scores 0.01 by default, so a harmful agent does not also lose against cash.
   */
  pair(day: number, add: number | null, rule: number | null = 0.01): void {
    this.arm(INCUMBENT_ARM_ID, day, add === null ? null : (rule ?? 0) + add);
    this.arm(RULE_ARM_ID, day, rule);
  }
  run(day: number): LedgerEvent[] {
    const out = runMonitors({
      records: this.records, versions: foldVersions(this.records), stats: STATS, date: CAL[day]!,
      nextTradingDay: nextCal, prevTradingDay: prevCal, port: SHADOW_EXECUTION, decisionDayIndex: dayIndex,
    });
    for (const e of out) this.add(e);
    return out;
  }
}

const check = (events: readonly LedgerEvent[]): MonitorChecked => {
  const found = events.filter((e) => e.type === "MonitorChecked" && e.payload.monitor === "AGENT_VS_RULE");
  assert.equal(found.length, 1, "exactly one AGENT_VS_RULE check");
  return found[0]!.payload as MonitorChecked;
};
type PayloadOf = { [E in LedgerEvent as E["type"]]: E["payload"] };
const ofType = <T extends LedgerEvent["type"]>(events: readonly LedgerEvent[], type: T): PayloadOf[T][] =>
  events.filter((e) => e.type === type).map((e) => e.payload as unknown as PayloadOf[T]);
const agentOf = (records: readonly LedgerRecord[], d: IsoDate): ScopeDef | undefined => foldVersions(records).at(d).scopes.agent;

/** An agent_patch whose promotion installed AGENT_ON and is still in its observation period (G0 PASS → G2 → PROMOTE). */
function observingAgentPatch(w: UnitWorld, day: number): Proposal {
  const p: Proposal = {
    proposalId: "agent-p1", scope: "agent", operator: "agent_patch", diff: { config: { maxSteps: 3 } },
    hypothesis: { text: "a reviewer helps", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] },
    preregistration: { minDays: 20, minDiffSignals: 10, maxDays: 120 }, source: "HUMAN", submittedOn: CAL[day]!,
    baseVersionId: foldVersions(w.records).current().versionId, newDef: AGENT_ON, channel: "NO_REPLAY",
  };
  const verdict = (gate: "G0" | "G2", outcome: "PASS" | "PROMOTE"): LedgerEvent => ({
    type: "GateVerdict", payload: { proposalId: p.proposalId, gate, date: CAL[day]!, outcome, reasons: [], stats: {}, alphaUsed: null, trialIndex: null, prediction: null },
  });
  w.add({ type: "ProposalSubmitted", payload: { proposal: p } });
  w.add(verdict("G0", "PASS"));
  w.add(verdict("G2", "PROMOTE"));
  const cur = foldVersions(w.records).current();
  const v = promoteScope(cur, "agent", AGENT_ON, { proposalId: p.proposalId, effectiveDate: nextCal(CAL[day]!) });
  w.add({ type: "VersionRegistered", payload: v });
  w.add({ type: "Promotion", payload: { proposalId: p.proposalId, scope: "agent", fromVersionId: cur.versionId, toVersionId: v.versionId, effectiveDate: v.effectiveDate } });
  return p;
}

test("Review Focus 5 (monitor): twenty scored agent days worse than the rule switch the agent layer off the next trading day", () => {
  const w = new UnitWorld(unitGenesis(AGENT_ON));
  const minDays = STATS.monitor.minDays;
  for (let day = 1; day <= minDays; day++) {
    w.pair(day, -0.01);
    const out = w.run(day);
    const c = check(out);
    if (day < minDays) {
      assert.equal(c.status, "UNARMED", `day ${day}`);
      assert.equal(ofType(out, "VersionRegistered").length, 0);
      continue;
    }
    assert.equal(c.status, "TRIGGERED");
    assert.equal(c.armedDays, 1);
    // A constant −0.01 value-add has zero variance (z = −∞): stat null, n, mean and the sign of z in the action.
    assert.equal(c.stat, null);
    assert.match(c.action ?? "", new RegExp(`^AGENT_LAYER_OFF n=${minDays} mean=-0\\.01\\d* z=-inf$`));
    const [v] = ofType(out, "VersionRegistered");
    assert.ok(v);
    assert.equal(v.reason, "MONITOR");
    assert.equal(v.effectiveDate, nextCal(CAL[day]!));
    assert.deepEqual(v.changed, ["agent"]);
    assert.deepEqual(v.scopes.agent, AGENT_OFF);
    assert.deepEqual(v.previous.agent, AGENT_ON);
    assert.deepEqual(ofType(out, "Notice").map((n) => [n.level, n.code, n.date]), [["WARN", AGENT_LAYER_OFF, CAL[day]!]]);
    // No agent proposal is in observation (the agent was on from the genesis): no Rollback.
    assert.equal(ofType(out, "Rollback").length, 0);
    // The actions follow their own MonitorChecked.
    const i = out.findIndex((e) => e.type === "MonitorChecked" && e.payload.monitor === "AGENT_VS_RULE");
    assert.deepEqual(out.slice(i + 1, i + 3).map((e) => e.type), ["VersionRegistered", "Notice"]);
  }
  // In force today, off from the next trading day.
  assert.deepEqual(agentOf(w.records, CAL[minDays]!), AGENT_ON);
  assert.deepEqual(agentOf(w.records, CAL[minDays + 1]!), AGENT_OFF);
  // Acted on once: the next day (whose signal day still had the agent on) is NOT_APPLICABLE, no second version.
  w.pair(minDays + 1, -0.01);
  const out = w.run(minDays + 1);
  assert.equal(check(out).status, "NOT_APPLICABLE");
  assert.equal(ofType(out, "VersionRegistered").length, 0);
  // Same records, same date: the same events (determinism).
  const again = runMonitors({
    records: w.records.slice(0, -out.length), versions: foldVersions(w.records.slice(0, -out.length)), stats: STATS, date: CAL[minDays + 1]!,
    nextTradingDay: nextCal, prevTradingDay: prevCal, port: SHADOW_EXECUTION, decisionDayIndex: dayIndex,
  });
  assert.equal(canonicalJson(again), canonicalJson(out));
});

test("a switch-off during the incumbent agent's observation period also writes Rollback{MONITOR}; an observation rollback cannot re-install it", () => {
  const w = new UnitWorld(unitGenesis(AGENT_OFF));
  const p = observingAgentPatch(w, 1);
  assert.equal(foldInFlight(w.records).find((f) => f.proposal.proposalId === p.proposalId)?.phase, "OBSERVATION");
  const minDays = STATS.monitor.minDays;
  let fired: LedgerEvent[] = [];
  for (let day = 3; day < 3 + minDays; day++) {
    w.pair(day, -0.01, -0.01); // the incumbent loses against cash too: both monitors fire today
    fired = w.run(day);
  }
  assert.equal(check(fired).status, "TRIGGERED");
  const [v] = ofType(fired, "VersionRegistered");
  assert.ok(v);
  const before = foldVersions(w.records).versions.find((x) => x.versionId === v.parentId)!;
  assert.deepEqual(ofType(fired, "Rollback"), [{
    scope: "agent", fromVersionId: before.versionId, toVersionId: v.versionId, effectiveDate: v.effectiveDate, cause: "MONITOR", proposalId: p.proposalId,
  }]);
  const i = fired.findIndex((e) => e.type === "MonitorChecked" && e.payload.monitor === "AGENT_VS_RULE");
  assert.deepEqual(fired.slice(i + 1, i + 4).map((e) => e.type), ["VersionRegistered", "Rollback", "Notice"]);
  // INCUMBENT_VS_CASH fired the same day: its MONITOR version builds on the switch-off (one chain, agent still off).
  const versions = ofType(fired, "VersionRegistered");
  assert.equal(versions.length, 2);
  assert.equal(versions[1]!.parentId, v.versionId);
  assert.deepEqual(versions[1]!.changed, ["playbook:A"]);
  assert.deepEqual(versions[1]!.scopes.agent, AGENT_OFF);
  assert.deepEqual(foldVersions(w.records).at(v.effectiveDate).scopes.agent, AGENT_OFF);
  // gates.ts's SCOPE_CHANGED guard: the scope no longer holds the proposal's definition, so an OBSERVATION ROLLBACK verdict
  // is written without a version. (Without the guard rollbackScope would put the harmful agent back.)
  const cur = foldVersions(w.records).current();
  assert.notEqual(canonicalJson(cur.scopes.agent), canonicalJson(p.newDef));
  assert.deepEqual(rollbackScope(cur, "agent", { effectiveDate: nextCal(cur.effectiveDate), proposalId: p.proposalId }).scopes.agent, AGENT_ON);
});

test("recovery requires a new agent_patch through the gates (unit level: the promotion written into the ledger)", () => {
  // The promotion that a G2 PROMOTE writes (VersionRegistered{PROMOTION} + Promotion) is appended directly, as E3 Task 8's
  // gate-level tests do (agent-gates.test.ts covers the G2 path that writes it).
  const w = new UnitWorld(unitGenesis(AGENT_ON));
  const minDays = STATS.monitor.minDays;
  for (let day = 1; day <= minDays; day++) { w.pair(day, -0.01); w.run(day); }
  assert.deepEqual(foldVersions(w.records).current().scopes.agent, AGENT_OFF);
  // Sixty trading days without a proposal: the layer stays off, the monitor is NOT_APPLICABLE and writes nothing else.
  const offFrom = minDays + 1; // the switch-off's effective day
  for (let day = offFrom; day < offFrom + 60; day++) {
    w.pair(day, -0.01);
    const out = w.run(day);
    assert.equal(check(out).status, "NOT_APPLICABLE", `day ${day}`);
    assert.equal(ofType(out, "VersionRegistered").length, 0);
    assert.deepEqual(agentOf(w.records, CAL[day]!), AGENT_OFF);
  }
  assert.equal(foldVersions(w.records).current().reason, "MONITOR");
  // A new agent_patch promoted: the layer is on again from its effective date.
  const B: ScopeDef = { kind: "agent", configHash: "b".repeat(64) };
  const promoteDay = offFrom + 60;
  const cur = foldVersions(w.records).current();
  const v = promoteScope(cur, "agent", B, { proposalId: "agent-p2", effectiveDate: CAL[promoteDay + 1]! });
  w.add({ type: "VersionRegistered", payload: v });
  w.add({ type: "Promotion", payload: { proposalId: "agent-p2", scope: "agent", fromVersionId: cur.versionId, toVersionId: v.versionId, effectiveDate: v.effectiveDate } });
  assert.deepEqual(agentOf(w.records, CAL[promoteDay + 1]!), B);
  // The window restarted after the trigger: the old harmful days do not re-trigger it; new days arm it afresh.
  const first = promoteDay + 2; // signal day promoteDay + 1: the first day the new agent reviewed
  for (let day = first; day < first + minDays; day++) {
    w.pair(day, day % 2 === 0 ? 0.01 : -0.005);
    const c = check(w.run(day));
    // Ruling (E5 Task 9): the window restarts at the new configuration's effective date, so it holds only the new agent's
    // days — not day offFrom (reviewed by the old agent the day it fired, scored after it). It arms on the minDays-th one.
    assert.equal(c.status, day < first + minDays - 1 ? "UNARMED" : "ARMED", `day ${day}`);
  }
  assert.deepEqual(foldVersions(w.records).current().scopes.agent, B);
});

test("carry ruling (Task 9): the AGENT_VS_RULE window restarts at the effective date of each agent configHash change", () => {
  // Agent A runs minDays − 1 harmful days (armed? no: one short of the minimum, so it never triggers). Then B takes over.
  // Without the restart B's first harmful day would complete A's window and switch B off for A's harm.
  const w = new UnitWorld(unitGenesis(AGENT_ON));
  const minDays = STATS.monitor.minDays;
  for (let day = 1; day < minDays; day++) { w.pair(day, -0.01); assert.equal(check(w.run(day)).status, "UNARMED", `A day ${day}`); }
  const B: ScopeDef = { kind: "agent", configHash: "b".repeat(64) };
  const promoteDay = minDays - 1, cur = foldVersions(w.records).current();
  const v = promoteScope(cur, "agent", B, { proposalId: "agent-pB", effectiveDate: CAL[promoteDay + 1]! });
  w.add({ type: "VersionRegistered", payload: v });
  w.add({ type: "Promotion", payload: { proposalId: "agent-pB", scope: "agent", fromVersionId: cur.versionId, toVersionId: v.versionId, effectiveDate: v.effectiveDate } });
  // Decision day promoteDay + 1 was reviewed by A (signal day promoteDay): still A's, excluded from B's window.
  w.pair(promoteDay + 1, -0.01);
  assert.equal(check(w.run(promoteDay + 1)).status, "UNARMED");
  // B's own days: the same harm triggers only after minDays of B's days.
  const first = promoteDay + 2;
  for (let day = first; day < first + minDays - 1; day++) {
    w.pair(day, -0.01);
    assert.equal(check(w.run(day)).status, "UNARMED", `B day ${day - first + 1}`);
    assert.deepEqual(agentOf(w.records, CAL[day + 1]!), B, "B is not switched off for A's days");
  }
  w.pair(first + minDays - 1, -0.01);
  assert.equal(check(w.run(first + minDays - 1)).status, "TRIGGERED");
});

test("unavailable days are skipped by the monitor", () => {
  const w = new UnitWorld(unitGenesis(AGENT_ON));
  const minDays = STATS.monitor.minDays;
  // Every other day the incumbent is UNAVAILABLE (INCOMPLETE): those days are not armed days and do not count.
  let day = 1, scored = 0;
  while (scored < minDays - 1) {
    w.pair(day, null);
    assert.equal(check(w.run(day)).status, "UNARMED", `unavailable day ${day}`);
    day += 1;
    w.pair(day, -0.01);
    scored += 1;
    const c = check(w.run(day));
    assert.equal(c.status, "UNARMED", `scored day ${day}`);
    assert.equal(c.armedDays, 0);
    day += 1;
  }
  // An incomplete rule day is skipped alike.
  w.pair(day, 0, null);
  assert.equal(check(w.run(day)).status, "UNARMED");
  day += 1;
  // The minDays-th scored day arms and (constant −0.01) triggers.
  w.pair(day, -0.01);
  const out = w.run(day);
  assert.equal(check(out).status, "TRIGGERED");
  assert.match(check(out).action ?? "", new RegExp(`n=${minDays} `));
});

test("days whose signal day had the agent layer off are not agent days", () => {
  // The layer switches on at CAL[30]: decision days up to CAL[30] (signal day before it) are rule days, not compared.
  const w = new UnitWorld(unitGenesis(AGENT_OFF));
  const cur = foldVersions(w.records).current();
  w.add({ type: "VersionRegistered", payload: promoteScope(cur, "agent", AGENT_ON, { proposalId: "x", effectiveDate: CAL[30]! }) });
  for (let day = 1; day <= 30; day++) w.pair(day, -0.01);
  // Monitors run on CAL[30] with the layer on: thirty rows, none of them an agent day.
  const c = check(w.run(30));
  assert.deepEqual([c.status, c.armedDays, c.action], ["UNARMED", 0, null]);
});

// ---------------------------------------------------------------------------------------------------------------------
// Runner world: stepDay + stepAgentPhase, the incumbent vetoing every signal (its arm scores 0 where the rule's picks win).
const tmp = mkdtempSync(join(tmpdir(), "monitor-agent-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

const PRICES = { "deepseek-flash": { inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.5 } };
const BASE = testEvolutionConfig();
/**
 * The fixture has thirty runner days, fewer than the signed minDays allows: the runner world arms the monitor after three
 * agent days with a lower z (synthetic test thresholds; the unit world above uses the candidate's own).
 */
const CONFIG: EvolutionConfig = {
  ...BASE,
  addendum4: { ...BASE.addendum4, llm: { dailyBudgetCny: 10, prices: PRICES } },
  ruler: { ...BASE.ruler, stats: { ...BASE.ruler.stats, monitor: { window: 60, minDays: 3, z: 0.5, nwLag: 0 } } },
};
const CFG_A: AgentConfig = {
  schema: "agent-config/1", systemPrompt: "Review the given signals only.", sections: [{ id: "role", text: "Veto each signal." }],
  tools: [...REVIEWER_TOOLS], requestedModel: "deepseek-flash", modelCutoff: null, reasoningEffort: "low", maxSteps: 4, maxToolCalls: 6,
};
const A = agentConfigHash(CFG_A);
const LAST = FORWARD[FORWARD.length - 1]!;
const next = (d: IsoDate): IsoDate => storeUpTo(LAST).nextTradingDay(d)!;

/** The genesis with both playbooks active, the agent layer on with CFG_A and arm:rule registered (scored every day). */
function genesis(): LedgerEvent[] {
  const reg = buildRegistry(BATCH);
  const events = genesisEvents({
    registry: reg, lock: makeLock(reg, stateRulesVersion(STATE_RULES_V1), "t", GENESIS), config: CONFIG, effectiveDate: GENESIS,
    stateRuleVersion: stateRulesVersion(STATE_RULES_V1), datasetHash: pinStore(storeUpTo(GENESIS), GENESIS).datasetHash, devLedgerHead: "none",
  });
  const out = events.flatMap((e): LedgerEvent[] => {
    if (e.type !== "VersionRegistered") return [e];
    const scopes = structuredClone(e.payload.scopes);
    for (const [k, s] of Object.entries(scopes)) if (s.kind === "playbook") scopes[k] = { ...s, status: "active" };
    scopes.agent = { kind: "agent", configHash: A };
    return [
      { type: "DefinitionStored", payload: { defHash: A, kind: "agent", body: structuredClone(CFG_A) } },
      { type: "VersionRegistered", payload: genesisVersion({ scopes, rulerHash: e.payload.rulerHash, riskPolicyVersion: e.payload.riskPolicyVersion, effectiveDate: e.payload.effectiveDate }) },
    ];
  });
  out.push({ type: "ArmRegistered", payload: { armId: RULE_ARM_ID, kind: "RULE", shares: [], holdDays: null } });
  return out;
}

interface World { ns: string; llm: string; dir: string; records: LedgerRecord[] }

function commit(w: World, path: string, events: readonly LedgerEvent[]): void {
  const last = w.records.at(-1);
  const writer = LedgerWriter.create(path, last === undefined ? undefined : { prevHash: last.hash, firstSeq: last.seq + 1 });
  const out = events.map((e) => writer.append(e));
  writer.commit();
  w.records.push(...out);
}

function phasePorts(w: World, D: IsoDate): AgentPhasePorts {
  return { store: pinStore(storeUpTo(D), D), agents: agentRecordingsPort(w.llm), snapshotsDir: join(w.ns, AGENT_SNAPSHOT_DIR), execution: SHADOW_EXECUTION, nextTradingDay: next };
}

/** A recording that vetoes every signal of the batch, stored as the CLI stores it. */
function writeVetoAll(w: World, s: AgentSnapshot): void {
  const h = snapshotHash(s), d = join(w.llm, agentRecordingPath(A, h));
  mkdirSync(d, { recursive: true });
  const reviews = s.items.map((i) => ({ signalId: i.signalId, action: "VETO", reason: "synthetic" }));
  writeFileSync(join(d, "input.json"), JSON.stringify(s));
  writeFileSync(join(d, "reviews.json"), JSON.stringify(reviews));
  writeFileSync(join(d, "run.json"), JSON.stringify({
    runId: `run-${h.slice(0, 8)}`, role: "AGENT", inputHash: h, presetHash: "e".repeat(64), harnessVersion: "test", requestedModel: "deepseek-flash",
    responseModels: ["deepseek-flash-2027-01"], usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, reasoningTokens: 0 }, costCny: 0.01,
    outcome: "SUBMITTED", outputHash: sha256Hex(JSON.stringify(reviews)),
  }));
}

const segmentOf = (records: readonly LedgerRecord[], D: IsoDate): LedgerRecord[] => {
  const at = records.findIndex((r) => r.type === "SegmentStarted" && r.payload.date === D);
  const end = records.findIndex((r, i) => i > at && r.type === "SegmentStarted");
  return records.slice(at, end < 0 ? undefined : end);
};
const armRow = (records: readonly LedgerRecord[], armId: string, D: IsoDate) =>
  records.flatMap((r) => (r.type === "ArmDayScored" && r.payload.armId === armId && r.payload.profile === "base" && r.payload.decisionDate === D ? [r.payload] : []));

test("Review Focus 5: a significantly harmful agent layer is switched off the next day", () => {
  const ns = join(tmp, "ns"), dir = join(ns, "segments");
  mkdirSync(dir, { recursive: true });
  const w: World = { ns, llm: join(ns, "llm"), dir, records: [] };
  commit(w, segmentPath(dir, GENESIS), genesis());
  let triggeredOn: IsoDate | null = null;
  const after: IsoDate[] = [];
  for (const D of FORWARD) {
    const main = stepDay(w.records, D, CONFIG, makePorts(CONFIG, D));
    // Same-date idempotency of the main segment (the monitors included).
    assert.equal(canonicalJson(stepDay(w.records, D, CONFIG, makePorts(CONFIG, D))), canonicalJson(main));
    commit(w, segmentPath(dir, D), main);
    const c = main.find((e) => e.type === "MonitorChecked" && e.payload.monitor === "AGENT_VS_RULE")?.payload as MonitorChecked;
    if (triggeredOn === null) {
      assert.notEqual(c.status, "NOT_APPLICABLE", D);
      assert.equal(agentPhaseNeeded(w.records, D), true);
      assert.equal(main.some((e) => e.type === "ExecutionRef"), false, `${D}: the agent segment writes the ExecutionRef`);
      const work = agentWork(w.records, D, CONFIG, pinStore(storeUpTo(D), D));
      writeVetoAll(w, work.snapshot);
      commit(w, segmentPath(dir, D, "agent"), stepAgentPhase(w.records, D, CONFIG, phasePorts(w, D)));
      if (c.status === "TRIGGERED") {
        triggeredOn = D;
        const v = main.find((e) => e.type === "VersionRegistered");
        assert.ok(v?.type === "VersionRegistered" && v.payload.reason === "MONITOR" && v.payload.effectiveDate === next(D));
        assert.deepEqual(v.payload.scopes.agent, { kind: "agent", configHash: null });
        assert.ok(main.some((e) => e.type === "Notice" && e.payload.code === AGENT_LAYER_OFF && e.payload.level === "WARN"));
      }
      continue;
    }
    // After the switch-off: no agent phase, the main segment writes the ExecutionRef again, the monitor is not applicable.
    after.push(D);
    assert.equal(c.status, "NOT_APPLICABLE", D);
    assert.equal(agentPhaseNeeded(w.records, D), false, D);
    assert.equal(main.filter((e) => e.type === "ExecutionRef").length, 1, D);
    if (after.length >= 3) break;
  }
  assert.ok(triggeredOn !== null, "the veto-all agent must trigger the monitor within the fixture");
  // The first decision day whose signal day had the layer off: arm:incumbent is arm:rule.
  const offDay = next(next(triggeredOn));
  assert.ok(after.includes(offDay));
  const [inc] = armRow(w.records, INCUMBENT_ARM_ID, offDay), [rule] = armRow(w.records, RULE_ARM_ID, offDay);
  assert.ok(inc !== undefined && rule !== undefined);
  assert.deepEqual({ ...inc, armId: RULE_ARM_ID }, rule);
  assert.equal(segmentOf(w.records, offDay).filter((r) => r.type === "SegmentStarted").length, 1);
  // verify replays every segment (monitors and the agent segments from recordings).
  assert.deepEqual(verifyEvolution(dir, CONFIG, (D) => makePorts(CONFIG, D), (D) => phasePorts(w, D)), { ok: true, firstMismatch: null, reason: null });
});
