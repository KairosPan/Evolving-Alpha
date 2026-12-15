import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson } from "#data/hash.ts";
import { buildSplit } from "#data/split.ts";
import type { DataRole } from "#data/split.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { LedgerWriter, segmentPath } from "#ledger/ledger.ts";
import type {
  GateVerdict, LedgerEvent, LedgerRecord, LlmRunRecorded, MarketState, MonitorChecked, Outcome, Proposal, ProposalDraft, ScopeDef, ScopeStatus, Signal,
} from "#ledger/types.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { buildArchive, searchArchive } from "#evolution/archive.ts";
import { CATALOG } from "#evolution/catalog.ts";
import { e4AddendumInitial, testEvolutionConfig } from "#evolution/config.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import { canSpend, costOf, spentOn } from "#evolution/llm-budget.ts";
import {
  PROPOSER_DRAFT_REJECTED, PROPOSER_NO_RECORDING, PROPOSER_RECORDING_CORRUPT, PROPOSER_TRIGGERED, ProposerError, buildProposerInput, ingestDrafts, proposerInputHash,
  proposerTriggers, recordingPath, recordingsPort, scriptedPort,
} from "#evolution/proposer.ts";
import type { ProposerInput, ProposerPort, Recording } from "#evolution/proposer.ts";
import { pinStore } from "#evolution/runner-ports.ts";
import { genesisEvents, stepDay } from "#evolution/step-day.ts";
import type { Ports } from "#evolution/step-day.ts";
import { verifyEvolution } from "#evolution/verify.ts";
import { genesisVersion } from "#evolution/versions.ts";
import { assertVisible, buildVisibleView } from "#evolution/views.ts";
import type { VisibleView } from "#evolution/views.ts";
import { BATCH, FORWARD, GENESIS, SPLIT_DAYS, makePorts, storeUpTo } from "./runner-fixture.ts";

