import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { buildSplit, splitHash } from "#data/split.ts";
import { g1Decide } from "#evaluation/decide.ts";
import type { G1Input, Pair } from "#evaluation/decide.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import type { Ruler } from "#evaluation/ruler.ts";
import { buildR1Candidate } from "#evaluation/ruler-v1.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import type { StateLabeler } from "#features/state-labeler.ts";
import { validateEvent } from "#ledger/ledger.ts";
import type { LedgerEvent, LedgerRecord, MarketState, Proposal } from "#ledger/types.ts";
import { compilePlaybook } from "#playbooks/compile.ts";
import type { PlaybookLock } from "#playbooks/freeze.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { UnfrozenPlaybooksError } from "#replay/driver.ts";
import { activationProposal } from "#evolution/proposals.ts";
import { genesisVersion } from "#evolution/versions.ts";
import { G1ArchiveError, G1EvidenceFailure, neighborDefs, readG1Archive, runG1, SealedReuseError, StoreCoverageError, storeReplayEvidence } from "#evolution/replay-evidence.ts";
import type { G1Evidence } from "#evolution/replay-evidence.ts";
import { bar, sec } from "../../data/test/helpers.ts";
import { scenario } from "../../replay/test/fixtures.ts";

// All data here is synthetic.

function weekdays(from: IsoDate, to: IsoDate): IsoDate[] {
  const out: IsoDate[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

// ---- G1 decision on a hand-made evidence (E2 decide.test "good" series) ----

const ds = (xs: number[], start = "2026-01-05"): DailyScore[] => weekdays(start, "2026-12-31").slice(0, xs.length).map((date, i) => ({ date, score: xs[i]!, complete: true }));
const rep = (v: number, n: number) => Array.from({ length: n }, () => v);
const X = [0.01, -0.02, 0.03, 0, 0.02, -0.01, 0.015, 0.005, -0.005, 0.01];

const def = (params: Record<string, number> = { minBoards: 1 }): PlaybookDef => ({
  id: "R05-D-x", family: "R05", title: "t", sources: ["P0001"], dataTier: "D", allowedStates: ["REPAIR", "EXPANSION"], params,
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "",
});
const compiled = compilePlaybook(def());
const SCOPE = `playbook:${compiled.playbookId}`;
const version = genesisVersion({
  scopes: { [SCOPE]: { kind: "playbook", playbookId: compiled.playbookId, playbookHash: compiled.playbookHash, status: "shadow" } },
  rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: "2025-01-01",
});
const proposal = (submittedOn: IsoDate = "2025-11-03"): Proposal => activationProposal({
  scope: SCOPE, version, submittedOn, source: "ACTIVATION_SCAN", basis: { ledgerRefs: [], tags: [], passages: [] }, stats: STATS_R1_INITIAL,
});

let seq = 0;
const rec = (e: LedgerEvent): LedgerRecord => ({ ...e, seq: seq++, prevHash: "p", hash: `h${seq}` }) as LedgerRecord;

test("G1 passes a good pair at trial 1 and tightens at trial 2", () => {
  const good: Pair = { challenger: ds([...X, ...X].map((x) => x + 0.005)), incumbent: ds(rep(0, 20)) };
  const input: G1Input = {
    val: good, valConservative: good, sealed: [good], trialIndex: 1, neighborMeans: [0.001], byState: [],
    screens: { pass: true }, valCounts: { days: 20, signals: 30, filled: 27, unfillable: 3 },
  };
  const p = proposal();
  const ev = (trialIndex: number): G1Evidence => ({
    input: { ...input, trialIndex },
    sealedAccess: { proposalId: p.proposalId, scope: p.scope, roles: ["SEALED"], ranges: [["2026-01-05", "2026-01-30"]], date: "2026-02-02" },
    ledgers: [], heads: {},
  });
  const v1 = runG1(p, ev(1), STATS_R1_INITIAL, "2026-02-02");
  assert.equal(v1.gate, "G1");
  assert.equal(v1.outcome, "PASS");
  assert.deepEqual(v1.reasons, []);
  assert.equal(v1.alphaUsed, STATS_R1_INITIAL.g1.alpha); // 0.05 in the initial stats
  assert.equal(v1.alphaUsed, 0.05);
  assert.equal(v1.trialIndex, 1);
  assert.notEqual(v1.prediction, null);
  assert.deepEqual(v1.prediction, g1Decide(input, STATS_R1_INITIAL.g1).prediction);
  assert.equal(v1.proposalId, p.proposalId);
  assert.equal(v1.date, "2026-02-02");
  validateEvent({ type: "GateVerdict", payload: v1 });

  const v2 = runG1(p, ev(2), STATS_R1_INITIAL, "2026-02-02");
  assert.equal(v2.alphaUsed, 0.025);
  assert.equal(v2.trialIndex, 2);

  // A veto carries the reasons of g1Decide and no prediction.
  const bad = runG1(p, { ...ev(1), input: { ...input, sealed: [] } }, STATS_R1_INITIAL, "2026-02-02");
  assert.equal(bad.outcome, "VETO");
  assert.deepEqual(bad.reasons, ["SEALED_MISSING"]);
  assert.equal(bad.prediction, null);
  validateEvent({ type: "GateVerdict", payload: bad });
});

// ---- The store port on a synthetic store ----

const CALENDAR = weekdays("2025-01-01", "2025-12-31");
const DATA_DAYS = CALENDAR.filter((d) => d <= "2025-07-31");
const A = "sh600010", B = "sh600011";

function path(code: string, every: number, offset: number): DailyBar[] {
  let pc = 1000;
  return DATA_DAYS.map((d, i) => {
    const up = i % every === offset;
    const c = up ? Math.floor((pc * 110 + 50) / 100) : i % 2 === 0 ? Math.round(pc * 1.004) : Math.round(pc * 0.997);
    const b = bar(code, d, { o: up ? Math.round(pc * 1.03) : pc, h: Math.max(pc, c) + 3, l: Math.min(pc, c) - 5, c, pc });
    pc = c;
    return b;
  });
}
const store = scenario([...path(A, 5, 1), ...path(B, 7, 3)], { securities: [sec(A), sec(B)], days: CALENDAR });

const base: Ruler = {
  ...RULER_R0_DRAFT, maxHoldDays: 3,
  split: { ...RULER_R0_DRAFT.split, historyStart: "2025-01-01", historyEnd: "2025-06-30", embargoTradingDays: 3 },
};
const ruler = buildR1Candidate({
  base, stats: STATS_R1_INITIAL, certification: { certified: true, split_hash: splitHash(base.split) }, calibrationReport: "synthetic",
});
const split = buildSplit(CALENDAR, ruler.split);
const daysOf = (role: string): IsoDate[] => CALENDAR.filter((d) => split.roleOf(d) === role);
const VAL = daysOf("VAL"), SEALED = daysOf("SEALED"), FWD_SEALED = daysOf("FORWARD_SEALED");

const labeler: StateLabeler = {
  ruleVersion: "fixed-v1",
  label: (date) => {
    const state: MarketState = CALENDAR.indexOf(date) % 3 === 0 ? "EXPANSION" : "REPAIR";
    return { date, state, candidate: "HOLD", ruleVersion: "fixed-v1" };
  },
};
const lockWith = (playbooks: { playbookId: string; playbookHash: string }[]): PlaybookLock => ({
  schema: "playbook-lock/1", batchId: "b", batchHash: "bh", featureLibrary: "f", stateRulesVersion: "fixed-v1", playbooks,
  confirmedBy: "tester", confirmedOn: "2025-01-01",
});
const LOCK = lockWith([{ playbookId: compiled.playbookId, playbookHash: compiled.playbookHash }]);
const port = (workDir: string, lock: PlaybookLock | null = LOCK, forwardSealedMinDays = 5) =>
  storeReplayEvidence({ store, ruler, lock: lock as PlaybookLock, workDir, labeler, forwardSealedMinDays });
const tmp = () => mkdtempSync(join(tmpdir(), "g1-evidence-"));

test("Review Focus 5: a second sealed read for the same proposal throws", () => {
  const p = proposal(), workDir = tmp();
  const records = [rec({ type: "SealedAccessed", payload: { proposalId: p.proposalId, scope: p.scope, roles: ["SEALED"], ranges: [], date: "2025-11-03" } })];
  assert.throws(() => port(workDir).activationEvidence(p, compiled, records, 1), SealedReuseError);
  assert.deepEqual(readdirSync(workDir), []);
  // Another proposal's access does not block this one.
  const other = [rec({ type: "SealedAccessed", payload: { proposalId: "p-other", scope: p.scope, roles: ["SEALED"], ranges: [], date: "2025-11-03" } })];
  assert.doesNotThrow(() => port(tmp()).activationEvidence(p, compiled, other, 1));
});

test("the store port replays VAL and SEALED with the lock and never without it", () => {
  const p = proposal(), workDir = tmp();
  const ev = port(workDir).activationEvidence(p, compiled, [], 3);
  const dir = join(workDir, "g1", p.proposalId);
  assert.deepEqual(ev.ledgers.map((l) => basename(l)).sort(), ["sealed-base.jsonl", "val-base.jsonl", "val-conservative.jsonl"]);
  assert.ok(ev.ledgers.every((l) => existsSync(l) && l.startsWith(dir)));
  assert.deepEqual(readdirSync(dir).sort(), ["evidence.json", "sealed-base.jsonl", "val-base.jsonl", "val-conservative.jsonl"]);

  // Validation decision days: the day after each signal day from the first VAL day to maxHoldDays before the last.
  const valSignalDays = VAL.slice(0, VAL.length - ruler.maxHoldDays);
  const valDecision = valSignalDays.map((t) => store.nextTradingDay(t));
  assert.deepEqual(ev.input.val.challenger.map((d) => d.date), valDecision);
  assert.deepEqual(ev.input.val.incumbent, valDecision.map((date) => ({ date, score: 0, complete: true })));
  assert.deepEqual(ev.input.valConservative.challenger.map((d) => d.date), valDecision);
  assert.ok(ev.input.val.challenger.some((d) => d.score !== null && d.score !== 0), "the playbook trades in VAL");
  // Conservative slippage never beats base on the same day.
  ev.input.val.challenger.forEach((d, i) => {
    const c = ev.input.valConservative.challenger[i]!;
    if (d.score !== null && c.score !== null) assert.ok(c.score <= d.score + 1e-15);
  });
  assert.equal(ev.input.valCounts.days, valDecision.length);
  assert.ok(ev.input.valCounts.signals > 0 && ev.input.valCounts.filled + ev.input.valCounts.unfillable <= ev.input.valCounts.signals);
  assert.equal(ev.input.trialIndex, 3);

  // Sealed: one historical pair over SEALED decision days; no forward days in the ledger.
  const sealedDecision = SEALED.slice(0, SEALED.length - ruler.maxHoldDays).map((t) => store.nextTradingDay(t));
  assert.equal(ev.input.sealed.length, 1);
  assert.deepEqual(ev.input.sealed[0]!.challenger.map((d) => d.date), sealedDecision);
  assert.deepEqual(ev.sealedAccess, {
    proposalId: p.proposalId, scope: p.scope, roles: ["SEALED"], ranges: [[SEALED[0]!, SEALED.at(-1)!]], date: store.lastDate,
  });
  validateEvent({ type: "SealedAccessed", payload: ev.sealedAccess });

  // byState groups validation days by the signal day's label; neighbors are minBoards 0 and 2.
  assert.deepEqual(ev.input.byState.map((s) => s.state), ["EXPANSION", "REPAIR"]);
  for (const s of ev.input.byState) {
    for (const d of s.challenger) assert.equal(labeler.label(store.prevTradingDay(d.date)!).state, s.state);
  }
  assert.equal(ev.input.byState.reduce((n, s) => n + s.challenger.length, 0), valDecision.length);
  assert.equal(ev.input.neighborMeans.length, 2);
  assert.ok(ev.input.neighborMeans.every((m) => Number.isFinite(m)));
  assert.deepEqual(ev.input.screens.pass, true);

  // Without the playbook in the lock: refused, nothing written.
  const empty = tmp();
  assert.throws(() => port(empty, lockWith([{ playbookId: "other", playbookHash: "h" }])).activationEvidence(proposal("2025-11-04"), compiled, [], 1),
    UnfrozenPlaybooksError);
  assert.throws(() => port(empty, null).activationEvidence(proposal("2025-11-04"), compiled, [], 1), UnfrozenPlaybooksError);
  assert.deepEqual(readdirSync(empty), []);
});

test("forward sealed days before registration join as a second sealed pair once there are enough", () => {
  const p = proposal("2025-11-03");
  const fwd = FWD_SEALED.filter((d) => d < p.submittedOn).slice(0, 5);
  assert.equal(fwd.length, 5);
  const late = FWD_SEALED.find((d) => d >= p.submittedOn)!;
  const pub = CALENDAR.find((d) => d > "2025-06-30" && split.roleOf(d) === "FORWARD_PUBLIC")!;
  const day = (decisionDate: IsoDate, playbookHash = compiled.playbookHash, profile: "base" | "conservative" = "base"): LedgerRecord => rec({
    type: "PlaybookDayScored",
    payload: { playbookId: compiled.playbookId, playbookHash, decisionDate, profile, status: "SCORED", score: 0.01, selected: [] },
  });
  const records = [...fwd.map((d) => day(d)), day(late), day(pub), day(fwd[0]!, "other-hash"), day(fwd[1]!, compiled.playbookHash, "conservative")];

  const ev = port(tmp()).activationEvidence(p, compiled, records, 1);
  assert.equal(ev.input.sealed.length, 2);
  assert.deepEqual(ev.input.sealed[1]!.challenger, fwd.map((date) => ({ date, score: 0.01, complete: true })));
  assert.deepEqual(ev.input.sealed[1]!.incumbent, fwd.map((date) => ({ date, score: 0, complete: true })));
  assert.deepEqual(ev.sealedAccess.roles, ["SEALED", "FORWARD_SEALED"]);
  assert.deepEqual(ev.sealedAccess.ranges[1], [fwd[0], fwd[4]]);

  const fewer = port(tmp(), LOCK, 6).activationEvidence(p, compiled, records, 1);
  assert.equal(fewer.input.sealed.length, 1);
  assert.deepEqual(fewer.sealedAccess.roles, ["SEALED"]);
});

test("neighbors perturb integers by one and reals by ten percent", () => {
  const n = neighborDefs(def({ minBoards: 2, drop: -0.05 }));
  assert.equal(n.length, 4);
  const values = n.map((d) => d.params);
  const ints = values.filter((v) => v.drop === -0.05).map((v) => v.minBoards).sort();
  assert.deepEqual(ints, [1, 3]);
  const reals = values.filter((v) => v.minBoards === 2).map((v) => v.drop!).sort((a, b) => a - b);
  assert.equal(reals.length, 2);
  assert.ok(Math.abs(reals[0]! - -0.055) < 1e-15);
  assert.ok(Math.abs(reals[1]! - -0.045) < 1e-15);
  // Only params change.
  for (const d of n) assert.deepEqual({ ...d, params: {} }, { ...def(), params: {} });
});

test("fix 1 (I5): sealed data is read once — a later call returns the archive and replays nothing", () => {
  const p = proposal(), workDir = tmp();
  const ev = port(workDir).activationEvidence(p, compiled, [], 1);
  assert.deepEqual(Object.keys(ev.heads).sort(), ["sealed-base.jsonl", "val-base.jsonl", "val-conservative.jsonl"]);
  const dir = join(workDir, "g1", p.proposalId);
  const files = readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f), "utf8")]);
  // A retry (crash before the segment commit) or a recomputation: the store is never opened, nothing is rewritten.
  const again = storeReplayEvidence({ ruler, lock: LOCK, workDir, forwardSealedMinDays: 5, load: () => { throw new Error("replayed"); } })
    .activationEvidence(p, compiled, [], 1);
  assert.deepEqual(again, ev);
  assert.deepEqual(readG1Archive(workDir, p.proposalId), ev);
  assert.deepEqual(readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f), "utf8")]), files);
  // An archived replay ledger that changed is refused.
  const ledger = join(dir, "sealed-base.jsonl");
  const lines = readFileSync(ledger, "utf8").split("\n").filter((l) => l !== "");
  assert.ok(lines.length > 1);
  writeFileSync(ledger, lines.slice(0, -1).join("\n") + "\n");
  assert.throws(() => readG1Archive(workDir, p.proposalId), G1ArchiveError);
});

