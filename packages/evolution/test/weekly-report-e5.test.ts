// E5 Task 10: the weekly report's agent line, the L4 challengers in flight and the per-role LLM cost. All data is synthetic;
// the agent layer is switched on by rewriting the genesis (as cli-e5.test.ts does), no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { IsoDate } from "#data/types.ts";
import { buildSplit } from "#data/split.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import type { AgentConfig, ArmDayScore, LedgerEvent, LedgerRecord, LlmRole, Proposal } from "#ledger/types.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { INCUMBENT_ARM_ID } from "#evolution/allocation-layer.ts";
import { REVIEWER_TOOLS, agentConfigHash } from "#evolution/agent-config.ts";
import { RULE_ARM_ID } from "#evolution/agent-scoring.ts";
import { challengerArmId } from "#evolution/challenger-arms.ts";
import { testEvolutionConfig } from "#evolution/config.ts";
import { pinStore } from "#evolution/runner-ports.ts";
import { genesisEvents } from "#evolution/step-day.ts";
import { genesisVersion } from "#evolution/versions.ts";
import { buildWeeklyReport, renderWeeklyReport } from "#evolution/weekly-report.ts";
import type { WeeklyReport } from "#evolution/weekly-report.ts";
import { BATCH, GENESIS, SPLIT_DAYS, appendTo, storeUpTo } from "./runner-fixture.ts";

const CONFIG = testEvolutionConfig();
const ctx = () => ({
  ruler: CONFIG.ruler, stats: CONFIG.ruler.stats, split: buildSplit(SPLIT_DAYS, CONFIG.ruler.split),
  prevTradingDay: (d: IsoDate) => SPLIT_DAYS[SPLIT_DAYS.indexOf(d) - 1] ?? null,
});
const cfg = (prompt: string): AgentConfig => ({
  schema: "agent-config/1", systemPrompt: prompt, sections: [{ id: "role", text: "Confirm or veto each signal." }],
  tools: [...REVIEWER_TOOLS], requestedModel: "deepseek-flash", modelCutoff: null, reasoningEffort: "low", maxSteps: 4, maxToolCalls: 6,
});
const CFG_A = cfg("Review the given signals only."), CFG_B = cfg("Review the given signals, strictly.");
const A = agentConfigHash(CFG_A), B = agentConfigHash(CFG_B);

/** The genesis chain; with `agent`, its agent scope holds CFG_A (and CFG_B's definition is stored for a challenger). */
function chain(agent: boolean): LedgerRecord[] {
  const reg = buildRegistry(BATCH);
  const lock = makeLock(reg, stateRulesVersion(STATE_RULES_V1), "t", GENESIS);
  const events = genesisEvents({
    registry: reg, lock, config: CONFIG, effectiveDate: GENESIS, stateRuleVersion: stateRulesVersion(STATE_RULES_V1),
    datasetHash: pinStore(storeUpTo(GENESIS), GENESIS).datasetHash, devLedgerHead: "none",
  }).flatMap((ev): LedgerEvent[] => {
    if (!agent || ev.type !== "VersionRegistered") return [ev];
    const scopes = structuredClone(ev.payload.scopes);
    scopes["agent"] = { kind: "agent", configHash: A };
    return [
      { type: "DefinitionStored", payload: { defHash: A, kind: "agent", body: structuredClone(CFG_A) } },
      { type: "DefinitionStored", payload: { defHash: B, kind: "agent", body: structuredClone(CFG_B) } },
      { type: "VersionRegistered", payload: genesisVersion({ scopes, rulerHash: ev.payload.rulerHash, riskPolicyVersion: ev.payload.riskPolicyVersion, effectiveDate: ev.payload.effectiveDate }) },
    ];
  });
  return appendTo([], events);
}

const days = (from: IsoDate, to: IsoDate): IsoDate[] => SPLIT_DAYS.filter((d) => d >= from && d <= to);
const arm = (armId: string, d: IsoDate, score: number | null): LedgerEvent => ({
  type: "ArmDayScored", payload: { armId, decisionDate: d, profile: "base", state: "UNKNOWN", status: score === null ? "INCOMPLETE" : "SCORED", score, components: [] } satisfies ArmDayScore,
});
const W = "2027-W06"; // 2027-02-08 .. 2027-02-14; the arm days below all fall before it