// All data here is synthetic.
const tmp = mkdtempSync(join(tmpdir(), "proposer-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

const weekdays = (from: IsoDate, n: number): IsoDate[] => {
  const out: IsoDate[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); out.length < n; t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
};
const HISTORY = weekdays("2025-01-01", 150);
const FWD = weekdays("2025-08-04", 60);
const CAL = [...HISTORY, ...FWD];
const split = buildSplit(HISTORY, {
  historyStart: HISTORY[0]!, historyEnd: HISTORY[149]!, devFraction: 0.5, valFraction: 0.25, embargoTradingDays: 2, sealedWeekSalt: "s", sealedWeekShare: 0.5,
});
const days = (role: DataRole): IsoDate[] => CAL.filter((d) => split.roleOf(d) === role);
const DEV = days("DEV"), EMBARGO = days("EMBARGO"), VAL = days("VAL"), SEALED = days("SEALED");
const FPUB = days("FORWARD_PUBLIC"), FSEAL = days("FORWARD_SEALED");
const decisionDayIndex = (d: IsoDate): number => {
  const i = CAL.indexOf(d);
  if (i < 0) throw new Error(`not a decision day ${d}`);
  return i;
};
const TODAY = FPUB[FPUB.length - 1]!;
const CFG = testEvolutionConfig(), ADD4 = e4AddendumInitial("h");

const def = (id: string, family: string, allowedStates: MarketState[], sources: string[]): PlaybookDef => ({
  id, family, title: "t", sources, dataTier: "D", allowedStates, params: { minBoards: 1 },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "",
});
const pbScope = (d: PlaybookDef, status: ScopeStatus): ScopeDef => ({ kind: "playbook", playbookId: d.id, playbookHash: defHashOf("playbook", d), status });

let seq = 0;
const rec = (e: LedgerEvent): LedgerRecord => ({ ...e, seq: seq++, prevHash: "p", hash: `h${seq}` }) as LedgerRecord;
const P1 = def("p1", "R05", ["REPAIR", "EXPANSION"], ["P0002", "P0001"]);
const P2 = def("p2", "R06", ["REPAIR"], ["P0001", "P0003"]);
const VERSION = genesisVersion({
  scopes: { "playbook:p1": pbScope(P1, "active"), "playbook:p2": pbScope(P2, "shadow") },
  rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: DEV[0]!,
});
const defRecords = [P1, P2].map((d) => rec({ type: "DefinitionStored", payload: { defHash: defHashOf("playbook", d), kind: "playbook", body: d } }));
const DEFS = foldDefinitions(defRecords, CFG.ruler);

function outcome(d: PlaybookDef, id: string, day: IsoDate, r: number, tags: string[], state: MarketState = "REPAIR"): LedgerRecord[] {
  const s = {
    signalId: id, playbookId: d.id, playbookHash: defHashOf("playbook", d), code: "000001", signalDate: day, decisionDate: day, priority: 1,
    entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: d.exit, state: { state, ruleVersion: "v" }, snapshotId: "x", env: "shadow",
  } as Signal;
  const o = { signalId: id, status: "FILLED", r, tags, touchedDates: [day, day] } as unknown as Outcome;
  return [rec({ type: "SignalEmitted", payload: s }), rec({ type: "OutcomeSettled", payload: o })];
}
const visible: LedgerRecord[] = [
  ...[0.02, 0.01, -0.01, 0.03].flatMap((r, k) => outcome(P1, `p1-dev-${k}`, DEV[10 + k]!, r, ["GOOD"])),
  ...[-0.04, -0.03, -0.05, -0.03, -0.04].flatMap((r, k) => outcome(P2, `p2-dev-${k}`, DEV[20 + k]!, r, ["LOSS"])),
];
const hidden: LedgerRecord[] = ([[EMBARGO, "emb"], [VAL, "val"], [SEALED, "sea"], [FSEAL, "fse"]] as const).flatMap(([ds, tag]) =>
  [0, 1, 2, 3, 4, 5].flatMap((k) => [
    ...outcome(P1, `${tag}-p1-${k}`, ds[k % ds.length]!, 777, ["SENTINEL"], k % 2 === 0 ? "REPAIR" : "CHAOS"),
    ...outcome(P2, `${tag}-p2-${k}`, ds[k % ds.length]!, -777, ["SENTINEL"]),
  ]));
const decided: Proposal = {
  proposalId: "prop-1", scope: "playbook:p2", operator: "playbook_retire", diff: { status: { from: "shadow", to: "retired" } },
  hypothesis: { text: "retire p2", direction: "UP", magnitude: null, states: ["REPAIR"] },
  basis: { ledgerRefs: ["p2-dev-0"], tags: ["LOSS"], passages: [] },
  preregistration: { minDays: 20, minDiffSignals: 10, maxDays: 60 }, source: "LLM", submittedOn: FSEAL[2]!, baseVersionId: VERSION.versionId,
  newDef: pbScope(P2, "retired"), channel: "WITH_REPLAY",
};
const verdict = (p: Proposal, gate: GateVerdict["gate"], date: IsoDate, outcome: GateVerdict["outcome"], reasons: string[], stats: GateVerdict["stats"] = {}) =>
  rec({ type: "GateVerdict", payload: { proposalId: p.proposalId, gate, date, outcome, reasons, stats, alphaUsed: null, trialIndex: null, prediction: null } });
const proposalRecords = [
  rec({ type: "ProposalSubmitted", payload: { proposal: decided } }),
  verdict(decided, "G0", FSEAL[2]!, "PASS", []),
  verdict(decided, "G1", FSEAL[3]!, "VETO", ["VAL_NOT_SIGNIFICANT"], { valZ: 4.2, sealedMean: 777 }),
];

function viewOf(records: readonly LedgerRecord[], today: IsoDate = TODAY): VisibleView {
  return buildVisibleView({
    records, devLedger: [], split, version: VERSION, defs: DEFS, allocation: ALLOCATION_CONFIG_INITIAL, stats: STATS_R1_INITIAL, today, decisionDayIndex,
    addendum4: ADD4,
  });
}
function inputOf(records: readonly LedgerRecord[], over: Partial<{ view: VisibleView }> = {}): ProposerInput {
  const view = over.view ?? viewOf(records);
  const archive = searchArchive(buildArchive(records, 5), {}, "PROPOSER", { decisionDayIndex, today: TODAY, split });
  return buildProposerInput({ view, triggers: ["WEEKLY"], archive, addendum4: ADD4, presetHash: "preset-1", requestedModel: "deepseek-flash" });
}
const ALL = [...defRecords, ...visible, ...hidden, ...proposalRecords];

// ---- input and hash ----

test("the same ledger gives the same input hash; one changed number in the view changes it", () => {
  const a = inputOf(ALL), b = inputOf(ALL);
  assert.equal(proposerInputHash(a), proposerInputHash(b));
  assert.match(proposerInputHash(a), /^[0-9a-f]{64}$/);
  const view = structuredClone(a.view);
  view.playbooks[0]!.byState.REPAIR!.signals += 1;
  assert.notEqual(proposerInputHash(inputOf(ALL, { view })), proposerInputHash(a));
});

test("the input carries the catalog, the union of the playbooks' sources, the draft schema and the limits", () => {
  const i = inputOf(ALL);
  assert.equal(i.schema, "proposer-input/1");
  assert.deepEqual(i.triggers, ["WEEKLY"]);
  assert.deepEqual(i.catalog, CATALOG);
  assert.deepEqual(i.passageIds, ["P0001", "P0002", "P0003"]);
  assert.equal((i.draftSchema as { title: string }).title, "ProposalDraftList");
  assert.equal(i.maxProposals, ADD4.proposer.maxProposals);
  assert.deepEqual([i.presetHash, i.requestedModel], ["preset-1", "deepseek-flash"]);
  assert.equal(i.archive.length, 1);
});

test("isolation: the whole input passes the date/role check and a hidden sentinel does not change its hash", () => {
  const withHidden = inputOf(ALL), without = inputOf([...defRecords, ...visible, ...proposalRecords]);
  assert.doesNotThrow(() => assertVisible(withHidden, split));
  const text = canonicalJson(withHidden);
  assert.doesNotMatch(text, /777/);
  assert.doesNotMatch(text, /SENTINEL/);
  assert.doesNotMatch(text, /valZ/);
  assert.equal(proposerInputHash(withHidden), proposerInputHash(without));
});

// ---- recordings ----

const RUN: Recording["run"] = {
  runId: "run-1", role: "PROPOSER", inputHash: "", presetHash: "preset-1", harnessVersion: "0.2.0-rc.2", requestedModel: "deepseek-flash",
  responseModels: null, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, reasoningTokens: 0 }, costCny: 0.01,
  outcome: "SUBMITTED", outputHash: null,
};
const draft = (over: Partial<ProposalDraft> = {}): ProposalDraft => ({
  scope: "playbook:p1", operator: "param_patch", diff: { params: { minBoards: 2 } },
  hypothesis: { text: "a stricter board count helps", direction: "UP", magnitude: null, states: [] },
  basis: { ledgerRefs: [], tags: [], passages: ["P0001"] }, ...over,
});
function writeRecording(dir: string, input: ProposerInput, drafts: unknown, run: Partial<Recording["run"]> = {}): string {
  const h = proposerInputHash(input), d = join(dir, h);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "input.json"), JSON.stringify(input));
  writeFileSync(join(d, "drafts.json"), JSON.stringify(drafts));
  writeFileSync(join(d, "run.json"), JSON.stringify({ ...RUN, inputHash: h, ...run }));
  return h;
}