test("fix 1 (C1): a store that does not reach back over VAL and SEALED is refused before any replay", () => {
  const late = scenario([...path(A, 5, 1), ...path(B, 7, 3)].filter((b) => b.date >= "2025-05-01"), { securities: [sec(A), sec(B)], days: CALENDAR });
  const workDir = tmp();
  assert.throws(() => storeReplayEvidence({ store: late, ruler, lock: LOCK, workDir, labeler, forwardSealedMinDays: 5 }).activationEvidence(proposal(), compiled, [], 1),
    StoreCoverageError);
  assert.deepEqual(readdirSync(workDir), []);
});

test("final review C2: a replay is staged and renamed into place with evidence.json; no partial archive is ever visible", () => {
  const p = proposal(), workDir = tmp();
  port(workDir).activationEvidence(p, compiled, [], 1);
  assert.deepEqual(readdirSync(join(workDir, "g1")), [p.proposalId], "no staging directory is left behind");
});

test("final review C2: a crash between replay ledgers (staged or pre-fix layout) fails closed as REPLAY_INTERRUPTED without a second sealed read", () => {
  const p = proposal(), done = tmp();
  port(done).activationEvidence(p, compiled, [], 1);
  const ledger = readFileSync(join(done, "g1", p.proposalId, "val-base.jsonl"), "utf8");
  for (const leftover of [`${p.proposalId}.staging`, p.proposalId]) {
    // The process died after val-base.jsonl was committed, before the next ledger and evidence.json.
    const workDir = tmp();
    mkdirSync(join(workDir, "g1", leftover), { recursive: true });
    writeFileSync(join(workDir, "g1", leftover, "val-base.jsonl"), ledger);
    const noReplay = storeReplayEvidence({ ruler, lock: LOCK, workDir, forwardSealedMinDays: 5, load: () => { throw new Error("replayed SEALED again"); } });
    assert.throws(() => noReplay.activationEvidence(p, compiled, [], 1), (e: unknown) => e instanceof G1EvidenceFailure && e.code === "REPLAY_INTERRUPTED");
    // The outcome is archived: every later call (a rerun, verify's archive read) gets the same failure, still without a replay.
    assert.throws(() => readG1Archive(workDir, p.proposalId), (e: unknown) => e instanceof G1EvidenceFailure && e.code === "REPLAY_INTERRUPTED");
    assert.throws(() => noReplay.activationEvidence(p, compiled, [], 1), (e: unknown) => e instanceof G1EvidenceFailure && e.code === "REPLAY_INTERRUPTED");
    assert.deepEqual(readdirSync(join(workDir, "g1")), [p.proposalId]);
    assert.ok(existsSync(join(workDir, "g1", p.proposalId, "val-base.jsonl")), "the partial ledger is kept as the record of the read");
  }
});

