import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { IsoDate } from "#data/types.ts";
import { sha256Hex } from "#data/hash.ts";
import { buildSplit } from "#data/split.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import type { ArmDayScore, GateOutcome, GateName, LedgerEvent, LedgerRecord, Proposal } from "#ledger/types.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { CASH_ARM_ID, LITERAL_ARM_ID } from "#replay/arms.ts";
import { INCUMBENT_ARM_ID } from "#evolution/allocation-layer.ts";
import { testEvolutionConfig } from "#evolution/config.ts";
import { genesisEvents, stepDay, weeklyReportText } from "#evolution/step-day.ts";
import { pinStore } from "#evolution/runner-ports.ts";
import { bestEffortSensitivity, buildWeeklyReport, isoWeekOf, isoWeekRange, renderWeeklyReport, reportPath } from "#evolution/weekly-report.ts";
import type { WeeklyReport } from "#evolution/weekly-report.ts";
import { BATCH, FORWARD, GENESIS, SPLIT_DAYS, appendTo, makePorts, storeUpTo } from "./runner-fixture.ts";

const CONFIG = testEvolutionConfig();
const ctx = (over: Partial<Parameters<typeof buildWeeklyReport>[2]> = {}) =>
  ({
    ruler: CONFIG.ruler, stats: CONFIG.ruler.stats, split: buildSplit(SPLIT_DAYS, CONFIG.ruler.split),
    prevTradingDay: (d: IsoDate) => SPLIT_DAYS[SPLIT_DAYS.indexOf(d) - 1] ?? null, ...over,
  });

function genesisChain(): LedgerRecord[] {
  const reg = buildRegistry(BATCH);
  const lock = makeLock(reg, stateRulesVersion(STATE_RULES_V1), "t", GENESIS);
  const records: LedgerRecord[] = [];
  appendTo(records, genesisEvents({
    registry: reg, lock, config: CONFIG, effectiveDate: GENESIS, stateRuleVersion: stateRulesVersion(STATE_RULES_V1),
    datasetHash: pinStore(storeUpTo(GENESIS), GENESIS).datasetHash, devLedgerHead: "none",
  }));
  return records;
}

function fixtureReport(): WeeklyReport {
  const ok = { status: "OK" as const, n: 46, excluded: 0 };
  return {
    isoWeek: "2027-W03", versionOrdinal: 17, rulerLabel: "r1",
    counts: { promoted: 1, rejected: 2, insufficient: 1, rolledBack: 0, inFlight: 5 },
    vsLiteral: { ...ok, mean: 0.0011, lower: -0.0006, upper: 0.0029, days: 46 },
    vsCash: { ...ok, mean: 0.0007, lower: -0.001, upper: 0.0024, days: 46 },
    allocationChanges: ["RETREAT 下 R05-D 关闭"],
    inFlight: [{ proposalId: "c-031", scope: "playbook:S01-D", operator: "param_patch", phase: "G2", day: 12, maxDays: 60, diffSignals: 9, estimate: 0.0018, verdict: "继续" }],
    observation: [{ scope: "playbook:R06-D", day: 6, days: 20 }], nicheGaps: ["CHAOS"],
    trialBudget: [{ scope: "playbook:R05-D", used: 3, budget: 8 }], incomplete: { days: 1, total: 46 }, llmCostCny: null,
    agent: null, llmByRole: { PROPOSER: null, AGENT: null, ATTRIBUTOR: null },
  };
}

test("the report follows the section 15 layout", () => {
  const text = renderWeeklyReport(fixtureReport());
  const lines = text.split("\n");
  assert.equal(lines[0], "进化周报  2027-W03    现役 v17    尺子 r1");
  assert.equal(lines[1], "本周：晋级 1  淘汰 2  证据不足归档 1  回滚 0  在途 5");
  assert.match(lines[2]!, /^现役 对 字面臂（前向 46 日）：日差 \+0\.11%  \[−0\.06, \+0\.29\]   无结论$/);
  assert.equal(lines[3], "现役 对 现金：+0.07%/日  [−0.10, +0.24]");
  assert.equal(lines[4], "代理层：关闭");
  assert.equal(lines[5], "配比变化：RETREAT 下 R05-D 关闭");
  assert.ok(lines.includes("在途："));
  assert.ok(lines.includes("  c-031  playbook:S01-D  参数  影子 12/60 日   差异信号 9   估计 +0.18%   继续"));
  assert.ok(lines.includes("观察期：playbook:R06-D（6/20 日）"));
  assert.ok(lines.includes("生态位空缺：CHAOS 整行无正后验"));
  assert.ok(lines.includes("试验预算：playbook:R05-D 本季已用 3/8"));
  assert.match(text, /LLM 花费：本周 ¥—/);
  assert.ok(lines.includes("数据：不完整决策日 1/46        LLM 花费：本周 ¥—"));
  assert.ok(lines.includes("注：淘汰 = G1 VETO + G2 REJECT，不含 G0 筛查否决"));
  assert.doesNotMatch(text, /敏感性/, "the diagnostic is not part of the hashed report");
  assert.ok(text.endsWith("\n"));
  assert.equal(renderWeeklyReport(fixtureReport()), text);
});