test("recordingsPort finds a recording by input hash, and a missing directory is null", () => {
  const dir = join(tmp, "rec-a"), input = inputOf(ALL);
  const h = writeRecording(dir, input, [draft()]);
  const r = recordingsPort(dir).lookup(h, input);
  assert.ok(r !== null);
  assert.deepEqual(r.drafts, [draft()]);
  assert.equal(r.run.inputHash, h);
  assert.equal(proposerInputHash(r.input), h);
  assert.equal(recordingsPort(dir).lookup("0".repeat(64), input), null);
  assert.equal(recordingsPort(join(tmp, "nowhere")).lookup(h, input), null);
  assert.equal(recordingPath(h), `llm/${h}`);
});

test("recordingsPort refuses a recording whose files do not match its hash, and a malformed hash", () => {
  const dir = join(tmp, "rec-b"), input = inputOf(ALL);
  const h = writeRecording(dir, input, [draft()], { inputHash: "f".repeat(64) });
  assert.throws(() => recordingsPort(dir).lookup(h, input), ProposerError);
  const h2 = proposerInputHash({ ...input, presetHash: "other" });
  mkdirSync(join(dir, h2), { recursive: true });
  for (const f of ["input.json", "drafts.json", "run.json"]) writeFileSync(join(dir, h2, f), f === "input.json" ? JSON.stringify(input) : "[]");
  assert.throws(() => recordingsPort(dir).lookup(h2, input), ProposerError); // input.json hashes to h, not h2
  assert.throws(() => recordingsPort(dir).lookup("../escape", input), ProposerError);
});