test("final review C1: a replay that throws a data error is archived as EVIDENCE_ERROR; a forged failure marker is an archive error", () => {
  const p = proposal(), workDir = tmp();
  const bad: StateLabeler = { ruleVersion: labeler.ruleVersion, label: () => { throw new TypeError("Cannot read properties of undefined (reading 'state')"); } };
  const throwing = storeReplayEvidence({ store, ruler, lock: LOCK, workDir, labeler: bad, forwardSealedMinDays: 5 });
  assert.throws(() => throwing.activationEvidence(p, compiled, [], 1), (e: unknown) => e instanceof G1EvidenceFailure && e.code === "EVIDENCE_ERROR");
  assert.throws(() => readG1Archive(workDir, p.proposalId), (e: unknown) => e instanceof G1EvidenceFailure && e.code === "EVIDENCE_ERROR");
  writeFileSync(join(workDir, "g1", p.proposalId, "failure.json"), JSON.stringify({ proposalId: p.proposalId, code: "PASS" }));
  assert.throws(() => readG1Archive(workDir, p.proposalId), G1ArchiveError);
  writeFileSync(join(workDir, "g1", p.proposalId, "failure.json"), "{not json");
  assert.throws(() => readG1Archive(workDir, p.proposalId), G1ArchiveError);
});