test("an interval that excludes zero concludes; one that crosses it, or a paused series, does not", () => {
  const r = fixtureReport();
  r.vsLiteral = { ...r.vsLiteral, lower: 0.0002, upper: 0.0021 };
  assert.match(renderWeeklyReport(r).split("\n")[2]!, /优于字面臂$/);
  r.vsLiteral = { ...r.vsLiteral, lower: -0.0021, upper: -0.0002 };
  assert.match(renderWeeklyReport(r).split("\n")[2]!, /劣于字面臂$/);
  r.vsLiteral = { status: "PAUSED", n: 3, excluded: 2, mean: null, lower: null, upper: null, days: 5 };
  r.vsCash = { ...r.vsLiteral };
  const lines = renderWeeklyReport(r).split("\n");
  assert.equal(lines[2], "现役 对 字面臂（前向 5 日）：日差 —  [—, —]   无结论");
  assert.equal(lines[3], "现役 对 现金：—  [—, —]");
  r.llmCostCny = 12.345;
  assert.match(renderWeeklyReport(r), /LLM 花费：本周 ¥12\.35|LLM 花费：本周 ¥12\.34/);
});

function weekdaysBetween(from: IsoDate, to: IsoDate): IsoDate[] {
  return SPLIT_DAYS.filter((d) => d >= from && d <= to);
}

test("buildWeeklyReport counts the verdicts of the ISO week and includes sealed weeks", () => {
  const records = genesisChain();
  const proposal = (id: string, scope: string): Proposal => ({
    proposalId: id, scope, operator: "param_patch", diff: {}, hypothesis: { text: "h", direction: "UP", magnitude: null, states: [] },
    basis: { ledgerRefs: [], tags: [], passages: [] }, preregistration: { minDays: 20, minDiffSignals: 0, maxDays: 120 }, source: "HUMAN",
    submittedOn: "2027-01-12", baseVersionId: "v", newDef: { kind: "playbook", playbookId: "R05-D-a", playbookHash: "h", status: "shadow" }, channel: "NO_REPLAY",
  });
  const verdict = (proposalId: string, gate: GateName, outcome: GateOutcome, date: IsoDate): LedgerEvent => ({
    type: "GateVerdict", payload: { proposalId, gate, date, outcome, reasons: [], stats: {}, alphaUsed: null, trialIndex: null, prediction: null },
  });
  // Each NO_REPLAY proposal passes G0 into G2; a promotion is followed by an observation verdict so it is done.
  const events: LedgerEvent[] = [];
  for (const id of ["p1", "p2", "p3", "p4", "p5", "p6"]) events.push({ type: "ProposalSubmitted", payload: { proposal: proposal(id, "playbook:R05-D-a") } });
  for (const id of ["p1", "p2", "p3", "p4", "p5"]) events.push(verdict(id, "G0", "PASS", "2027-01-12"));
  events.push(
    verdict("p5", "G2", "PROMOTE", "2027-01-14"), verdict("p5", "OBSERVATION", "PASSED", "2027-01-15"), // week W02: not counted
    verdict("p1", "G2", "PROMOTE", "2027-01-19"), verdict("p1", "OBSERVATION", "ROLLBACK", "2027-01-20"),
    verdict("p2", "G2", "REJECT", "2027-01-20"), verdict("p3", "G2", "REJECT", "2027-01-21"), verdict("p4", "G2", "INSUFFICIENT", "2027-01-22"),
  );
  // p6 never leaves G0: the one proposal in flight.
  // Arm days of three weeks, every one of them in a sealed forward week (share 1): the totals still count them.
  const days = weekdaysBetween("2027-01-04", "2027-01-22");
  const arm = (armId: string, d: IsoDate, score: number): LedgerEvent => ({
    type: "ArmDayScored", payload: { armId, decisionDate: d, profile: "base", state: "UNKNOWN", status: "SCORED", score, components: [] } satisfies ArmDayScore,
  });
  for (const d of days) events.push(arm(INCUMBENT_ARM_ID, d, 0.002), arm(CASH_ARM_ID, d, 0), arm(LITERAL_ARM_ID, d, 0.001));
  appendTo(records, events);

  const sealed = buildSplit(SPLIT_DAYS, { ...CONFIG.ruler.split, sealedWeekShare: 1 });
  for (const d of days) assert.equal(sealed.roleOf(d), "FORWARD_SEALED", d);
  const r = buildWeeklyReport(records, "2027-W03", ctx({ split: sealed }));
  assert.deepEqual(r.counts, { promoted: 1, rejected: 2, insufficient: 1, rolledBack: 1, inFlight: 1 });
  assert.equal(r.vsCash.days, days.length);
  assert.equal(r.vsCash.status, "OK");
  assert.ok(Math.abs(r.vsCash.mean! - 0.002) < 1e-12);
  assert.ok(Math.abs(r.vsLiteral.mean! - 0.001) < 1e-12);
  assert.deepEqual(r.incomplete, { days: 0, total: days.length });
  assert.equal(r.llmCostCny, null);
  assert.equal(r.versionOrdinal, 0);
  assert.deepEqual(r.inFlight.map((f) => [f.proposalId, f.phase, f.day, f.verdict]), [["p6", "G0", 0, "待判"]]);
  // Sealed or not, the numbers are the same: the report never looks at a data role.
  assert.deepEqual(buildWeeklyReport(records, "2027-W03", ctx()), r);
  // Costs: the sum of the week's non-null LLM costs; another week's run does not count.
  const run = (runId: string, date: IsoDate, costCny: number | null): LedgerEvent => ({
    type: "LlmRunRecorded", payload: {
      runId, role: "PROPOSER", date, inputHash: "a", presetHash: "b", harnessVersion: "h", requestedModel: "m", responseModels: null,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, reasoningTokens: 0 }, costCny, outcome: "SUBMITTED", outputHash: null, recording: "rec",
    },
  });
  appendTo(records, [run("r1", "2027-01-20", 1.5), run("r2", "2027-01-21", null), run("r3", "2027-01-22", 0.25), run("r4", "2027-01-14", 9)]);
  assert.equal(buildWeeklyReport(records, "2027-W03", ctx()).llmCostCny, 1.75);
});