test("scriptedPort looks recordings up in a map", () => {
  const input = inputOf(ALL), h = proposerInputHash(input);
  const r: Recording = { input, drafts: [], run: { ...RUN, inputHash: h } };
  const port = scriptedPort(new Map([[h, r]]));
  assert.equal(port.lookup(h, input), r);
  assert.equal(port.lookup("x", input), null);
});

// ---- intake ----

const CTX = { submittedOn: TODAY, version: VERSION, defs: DEFS, ruler: CFG.ruler, stats: CFG.ruler.stats, split };
const recording = (drafts: unknown, input: ProposerInput = inputOf(ALL)): Recording => ({ input, drafts, run: { ...RUN, inputHash: proposerInputHash(input) } });

test("intake: 3 drafts with one illegal scope give 2 LLM proposals on the replay channel and 1 rejection", () => {
  const drafts = [draft(), draft({ scope: "bogus" }), draft({ diff: { params: { minBoards: 3 } } })];
  const { proposals, rejected } = ingestDrafts(recording(drafts), CTX);
  assert.equal(proposals.length, 2);
  for (const p of proposals) {
    assert.equal(p.source, "LLM");
    assert.equal(p.channel, "WITH_REPLAY");
    assert.equal(p.submittedOn, TODAY);
    assert.equal(p.baseVersionId, VERSION.versionId);
  }
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]!.index, 1);
  assert.match(rejected[0]!.reason, /^SCHEMA/);
});

test("intake: a scope the version does not have, a duplicate and drafts past maxProposals are rejected", () => {
  const input = { ...inputOf(ALL), maxProposals: 2 };
  const { proposals, rejected } = ingestDrafts(recording([draft({ scope: "playbook:nope" }), draft(), draft(), draft({ diff: { params: { minBoards: 4 } } })], input), CTX);
  assert.equal(proposals.length, 1);
  assert.deepEqual(rejected, [{ index: 0, reason: "SCOPE" }, { index: 2, reason: "OVER_MAX_PROPOSALS" }, { index: 3, reason: "OVER_MAX_PROPOSALS" }]);
  const dup = ingestDrafts(recording([draft(), draft()]), CTX);
  assert.equal(dup.proposals.length, 1);
  assert.deepEqual(dup.rejected, [{ index: 1, reason: "DUPLICATE_DRAFT" }]);
  assert.deepEqual(ingestDrafts(recording({ not: "a list" }), CTX).rejected.map((r) => r.reason.split(":")[0]), ["SCHEMA"]);
});

test("carry: a draft naming a hidden-role, malformed or off-calendar date is rejected as HIDDEN_DATE and never becomes a proposal", () => {
  const withText = (text: string) => draft({ hypothesis: { text, direction: "UP", magnitude: null, states: [] } });
  const bad: ProposalDraft[] = [
    withText(`losses after ${VAL[3]}`),
    withText(`sealed week of ${SEALED[0]}`),
    withText(`forward sealed ${FSEAL[0]}`),
    withText(`embargo ${EMBARGO[0]}`),
    draft({ basis: { ledgerRefs: [`ref:${FSEAL[1]}:sh600010`], tags: [], passages: [] } }),
    withText("a malformed date 2025-13-45"),
    withText("far outside the calendar 1999-01-04"),
  ];
  const { proposals, rejected } = ingestDrafts(recording(bad, { ...inputOf(ALL), maxProposals: bad.length }), CTX);
  assert.equal(proposals.length, 0);
  assert.deepEqual(rejected, bad.map((_, index) => ({ index, reason: "HIDDEN_DATE" })));
  // A visible date is allowed.
  const ok = ingestDrafts(recording([withText(`repair since ${DEV[5]} and ${FPUB[0]}`)]), CTX);
  assert.equal(ok.proposals.length, 1);
  // The accepted proposal keeps later proposer views and archive searches working.
  const records = [...ALL, rec({ type: "ProposalSubmitted", payload: { proposal: ok.proposals[0]! } }), verdict(ok.proposals[0]!, "G0", TODAY, "VETO", ["COOLDOWN"])];
  assert.doesNotThrow(() => inputOf(records));
});