test("agent on: the value-add line is the bootstrap of arm:incumbent − arm:rule over the agent-on days; an incomplete day is excluded", () => {
  const records = chain(true);
  const D = days("2027-01-19", "2027-02-05"); // 14 decision days
  const events: LedgerEvent[] = [];
  D.forEach((d, i) => {
    // The incumbent beats the rule by 0.002 on every day (±0.0001 alternating), except one day it could not score.
    events.push(arm(INCUMBENT_ARM_ID, d, i === 4 ? null : 0.003 + (i % 2 === 0 ? 0.0001 : -0.0001)), arm(RULE_ARM_ID, d, 0.001));
  });
  appendTo(records, events);
  const r = buildWeeklyReport(records, W, ctx());
  assert.ok(r.agent !== null && r.agent.on);
  assert.equal(r.agent.configHash, A);
  assert.equal(r.agent.requestedModel, "deepseek-flash");
  assert.deepEqual(r.agent.responseModels, []);
  assert.equal(r.agent.valueAdd.status, "OK");
  assert.equal(r.agent.valueAdd.n, D.length - 1);
  assert.equal(r.agent.valueAdd.excluded, 1);
  assert.equal(r.agent.valueAdd.days, D.length);
  assert.ok(Math.abs(r.agent.valueAdd.mean! - 0.002) < 1e-4);
  assert.ok(r.agent.valueAdd.lower! > 0.0015 && r.agent.valueAdd.upper! < 0.0025);
  const line = renderWeeklyReport(r).split("\n")[4]!;
  assert.match(line, /^代理 对 规则臂（前向 14 日）：日差 \+0\.20%  \[\+0\.\d\d, \+0\.\d\d\]   优于规则臂$/);
  // The report is a pure function of the records: byte for byte the same every time.
  assert.equal(renderWeeklyReport(buildWeeklyReport(records, W, ctx())), renderWeeklyReport(r));
});

test("agent off: the line is 代理层：关闭 and there is no value-add", () => {
  const r = buildWeeklyReport(chain(false), W, ctx());
  assert.equal(r.agent, null);
  const lines = renderWeeklyReport(r).split("\n");
  assert.equal(lines[3]!.startsWith("现役 对 现金："), true);
  assert.equal(lines[4], "代理层：关闭");
  assert.equal(lines[5]!.startsWith("配比变化："), true);
});

test("the agent line renders the signed interval and concludes only when it excludes zero", () => {
  const base: WeeklyReport = buildWeeklyReport(chain(false), W, ctx());
  const on = (mean: number, lower: number, upper: number): WeeklyReport => ({
    ...base, agent: { on: true, configHash: A, requestedModel: "deepseek-flash", responseModels: ["deepseek-v4-flash"], valueAdd: { status: "OK", n: 46, excluded: 0, mean, lower, upper, days: 46 } },
  });
  const line = (r: WeeklyReport): string => renderWeeklyReport(r).split("\n")[4]!;
  assert.equal(line(on(0.0012, -0.0003, 0.0027)), "代理 对 规则臂（前向 46 日）：日差 +0.12%  [−0.03, +0.27]   无结论");
  assert.match(line(on(0.0012, 0.0003, 0.0027)), /优于规则臂$/);
  assert.match(line(on(-0.0012, -0.0027, -0.0003)), /劣于规则臂$/);
  const paused: WeeklyReport = { ...on(0, 0, 0), agent: { ...on(0, 0, 0).agent!, valueAdd: { status: "PAUSED", n: 2, excluded: 8, mean: null, lower: null, upper: null, days: 10 } } };
  assert.equal(line(paused), "代理 对 规则臂（前向 10 日）：日差 —  [—, —]   无结论");
  // A report whose agent section says off, even if present, is the off line.
  assert.equal(line({ ...on(0.001, 0, 0.002), agent: { ...on(0.001, 0, 0.002).agent!, on: false } }), "代理层：关闭");
});

test("an agent-scope challenger in G2 is listed in flight as a shadow with its day count out of maxDays", () => {
  const records = chain(true);
  const P = "L4-1";
  const proposal: Proposal = {
    proposalId: P, scope: "agent", operator: "agent_patch", diff: { systemPrompt: CFG_B.systemPrompt },
    hypothesis: { text: "stricter", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] },
    preregistration: { minDays: 20, minDiffSignals: 0, maxDays: 120 }, source: "HUMAN", submittedOn: "2027-01-19", baseVersionId: "v",
    newDef: { kind: "agent", configHash: B }, channel: "NO_REPLAY",
  };
  const D = days("2027-01-20", "2027-02-02"); // 10 decision days
  const events: LedgerEvent[] = [
    { type: "ProposalSubmitted", payload: { proposal } },
    { type: "GateVerdict", payload: { proposalId: P, gate: "G0", date: "2027-01-19", outcome: "PASS", reasons: [], stats: {}, alphaUsed: null, trialIndex: null, prediction: null } },
  ];
  for (const d of D) {
    const t = SPLIT_DAYS[SPLIT_DAYS.indexOf(d) - 1]!;
    events.push(
      { type: "AgentSnapshotArchived", payload: { date: t, decisionDate: d, snapshotHash: `s-${t}`, path: `agent-snapshots/s-${t}.json`, signalIds: [] } },
      arm(INCUMBENT_ARM_ID, d, 0.002), arm(challengerArmId(P), d, 0.003), arm(RULE_ARM_ID, d, 0.001),
    );
  }
  appendTo(records, events);
  const r = buildWeeklyReport(records, W, ctx());
  assert.deepEqual(r.inFlight.map((f) => [f.proposalId, f.scope, f.operator, f.phase, f.day, f.maxDays, f.diffSignals]), [[P, "agent", "agent_patch", "G2", 10, 120, 0]]);
  assert.ok(Math.abs(r.inFlight[0]!.estimate! - 0.001) < 1e-12);
  assert.equal(r.counts.inFlight, 1);
  assert.ok(renderWeeklyReport(r).split("\n").includes("  L4-1  agent  提示词  影子 10/120 日   差异信号 0   估计 +0.10%   通过"));
});