test("ISO weeks: the format, the range, and refusal of a week that does not exist", () => {
  assert.equal(isoWeekOf("2027-01-18"), "2027-W03");
  assert.equal(isoWeekOf("2027-01-03"), "2026-W53"); // a Sunday of the previous ISO year
  assert.equal(isoWeekOf("2024-12-30"), "2025-W01");
  assert.deepEqual(isoWeekRange("2027-W03"), { start: "2027-01-18", end: "2027-01-24" });
  assert.deepEqual(isoWeekRange("2026-W53"), { start: "2026-12-28", end: "2027-01-03" });
  assert.throws(() => isoWeekRange("2027-W53"), /does not exist/);
  assert.throws(() => isoWeekRange("2027-W00"), /does not exist/);
  assert.throws(() => isoWeekRange("2027-3"), /not an ISO week/);
});

/** Genesis plus runner days up to and including `last`, through the real stepDay. */
function runTo(last: IsoDate, over: Parameters<typeof makePorts>[2] = {}): LedgerRecord[] {
  const records = genesisChain();
  for (const D of FORWARD) {
    if (D > last) break;
    appendTo(records, stepDay(records, D, CONFIG, makePorts(CONFIG, D, over)));
  }
  return records;
}

test("stepDay writes WeeklyReportWritten on the last trading day of the week only, and the hash is reproducible", () => {
  const friday = FORWARD[3]!; // 2027-01-22; the next trading day is in the next ISO week
  assert.equal(friday, "2027-01-22");
  const records = runTo(friday);
  const written = records.filter((r) => r.type === "WeeklyReportWritten");
  assert.equal(written.length, 1);
  const w = written[0]!;
  assert.equal(w.type === "WeeklyReportWritten" && w.payload.isoWeek, "2027-W03");
  assert.equal(w.type === "WeeklyReportWritten" && w.payload.path, reportPath("2027-W03"));
  // The segment of a non-weekly day carries none.
  const before = records.slice(0, records.indexOf(w));
  assert.equal(before.filter((r) => r.type === "WeeklyReportWritten").length, 0);
  assert.equal(records.filter((r) => r.type === "SegmentStarted").length, 5);

  // Recomputing the text from the records before the event reproduces the recorded sha256, byte for byte, every time.
  const ports = makePorts(CONFIG, friday);
  const text = weeklyReportText(before, friday, CONFIG, ports);
  assert.equal(w.type === "WeeklyReportWritten" && w.payload.sha256, sha256Hex(text));
  assert.equal(weeklyReportText(before, friday, CONFIG, ports), text);
  // stepDay itself is deterministic with the report in it.
  const prior = records.slice(0, records.findLastIndex((r) => r.type === "SegmentStarted"));
  const again = stepDay(prior, friday, CONFIG, makePorts(CONFIG, friday));
  assert.deepEqual(again.map((e) => e.type), records.slice(prior.length).map((r) => r.type));

  // Nothing nondeterministic or machine-bound in the file: no clock, no absolute path, no home directory.
  assert.doesNotMatch(text, /\d{4}-\d{2}-\d{2}T\d{2}:/);
  assert.doesNotMatch(text, /(^|\s)\/(Users|home|tmp|var|private)\b/);
  assert.doesNotMatch(text, /[A-Za-z]:\\/);
  assert.match(text, /^进化周报  2027-W03    现役 v0    尺子 r1\n/);
});