// ---- budget ----

test("the subscription adds no API spend, independent of historical prices, but still checks token counts", () => {
  const usage = { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 30, reasoningTokens: 50 };
  assert.equal(costOf(usage, "gpt-6.3-astra", {}), 0);
  assert.equal(costOf(usage, "gpt-6.3-astra", { "deepseek-flash": { inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: 0.1 } }), 0);
  assert.equal(costOf({ ...usage, inputTokens: -1 }, "gpt-6.3-astra", {}), null);
});

test("costOf prices usage per million tokens; an unpriced historical model has unknown cost", () => {
  const prices = { "deepseek-flash": { inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: 0.1 } };
  assert.equal(costOf({ inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 0, reasoningTokens: 0 }, "deepseek-flash", prices), 2);
  assert.equal(costOf({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 2_000_000, reasoningTokens: 0 }, "deepseek-flash", prices), 0.2);
  assert.equal(costOf({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, reasoningTokens: 0 }, "other", prices), null);
  assert.equal(costOf({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, reasoningTokens: 0 }, "deepseek-flash", {}), null);
});

const llmRun = (date: IsoDate, costCny: number | null): LedgerRecord =>
  rec({ type: "LlmRunRecorded", payload: { ...RUN, inputHash: "x", date, costCny, recording: "llm/x" } as LlmRunRecorded });

test("spentOn sums the day's LLM runs; canSpend refuses going over the daily budget", () => {
  const records = [llmRun(FPUB[0]!, 4.5), llmRun(FPUB[1]!, 5), llmRun(FPUB[1]!, 4.5), llmRun(FPUB[2]!, 1)];
  assert.equal(spentOn(records, FPUB[1]!), 9.5);
  assert.equal(canSpend(records, FPUB[1]!, 0.6, 10), false);
  assert.equal(canSpend(records, FPUB[1]!, 0.5, 10), true);
  assert.equal(canSpend(records, FPUB[3]!, 10, 10), true);
  // A run of unknown cost makes the day's spend unknown: no further spending that day.
  const unknown = [...records, llmRun(FPUB[3]!, null)];
  assert.equal(spentOn(unknown, FPUB[3]!), Number.POSITIVE_INFINITY);
  assert.equal(canSpend(unknown, FPUB[3]!, 0.01, 10), false);
});

// ---- triggers (decision 9) ----

const trig = (records: readonly LedgerRecord[], date: IsoDate, weekly: boolean, view: VisibleView) =>
  proposerTriggers(records, view, date, weekly, ADD4, decisionDayIndex);
const ranNotice = (date: IsoDate, view: VisibleView): LedgerRecord => rec({
  type: "Notice",
  payload: {
    date, level: "INFO", code: PROPOSER_TRIGGERED,
    text: canonicalJson({
      inputHash: "x", triggers: ["WEEKLY"], lossClusters: view.lossClusters.map((c) => `${c.playbookId}|${c.state}|${c.tag}`),
      nicheGaps: CATALOG.marketStates.filter((s) => !view.niche.some((c) => c.state === s && c.mean !== null && c.mean > 0)),
    }),
  },
});
const monitor = (date: IsoDate, status: MonitorChecked["status"]): LedgerRecord =>
  rec({ type: "MonitorChecked", payload: { monitor: "INCUMBENT_VS_CASH", date, status, armedDays: 0, stat: null, action: null } });