test("LLM spend by role: this week's costed runs of each role; the cost line splits them once the agent was billed", () => {
  const records = chain(true);
  const run = (runId: string, role: LlmRole, date: IsoDate, costCny: number | null): LedgerEvent => ({
    type: "LlmRunRecorded", payload: {
      runId, role, date, inputHash: "a", presetHash: "b", harnessVersion: "h", requestedModel: "m", responseModels: null,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, reasoningTokens: 0 }, costCny, outcome: "SUBMITTED", outputHash: null, recording: "rec",
    },
  });
  appendTo(records, [
    run("p", "PROPOSER", "2027-02-09", 1), run("a1", "AGENT", "2027-02-09", 0.25), run("a2", "AGENT", "2027-02-10", 0.5), run("a3", "AGENT", "2027-02-10", null),
    run("old", "AGENT", "2027-02-02", 7), // another week
  ]);
  const r = buildWeeklyReport(records, W, ctx());
  assert.deepEqual(r.llmByRole, { PROPOSER: 1, AGENT: 0.75, ATTRIBUTOR: null });
  assert.equal(r.llmCostCny, 1.75);
  assert.ok(renderWeeklyReport(r).includes("LLM 花费：本周 ¥1.75（提议 ¥1.00  代理 ¥0.75  归因 ¥0.00）"));
  // Without an agent run the line is the E4 one.
  assert.ok(renderWeeklyReport(buildWeeklyReport(chain(false), W, ctx())).includes("LLM 花费：本周 ¥—\n"));
});

test("the weekly report stays out of the proposer's reach: the agent code it imports never imports the report", () => {
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  for (const f of ["agent-scoring.ts", "agent-gates.ts", "agent-phase.ts"]) assert.doesNotMatch(readFileSync(`${src}${f}`, "utf8"), /weekly-report/, f);
});

test("final review minor: an agent-scope proposal whose pair cannot be built degrades to an empty in-flight row, not a thrown report", () => {
  const records = chain(true);
  const P = "L4-broken";
  const proposal: Proposal = {
    proposalId: P, scope: "agent", operator: "agent_patch", diff: { systemPrompt: "x" },
    hypothesis: { text: "stricter", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] },
    preregistration: { minDays: 20, minDiffSignals: 0, maxDays: 120 }, source: "HUMAN", submittedOn: "2027-01-19", baseVersionId: "not-on-the-ledger",
    newDef: { kind: "agent", configHash: "c".repeat(64) }, channel: "NO_REPLAY",
  };
  appendTo(records, [
    { type: "ProposalSubmitted", payload: { proposal } },
    { type: "GateVerdict", payload: { proposalId: P, gate: "G0", date: "2027-01-19", outcome: "PASS", reasons: [], stats: {}, alphaUsed: null, trialIndex: null, prediction: null } },
  ]);
  const r = buildWeeklyReport(records, W, ctx()); // its configuration is neither stored nor rebuildable (AgentPhaseError)
  assert.deepEqual(r.inFlight.map((f) => [f.proposalId, f.day, f.diffSignals, f.estimate]), [[P, 0, null, null]]);
});

test("final review I6: the weekly bootstrap comes from the signed stats.report (default 5 / 2000 / fixed seed)", () => {
  const records = chain(true);
  const events: LedgerEvent[] = [];
  days("2027-01-19", "2027-02-05").forEach((d, i) => events.push(arm(INCUMBENT_ARM_ID, d, 0.003 + (i % 3) * 0.001 - (i % 2) * 0.0015), arm(RULE_ARM_ID, d, 0.001)));
  appendTo(records, events);
  assert.deepEqual(CONFIG.ruler.stats.report, { blockLength: 5, resamples: 2000, seed: 20_270_101 });
  const base = buildWeeklyReport(records, W, ctx()).agent!.valueAdd;
  const other = buildWeeklyReport(records, W, { ...ctx(), stats: { ...CONFIG.ruler.stats, report: { blockLength: 2, resamples: 300, seed: 7 } } }).agent!.valueAdd;
  assert.equal(other.mean, base.mean);
  assert.notDeepEqual([other.lower, other.upper], [base.lower, base.upper]);
});