test("the sensitivity diagnostic is best effort: rows are rendered, an error becomes a one-line note", () => {
  const ok = bestEffortSensitivity(() => [{ playbookId: "R05-D", param: "minBoards", value: 2, devMeanDayScore: 0.0004 }]);
  assert.equal(ok, "参数敏感性（开发段，诊断，不入账）\n  R05-D  minBoards=2  开发段日均 +0.04%\n");
  assert.equal(bestEffortSensitivity(() => []), "参数敏感性（开发段，诊断，不入账）\n  无\n");
  const bad = bestEffortSensitivity(() => { throw new Error("boom\nsecond line"); });
  assert.equal(bad, "参数敏感性（开发段，诊断，不入账）\n  未生成：boom\n");
});

test("trial budget also lists scopes with trials this quarter that are no longer in the current version", () => {
  const records = genesisChain();
  const p = { proposalId: "gone", scope: "playbook:GONE-X", operator: "param_patch", diff: {}, hypothesis: { text: "h", direction: "UP", magnitude: null, states: [] },
    basis: { ledgerRefs: [], tags: [], passages: [] }, preregistration: { minDays: 20, minDiffSignals: 0, maxDays: 120 }, source: "HUMAN", submittedOn: "2027-01-19",
    baseVersionId: "v", newDef: { kind: "playbook", playbookId: "GONE-X", playbookHash: "h", status: "shadow" }, channel: "WITH_REPLAY" } as const satisfies Proposal;
  appendTo(records, [
    { type: "ProposalSubmitted", payload: { proposal: p } },
    { type: "GateVerdict", payload: { proposalId: "gone", gate: "G0", date: "2027-01-19", outcome: "PASS", reasons: [], stats: {}, alphaUsed: null, trialIndex: null, prediction: null } },
    { type: "GateVerdict", payload: { proposalId: "gone", gate: "G1", date: "2027-01-19", outcome: "VETO", reasons: [], stats: {}, alphaUsed: 0.05, trialIndex: 1, prediction: null } },
  ]);
  assert.deepEqual(buildWeeklyReport(records, "2027-W03", ctx()).trialBudget, [{ scope: "playbook:GONE-X", used: 1, budget: CONFIG.ruler.stats.trials.quarterlyBudget }]);
});

test("the all-roles report is not reachable, even transitively, from the proposer's path", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url)); // packages/
  const resolve = (spec: string): string | null => {
    const m = /^#([a-z]+)\/(.+)$/.exec(spec);
    return m === null ? null : join(root, m[1]!, "src", m[2]!);
  };
  const reach = (starts: string[]): Set<string> => {
    const seen = new Set<string>(), todo = [...starts];
    while (todo.length > 0) {
      const f = todo.pop()!;
      if (seen.has(f)) continue;
      seen.add(f);
      for (const m of readFileSync(f, "utf8").matchAll(/(?:from|import)\s*\(?\s*"(#[^"]+)"/g)) {
        const t = resolve(m[1]!);
        if (t !== null) todo.push(t);
      }
    }
    return seen;
  };
  const src = join(root, "evolution", "src");
  const proposerFiles = readdirSync(src).filter((f) => /^(views|proposer|llm)/.test(f) && f.endsWith(".ts")).map((f) => join(src, f));
  assert.ok(proposerFiles.some((f) => f.endsWith("views.ts")));
  const reachable = [...reach(proposerFiles)].map((f) => f.slice(root.length));
  assert.ok(reachable.length > 1);
  for (const forbidden of ["evolution/src/archive.ts", "evolution/src/weekly-report.ts"]) assert.ok(!reachable.includes(forbidden), `${forbidden} is reachable: ${reachable.join(",")}`);
  const importers = (needle: RegExp): string[] =>
    readdirSync(src).filter((f) => f.endsWith(".ts") && needle.test(readFileSync(join(src, f), "utf8"))).sort();
  assert.deepEqual(importers(/from "#evolution\/weekly-report\.ts"/), ["cli.ts", "step-day.ts"]);
  assert.match(readFileSync(join(src, "weekly-report.ts"), "utf8"), /HUMANS ONLY/);
});