test("triggers: the weekly day, a new loss cluster, a new monitor trigger and a new niche gap", () => {
  const view = viewOf(ALL), D = FPUB[20]!;
  assert.deepEqual(view.lossClusters.map((c) => c.playbookId), ["p2"]);
  // No earlier run: everything present is new.
  assert.deepEqual(trig(ALL, D, true, view), ["WEEKLY", "LOSS_CLUSTER", "NICHE_GAP"]);
  // After a run that saw the same clusters and gaps, only the weekly day triggers.
  const after = [...ALL, ranNotice(FPUB[10]!, view)];
  assert.deepEqual(trig(after, D, true, view), ["WEEKLY"]);
  assert.deepEqual(trig(after, D, false, view), []);
  // A monitor that turns TRIGGERED after the run.
  assert.deepEqual(trig([...after, monitor(FPUB[12]!, "ARMED"), monitor(FPUB[13]!, "TRIGGERED")], D, false, view), ["DRIFT_ALARM"]);
  // Staying triggered is not new; a trigger before the run is not new.
  assert.deepEqual(trig([...ALL, monitor(FPUB[8]!, "TRIGGERED"), ranNotice(FPUB[10]!, view), monitor(FPUB[12]!, "TRIGGERED")], D, false, view), []);
  // A cluster the last run did not see.
  const noClusters = { ...view, lossClusters: [] };
  assert.deepEqual(trig([...ALL, ranNotice(FPUB[10]!, noClusters)], D, false, view), ["LOSS_CLUSTER"]);
  // A niche gap the last run did not see.
  const noGaps = { ...view, niche: CATALOG.marketStates.map((state) => ({ state, family: "R05", bestPlaybookId: "p1", pPositive: 0.9, mean: 0.01 })) };
  assert.deepEqual(trig([...ALL, ranNotice(FPUB[10]!, noGaps)], D, false, view), ["NICHE_GAP"]);
});

test("triggers: two runs at least minDaysBetweenRuns decision days apart", () => {
  const view = viewOf(ALL);
  const at = (k: number) => FWD[k]!; // consecutive decision days
  const ran = [...ALL, ranNotice(at(10), { ...view, lossClusters: [] })];
  assert.deepEqual(trig(ran, at(12), true, view), []);
  assert.deepEqual(trig(ran, at(13), true, view), ["WEEKLY", "LOSS_CLUSTER"]);
});

// ---- stepDay ----

const reg = buildRegistry(BATCH);
const lock = makeLock(reg, stateRulesVersion(STATE_RULES_V1), "t", GENESIS);
const RCFG: EvolutionConfig = testEvolutionConfig();
const FRIDAY = "2027-01-22";
const toFriday = FORWARD.filter((d) => d <= FRIDAY);
let runs = 0;

function runDays(proposer: (D: IsoDate) => Ports["proposer"]): { dir: string; records: LedgerRecord[]; segments: Map<IsoDate, LedgerRecord[]> } {
  const dir = join(tmp, `run-${runs++}`);
  mkdirSync(dir, { recursive: true });
  const records: LedgerRecord[] = [];
  const write = (date: IsoDate, events: readonly LedgerEvent[]): LedgerRecord[] => {
    const last = records.at(-1);
    const w = LedgerWriter.create(segmentPath(dir, date), last === undefined ? undefined : { prevHash: last.hash, firstSeq: last.seq + 1 });
    const out = events.map((e) => w.append(e));
    w.commit();
    records.push(...out);
    return out;
  };
  write(GENESIS, genesisEvents({
    registry: reg, lock, config: RCFG, effectiveDate: GENESIS, stateRuleVersion: stateRulesVersion(STATE_RULES_V1),
    datasetHash: pinStore(storeUpTo(GENESIS), GENESIS).datasetHash, devLedgerHead: "none",
  }));
  const segments = new Map<IsoDate, LedgerRecord[]>();
  for (const D of toFriday) segments.set(D, write(D, stepDay(records, D, RCFG, makePorts(RCFG, D, { proposer: proposer(D) }))));
  return { dir, records, segments };
}
const setup = (port: ProposerPort): Ports["proposer"] => ({ port, presetHash: "preset-1", requestedModel: "deepseek-flash" });

/** A port that finds nothing and remembers every input it was asked for. */
function capturing(): ProposerPort & { seen: Map<string, ProposerInput> } {
  const seen = new Map<string, ProposerInput>();
  return { seen, lookup: (h, input) => { seen.set(h, input); return null; } };
}

test("stepDay: no recording writes PROPOSER_NO_RECORDING; the run is never made inside stepDay", () => {
  const cap = capturing();
  const r = runDays(() => setup(cap));
  const friday = r.segments.get(FRIDAY)!;
  const notices = friday.flatMap((x) => (x.type === "Notice" ? [x.payload] : []));
  const trig = notices.find((n) => n.code === PROPOSER_TRIGGERED), none = notices.find((n) => n.code === PROPOSER_NO_RECORDING);
  assert.ok(trig !== undefined && none !== undefined);
  assert.ok((JSON.parse(trig.text) as { triggers: string[] }).triggers.includes("WEEKLY"));
  assert.ok(cap.seen.has(none.text), "the notice names the input hash");
  assert.ok(!friday.some((x) => x.type === "LlmRunRecorded" || x.type === "ProposalSubmitted"));
  // The proposer runs after the monitors and the gates of the day.
  const types = friday.map((x) => x.type);
  const at = friday.findIndex((x) => x.type === "Notice" && x.payload.code === PROPOSER_TRIGGERED);
  assert.ok(at > types.lastIndexOf("MonitorChecked") && at > types.lastIndexOf("GateVerdict"));
  // Without a proposer port nothing is written.
  const plain = runDays(() => undefined);
  assert.ok(![...plain.segments.values()].flat().some((x) => x.type === "Notice" && x.payload.code.startsWith("PROPOSER_")));
});

test("stepDay: a recording writes LlmRunRecorded, then each draft as ProposalSubmitted + G0, rejections as notices; verify re-reads it", () => {
  const cap = capturing();
  runDays(() => setup(cap));
  const fridayInputs = [...cap.seen.entries()].filter(([, i]) => i.triggers.includes("WEEKLY"));
  assert.equal(fridayInputs.length, 1);
  const [h, input] = fridayInputs[0]!;
  const splitR = makePorts(RCFG, FRIDAY).split;
  const valDay = SPLIT_DAYS.find((d) => splitR.roleOf(d) === "VAL")!;
  const drafts = [
    { scope: "playbook:R05-D-a", operator: "playbook_activate", diff: { status: { from: "shadow", to: "active" } },
      hypothesis: { text: "activate R05", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: ["P0001"] } },
    { scope: "playbook:R06-D-b", operator: "playbook_activate", diff: { status: { from: "shadow", to: "active" } },
      hypothesis: { text: `it worked around ${valDay}`, direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] } },
  ];
  const recordings = new Map([[h, { input, drafts, run: { ...RUN, inputHash: h } } satisfies Recording]]);
  const r = runDays(() => setup(scriptedPort(recordings)));
  const friday = r.segments.get(FRIDAY)!;
  const types = friday.map((x) => x.type);
  const run = friday.find((x) => x.type === "LlmRunRecorded");
  assert.ok(run?.type === "LlmRunRecorded");
  assert.deepEqual([run.payload.date, run.payload.recording, run.payload.inputHash], [FRIDAY, `llm/${h}`, h]);
  const at = types.indexOf("LlmRunRecorded");
  assert.equal(types[at - 1], "Notice"); // PROPOSER_TRIGGERED
  const rejected = friday[at + 1]!;
  assert.ok(rejected.type === "Notice" && rejected.payload.code === PROPOSER_DRAFT_REJECTED);
  assert.deepEqual(JSON.parse(rejected.payload.text), { index: 1, reason: "HIDDEN_DATE" });
  assert.doesNotMatch(rejected.payload.text, new RegExp(valDay));
  assert.equal(types[at + 2], "ProposalSubmitted");
  assert.equal(types[at + 3], "GateVerdict");
  const sub = friday[at + 2]!, g0 = friday[at + 3]!;
  assert.ok(sub.type === "ProposalSubmitted" && g0.type === "GateVerdict");
  assert.deepEqual([sub.payload.proposal.source, sub.payload.proposal.scope, sub.payload.proposal.submittedOn], ["LLM", "playbook:R05-D-a", FRIDAY]);
  assert.deepEqual([g0.payload.proposalId, g0.payload.gate], [sub.payload.proposal.proposalId, "G0"]);
  assert.equal(types.filter((t) => t === "ProposalSubmitted").length, 1);

  // Verify re-reads the same recording and reproduces every segment.
  const ports = (D: IsoDate) => makePorts(RCFG, D, { proposer: setup(scriptedPort(recordings)) });
  assert.deepEqual(verifyEvolution(r.dir, RCFG, ports), { ok: true, firstMismatch: null, reason: null });
  // A recording missing on verify is a clear error, not a silent difference.
  assert.deepEqual(verifyEvolution(r.dir, RCFG, (D) => makePorts(RCFG, D, { proposer: setup(scriptedPort(new Map())) })),
    { ok: false, firstMismatch: FRIDAY, reason: "LLM_RECORDING" });
  // So is a missing proposer port on a ledger that used one.
  assert.equal(verifyEvolution(r.dir, RCFG, (D) => makePorts(RCFG, D)).reason, "LLM_RECORDING");
  // A recording that appears after a day that had none does not change that day on verify.
  const none = runDays(() => setup(capturing()));
  assert.deepEqual(verifyEvolution(none.dir, RCFG, ports), { ok: true, firstMismatch: null, reason: null });
});

test("final review I4: a corrupt recording degrades to PROPOSER_RECORDING_CORRUPT in daily; verify replays it, and a recorded run gone corrupt is LLM_RECORDING", () => {
  const corrupt: ProposerPort = { lookup: (h) => { throw new ProposerError(`recording ${h}: drafts.json unreadable`); } };
  const r = runDays(() => setup(corrupt)); // does not throw: every day is written
  const friday = r.segments.get(FRIDAY)!;
  const notices = friday.flatMap((x) => (x.type === "Notice" ? [x.payload] : []));
  const none = notices.find((n) => n.code === PROPOSER_NO_RECORDING), bad = notices.find((n) => n.code === PROPOSER_RECORDING_CORRUPT);
  assert.ok(none !== undefined && bad !== undefined);
  assert.equal(bad.text, none.text);
  assert.equal(bad.level, "WARN");
  assert.ok(!friday.some((x) => x.type === "LlmRunRecorded"));
  // verify reads the refusal back from the segment and never needs the corrupt recording.
  assert.deepEqual(verifyEvolution(r.dir, RCFG, (D) => makePorts(RCFG, D, { proposer: setup(corrupt) })), { ok: true, firstMismatch: null, reason: null });
  // A recording that checks but names another role is corrupt too (checkRecording inside stepDay).
  const cap = capturing();
  runDays(() => setup(cap));
  const [h, input] = [...cap.seen.entries()].find(([, i]) => i.triggers.includes("WEEKLY"))!;
  const good = new Map([[h, { input, drafts: [], run: { ...RUN, inputHash: h } } satisfies Recording]]);
  const wrongRole = new Map([[h, { input, drafts: [], run: { ...RUN, inputHash: h, role: "AGENT" as const } } satisfies Recording]]);
  const r2 = runDays(() => setup(scriptedPort(wrongRole)));
  assert.ok(r2.segments.get(FRIDAY)!.some((x) => x.type === "Notice" && x.payload.code === PROPOSER_RECORDING_CORRUPT));
  // A day that recorded a run whose recording later fails to read or check: LLM_RECORDING, not a crash.
  const r3 = runDays(() => setup(scriptedPort(good)));
  assert.ok(r3.segments.get(FRIDAY)!.some((x) => x.type === "LlmRunRecorded"));
  assert.deepEqual(verifyEvolution(r3.dir, RCFG, (D) => makePorts(RCFG, D, { proposer: setup(corrupt) })), { ok: false, firstMismatch: FRIDAY, reason: "LLM_RECORDING" });
  assert.deepEqual(verifyEvolution(r3.dir, RCFG, (D) => makePorts(RCFG, D, { proposer: setup(scriptedPort(wrongRole)) })), { ok: false, firstMismatch: FRIDAY, reason: "LLM_RECORDING" });
});
