import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson } from "#data/hash.ts";
import { screenAbsolute } from "#evaluation/screens.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { LedgerWriter, readSegments, segmentPath } from "#ledger/ledger.ts";
import type { HiddenReplayGranted, LedgerEvent, LedgerRecord, Outcome, PlaybookDayScore, Proposal, ProposalDraft, Signal } from "#ledger/types.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { REFERENCE_ARM_ID } from "#replay/arms.ts";
import { ADAPTIVE_ARM_ID, INCUMBENT_ARM_ID, STATIC_ARM_ID } from "#evolution/allocation-layer.ts";
import { addendumHash, requireLiveConfig, testEvolutionConfig, TestConfigError } from "#evolution/config.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { manualFreeze } from "#evolution/monitor-wiring.ts";
import { buildInstruction, instructionHash } from "#evolution/execution-port.ts";
import { foldVersions, genesisVersion, promoteScope } from "#evolution/versions.ts";
import { foldInFlight } from "#evolution/gates.ts";
import { G1ArchiveError, G1EvidenceFailure, grantFor } from "#evolution/replay-evidence.ts";
import type { G1Evidence, ReplayEvidencePort } from "#evolution/replay-evidence.ts";
import { HUMAN_PROPOSAL, devLedgerHead, genesisEvents, promotedDefinition, stepDay, StepDayError } from "#evolution/step-day.ts";
import { AGENT_SNAPSHOT_DIR, agentPhaseNeeded, stepAgentPhase } from "#evolution/agent-phase.ts";
import type { AgentPhasePorts } from "#evolution/agent-phase.ts";
import { SHADOW_EXECUTION } from "#evolution/execution-port.ts";
import { challengerArmId } from "#evolution/challenger-arms.ts";
import { activationProposal, buildProposal } from "#evolution/proposals.ts";
import { foldDefinitions } from "#evolution/definitions.ts";
import { pinStore } from "#evolution/runner-ports.ts";
import { storeFactsSource } from "#evolution/facts.ts";
import { createStateLabeler } from "#features/state-labeler.ts";
import { storeFromBars } from "#data/store.ts";
import { sec } from "../../data/test/helpers.ts";
import type { Ports } from "#evolution/step-day.ts";
import { encodeSegment, verifyEvolution } from "#evolution/verify.ts";
import { BATCH, CALENDAR, FORWARD, GENESIS, NO_REPLAY, ROWS, SECS, appendTo, makePorts, revisedConfig, storeUpTo } from "./runner-fixture.ts";
import { chainOf, rulerArchivePath } from "#evolution/revision.ts";
import { MONITOR_HISTORICAL_TRIGGER } from "#evolution/monitor-wiring.ts";

const reg = buildRegistry(BATCH);
const lock = makeLock(reg, stateRulesVersion(STATE_RULES_V1), "t", GENESIS);
const CONFIG = testEvolutionConfig();

const tmp = mkdtempSync(join(tmpdir(), "stepday-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
let dirs = 0;

function genesis(config: EvolutionConfig = CONFIG, devHead = "none"): LedgerEvent[] {
  return genesisEvents({
    registry: reg, lock, config, effectiveDate: GENESIS, stateRuleVersion: stateRulesVersion(STATE_RULES_V1),
    datasetHash: pinStore(storeUpTo(GENESIS), GENESIS).datasetHash, devLedgerHead: devHead,
  });
}

function writeSegment(dir: string, date: IsoDate, events: readonly LedgerEvent[], after: readonly LedgerRecord[]): LedgerRecord[] {
  mkdirSync(dir, { recursive: true });
  const last = after[after.length - 1];
  const w = LedgerWriter.create(segmentPath(dir, date), last === undefined ? undefined : { prevHash: last.hash, firstSeq: last.seq + 1 });
  const out = events.map((e) => w.append(e));
  w.commit();
  return out;
}

/** Genesis plus a runner segment for each of `days`, written to a fresh directory. */
function run(days: readonly IsoDate[], config: EvolutionConfig = CONFIG, over: (D: IsoDate) => Partial<Ports> = () => ({}),
  gen: LedgerEvent[] = genesis(config)): { dir: string; records: LedgerRecord[]; segments: Map<IsoDate, LedgerRecord[]> } {
  const dir = join(tmp, `run-${dirs++}`);
  const records = writeSegment(dir, GENESIS, gen, []);
  const segments = new Map<IsoDate, LedgerRecord[]>();
  for (const D of days) {
    const seg = writeSegment(dir, D, stepDay(records, D, config, makePorts(config, D, over(D))), records);
    records.push(...seg);
    segments.set(D, seg);
  }
  return { dir, records, segments };
}

const main = run(FORWARD);

test("Review Focus 3: replaying stepDay from genesis reproduces every segment byte for byte", () => {
  assert.deepEqual(readSegments(main.dir).records, main.records);
  assert.deepEqual(verifyEvolution(main.dir, CONFIG, (D) => makePorts(CONFIG, D)), { ok: true, firstMismatch: null, reason: null });

  // Tamper with one allocation table and re-chain that segment so the file itself is internally consistent.
  const D = FORWARD[10]!;
  const path = segmentPath(main.dir, D);
  const original = readFileSync(path, "utf8");
  try {
    const recs = original.slice(0, -1).split("\n").map((l) => JSON.parse(l) as LedgerRecord);
    const events = recs.map((r): LedgerEvent => {
      if (r.type !== "AllocationFrozen") return { type: r.type, payload: r.payload } as LedgerEvent;
      return { type: "AllocationFrozen", payload: { ...r.payload, adaptive: { on: {}, shares: { "R05-D-a": { UNKNOWN: 0.1 } } } } };
    });
    writeFileSync(path, encodeSegment(events, recs[0]!.prevHash, recs[0]!.seq).text);
    assert.deepEqual(verifyEvolution(main.dir, CONFIG, (d) => makePorts(CONFIG, d)), { ok: false, firstMismatch: D, reason: "LOGIC" });
  } finally {
    writeFileSync(path, original);
  }
});

test("an allocation table is frozen every day, even with no active playbook", () => {
  assert.equal(main.segments.size, 30);
  for (const [D, seg] of main.segments) {
    const frozen = seg.flatMap((r) => (r.type === "AllocationFrozen" ? [r.payload] : []));
    assert.equal(frozen.length, 1, D);
    assert.equal(frozen[0]!.effectiveDate, storeUpTo(D).nextTradingDay(D));
    assert.deepEqual(frozen[0]!.applied, { on: {}, shares: {} });
    assert.equal(frozen[0]!.mode, "ADAPTIVE");
    assert.equal(frozen[0]!.basis.segment, D);
  }
});

test("the event order inside a segment is fixed", () => {
  const rank: Record<string, number> = {
    SegmentStarted: 0, MarketStateLabeled: 1, SignalEmitted: 2, SignalRejected: 3, OutcomeSettled: 4, PlaybookDayScored: 5, ArmDayScored: 6,
    MonitorChecked: 7, AllocationFrozen: 9, ExecutionRef: 10,
  };
  const seen = new Set<string>();
  for (const [D, seg] of main.segments) {
    const types = seg.map((r) => r.type);
    assert.equal(types[0], "SegmentStarted", D);
    assert.equal(types.at(-1), "ExecutionRef", D);
    assert.equal(types.filter((t) => t === "MonitorChecked").length, 8, D);
    const lastMonitor = types.lastIndexOf("MonitorChecked"), firstGate = types.indexOf("GateVerdict");
    assert.ok(firstGate === -1 || lastMonitor < firstGate, D);
    const ranks = types.map((t) => rank[t]).filter((x): x is number => x !== undefined);
    assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), `${D}: ${types.join(",")}`);
    for (const t of types) seen.add(t);
  }
  // The world is rich enough that every fact type occurs.
  for (const t of ["SignalEmitted", "OutcomeSettled", "PlaybookDayScored", "ArmDayScored"]) assert.ok(seen.has(t), t);
  const arms = new Set(main.records.flatMap((r) => (r.type === "ArmDayScored" ? [r.payload.armId] : [])));
  assert.deepEqual([...arms].sort(), ["arm:adaptive", "arm:cash", "arm:incumbent", "arm:literal", "arm:reference-pool", "arm:static"]);
  // Each arm day is written once.
  const keys = main.records.flatMap((r) => (r.type === "ArmDayScored" ? [`${r.payload.armId}|${r.payload.decisionDate}`] : []));
  assert.equal(keys.length, new Set(keys).size);
});

test("the genesis segment registers every playbook as shadow, the definitions and all arms", () => {
  const types = main.records.filter((r) => r.seq <= genesis().length).map((r) => r.type);
  assert.equal(types[0], "SegmentStarted");
  assert.equal(types.filter((t) => t === "PlaybookRegistered").length, 2);
  assert.equal(types.filter((t) => t === "DefinitionStored").length, 4);
  assert.equal(types.filter((t) => t === "ArmRegistered").length, 6);
  assert.equal(types[1], "Notice", "the development ledger is pinned right after SegmentStarted");
  const v = main.records.find((r) => r.type === "VersionRegistered");
  assert.ok(v?.type === "VersionRegistered");
  assert.equal(v.payload.reason, "GENESIS");
  assert.deepEqual(Object.values(v.payload.scopes).flatMap((s) => (s.kind === "playbook" ? [s.status] : [])), ["shadow", "shadow"]);
  assert.deepEqual(v.payload.scopes.agent, { kind: "agent", configHash: null });
});

test("stepDay refuses a day that is not after the last segment (same-date idempotency is the runner's)", () => {
  assert.throws(() => stepDay(main.records, FORWARD.at(-1)!, CONFIG, makePorts(CONFIG, FORWARD.at(-1)!)), StepDayError);
  assert.throws(() => stepDay(main.records, FORWARD[3]!, CONFIG, makePorts(CONFIG, FORWARD[3]!)), StepDayError);
});

test("carry: the first runner day owes no zero day score for the genesis day (prevEmitting)", () => {
  const scoredFor = (D: IsoDate) => main.records.filter((r) => r.type === "PlaybookDayScored" && r.payload.decisionDate === D);
  assert.equal(scoredFor(FORWARD[0]!).length, 0);
  // Every later decision day is owed a score by both emitting playbooks (zero when they had no signal).
  for (const D of FORWARD.slice(1, 20)) assert.equal(scoredFor(D).length, 2, D);
});

test("carry: arm day scores carry the configured profile, dynamic arms included", () => {
  const cons = testEvolutionConfig({ profile: "conservative" });
  const r = run(FORWARD.slice(0, 4), cons);
  const arms = r.records.flatMap((x) => (x.type === "ArmDayScored" ? [x.payload] : []));
  assert.ok(arms.some((a) => a.armId === INCUMBENT_ARM_ID) && arms.some((a) => a.armId === ADAPTIVE_ARM_ID) && arms.some((a) => a.armId === STATIC_ARM_ID));
  assert.ok(arms.every((a) => a.profile === "conservative"));
});

test("fix 1 (I3): no reference-pool day at or before the genesis is written, even when the facts offer them", () => {
  const refs = (rs: readonly LedgerRecord[]) => rs.flatMap((r) => (r.type === "ArmDayScored" && r.payload.armId === REFERENCE_ARM_ID ? [r.payload.decisionDate] : []));
  assert.ok(refs(main.records).length >= 20);
  assert.ok(refs(main.records).every((d) => d > GENESIS));
  // Facts without the clamp (the store holds ten days before the genesis): stepDay still writes none of them.
  const unclamped = (D: IsoDate): Partial<Ports> => {
    const store = pinStore(storeUpTo(D), D);
    return { facts: storeFactsSource({ store, ruler: CONFIG.ruler, rulerHash: CONFIG.rulerHash, profile: "base", labeler: createStateLabeler(store), env: "shadow" }) };
  };
  assert.ok(storeFactsSource({
    store: pinStore(storeUpTo(FORWARD[0]!), FORWARD[0]!), ruler: CONFIG.ruler, rulerHash: CONFIG.rulerHash, profile: "base",
    labeler: createStateLabeler(storeUpTo(FORWARD[0]!)), env: "shadow",
  }).factsFor(FORWARD[0]!, [], { signals: [], outcomes: new Map(), scoredDays: new Set() }, []).referenceDays.some((d) => d.decisionDate <= GENESIS),
  "the unclamped facts do offer pre-genesis days");
  const r = run(FORWARD.slice(0, 3), CONFIG, unclamped);
  assert.deepEqual(refs(r.records), refs(FORWARD.slice(0, 3).flatMap((d) => main.segments.get(d)!)));
});

test("carry: reference-pool days are written only when the reference arm is registered", () => {
  assert.ok(main.records.some((r) => r.type === "ArmDayScored" && r.payload.armId === REFERENCE_ARM_ID));
  const gen = genesis().filter((e) => !(e.type === "ArmRegistered" && e.payload.armId === REFERENCE_ARM_ID));
  const r = run(FORWARD.slice(0, 5), CONFIG, () => ({}), gen);
  assert.ok(!r.records.some((x) => x.type === "ArmDayScored" && x.payload.armId === REFERENCE_ARM_ID));
  assert.ok(r.records.some((x) => x.type === "ArmDayScored" && x.payload.armId === "arm:cash"));
});

test("carry: under an ALLOCATION freeze the table is frozen in mode FROZEN and keeps the last applied table", () => {
  const records = [...main.records.filter((r) => r.seq <= main.segments.get(FORWARD[1]!)!.at(-1)!.seq)];
  appendTo(records, [manualFreeze("ALLOCATION", true, "tester", FORWARD[1]!)]);
  const events = stepDay(records, FORWARD[2]!, CONFIG, makePorts(CONFIG, FORWARD[2]!));
  const frozen = events.flatMap((e) => (e.type === "AllocationFrozen" ? [e.payload] : []));
  assert.equal(frozen.length, 1);
  assert.equal(frozen[0]!.mode, "FROZEN");
  const last = records.findLast((r) => r.type === "AllocationFrozen");
  assert.ok(last?.type === "AllocationFrozen");
  assert.deepEqual(frozen[0]!.applied, last.payload.applied);
});

test("config mode marker: runners refuse a test config", () => {
  assert.throws(() => requireLiveConfig(CONFIG), TestConfigError);
  assert.equal(requireLiveConfig({ ...CONFIG, mode: "live" }).mode, "live");
});

// --- Proposals: a development ledger with 30 visible FILLED results of R05-D-a makes the weekly scan propose it. ---

const hashA = reg.entries[0]!.compiled!.playbookHash;
const fake = (event: LedgerEvent, k: number): LedgerRecord => ({ ...event, seq: k + 1, prevHash: "0".repeat(64), hash: `dev-${k}` } as LedgerRecord);
const DEV_LEDGER: LedgerRecord[] = (() => {
  const out: LedgerEvent[] = [];
  const devDays = ["2025-03-03", "2025-03-04", "2025-03-05", "2025-03-06", "2025-03-07", "2025-03-10", "2025-03-11", "2025-03-12", "2025-03-13",
    "2025-03-14", "2025-03-17", "2025-03-18", "2025-03-19", "2025-03-20", "2025-03-21"];
  devDays.forEach((d, i) => {
    const selected: string[] = [];
    for (const code of ["sh600001", "sh600002"]) {
      const signalId = `dev-${d}-${code}`;
      selected.push(signalId);
      const s: Signal = {
        signalId, playbookId: "R05-D-a", playbookHash: hashA, code, signalDate: d, decisionDate: devDays[i + 1] ?? "2025-03-24", priority: 1,
        entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
        state: { state: "UNKNOWN", ruleVersion: "none" }, snapshotId: "dev", env: "replay",
      };
      const r = code === "sh600001" ? 0.05 : -0.01;
      const o: Outcome = {
        signalId, rulerHash: CONFIG.rulerHash /* §8.7 N3: DEV of the r1 in force */, profile: "base", status: "FILLED", fillModel: "D_OPEN_APPROX", entry: null, exit: null, blockedDays: 0,
        corporateActionFactor: 1, r, b: 0, a: r, tags: [], touchedDates: [d, d],
      };
      out.push({ type: "SignalEmitted", payload: s }, { type: "OutcomeSettled", payload: o });
    }
    const day: PlaybookDayScore = { playbookId: "R05-D-a", playbookHash: hashA, decisionDate: d, profile: "base", status: "SCORED", score: 0.02, selected };
    out.push({ type: "PlaybookDayScored", payload: day });
  });
  return out.map(fake);
})();

const DEV_HEAD = devLedgerHead(DEV_LEDGER);
const FRIDAY = "2027-01-22", MONDAY = "2027-01-25";
const toMonday = FORWARD.filter((d) => d <= MONDAY);

function evidence(date: IsoDate, trialIdx = 1): ReplayEvidencePort & { calls: number } {
  const port = {
    ...NO_REPLAY,
    calls: 0,
    activationEvidence(p: Parameters<ReplayEvidencePort["activationEvidence"]>[0], _def: unknown, _records: unknown, trialIndex: number): G1Evidence {
      port.calls++;
      assert.equal(trialIndex, trialIdx);
      const empty = { challenger: [], incumbent: [] };
      return {
        input: {
          val: empty, valConservative: empty, sealed: [], trialIndex, neighborMeans: [], byState: [],
          screens: screenAbsolute({ violations: 0, scores: [], exposure: { filled: 0, unfillable: 0, exitBlocked: 0 } }, CONFIG.ruler.stats.screens),
          valCounts: { days: 0, signals: 0, filled: 0, unfillable: 0 },
        },
        sealedAccess: { proposalId: p.proposalId, scope: p.scope, roles: ["SEALED"], ranges: [["2026-01-05", "2026-03-02"]], date },
        ledgers: [], heads: { "val-base.jsonl": "h-val", "sealed-base.jsonl": "h-sealed" },
      };
    },
  };
  return port;
}

test("carry: the weekly scan writes ProposalSubmitted before its G0 verdict; G1 writes SealedAccessed before its verdict", () => {
  const archive = new Map<string, G1Evidence>();
  const ports = (D: IsoDate): Partial<Ports> => {
    const stub = evidence(D);
    return {
      devLedger: DEV_LEDGER,
      replay: { ...NO_REPLAY, activationEvidence: (...a) => { const ev = stub.activationEvidence(...a); archive.set(a[0].proposalId, ev); return ev; } },
    };
  };
  const r = run(toMonday, CONFIG, ports, genesis(CONFIG, DEV_HEAD));
  const friday = r.segments.get(FRIDAY)!.map((x) => x.type);
  const submitted = friday.indexOf("ProposalSubmitted");
  assert.ok(submitted > friday.lastIndexOf("MonitorChecked"), "scan runs after the monitors");
  assert.equal(friday[submitted + 1], "GateVerdict");
  const g0 = r.segments.get(FRIDAY)!.find((x) => x.type === "GateVerdict");
  assert.ok(g0?.type === "GateVerdict");
  assert.deepEqual([g0.payload.gate, g0.payload.outcome], ["G0", "PASS"]);
  // No proposal on the other days of the week, and the G0 PASS is not taken to G1 the same day.
  for (const D of toMonday.filter((d) => d < FRIDAY)) assert.ok(!r.segments.get(D)!.some((x) => x.type === "ProposalSubmitted"));
  assert.ok(!friday.includes("SealedAccessed"));
  const monday = r.segments.get(MONDAY)!.map((x) => x.type);
  const sealed = monday.indexOf("SealedAccessed");
  assert.ok(sealed >= 0);
  assert.ok(!monday.includes("HiddenReplayGranted"), "an activation replays under the freeze lock, not a grant");
  assert.equal(monday[sealed + 1], "GateVerdict");
  const g1 = r.segments.get(MONDAY)![sealed + 1]!;
  assert.ok(g1.type === "GateVerdict");
  assert.deepEqual([g1.payload.gate, g1.payload.outcome, g1.payload.trialIndex], ["G1", "VETO", 1]);
  assert.ok(g1.payload.reasons.includes("SEALED_MISSING"));
  // The replay-ledger heads follow the verdict.
  const notice = r.segments.get(MONDAY)![sealed + 2]!;
  assert.ok(notice.type === "Notice" && notice.payload.code === "G1_EVIDENCE");
  assert.deepEqual((JSON.parse(notice.payload.text) as { heads: unknown }).heads, { "sealed-base.jsonl": "h-sealed", "val-base.jsonl": "h-val" });

  // Fix 1 (I5): verify reads the archived evidence and never calls the replay port.
  let replays = 0;
  const replayed = (): never => { replays++; throw new Error("sealed data replayed"); };
  const noReplay: ReplayEvidencePort = { activationEvidence: replayed, localEvidence: replayed, globalEvidence: replayed };
  const verifyPorts = (archived: boolean) => (D: IsoDate) =>
    makePorts(CONFIG, D, { devLedger: DEV_LEDGER, replay: noReplay, ...(archived ? { g1Archive: (id: string) => archive.get(id) ?? null } : {}) });
  assert.deepEqual(verifyEvolution(r.dir, CONFIG, verifyPorts(true)), { ok: true, firstMismatch: null, reason: null });
  assert.deepEqual(verifyEvolution(r.dir, CONFIG, verifyPorts(false)), { ok: false, firstMismatch: MONDAY, reason: "G1_ARCHIVE" });
  // An archive that differs from what was recorded is a logic mismatch.
  const changed = (D: IsoDate) => makePorts(CONFIG, D, {
    devLedger: DEV_LEDGER, replay: noReplay,
    g1Archive: (id) => { const ev = archive.get(id); return ev === undefined ? null : { ...ev, heads: { "val-base.jsonl": "other" } }; },
  });
  assert.deepEqual(verifyEvolution(r.dir, CONFIG, changed), { ok: false, firstMismatch: MONDAY, reason: "LOGIC" });
  // Final review I4: an archive whose replay ledgers no longer match (G1ArchiveError) is G1_ARCHIVE, not a crash.
  const corrupt = (D: IsoDate) => makePorts(CONFIG, D, { devLedger: DEV_LEDGER, replay: noReplay, g1Archive: () => { throw new G1ArchiveError("does not end at the recorded head"); } });
  assert.deepEqual(verifyEvolution(r.dir, CONFIG, corrupt), { ok: false, firstMismatch: MONDAY, reason: "G1_ARCHIVE" });
  assert.equal(replays, 0);
});

test("carry: a sealed access dated other than the G1 day is refused", () => {
  const ports = (D: IsoDate): Partial<Ports> => ({ devLedger: DEV_LEDGER, replay: evidence(D) });
  const r = run(toMonday.slice(0, -1), CONFIG, ports, genesis(CONFIG, DEV_HEAD));
  assert.throws(() => stepDay(r.records, MONDAY, CONFIG, makePorts(CONFIG, MONDAY, { devLedger: DEV_LEDGER, replay: evidence(FRIDAY) })), StepDayError);
});

test("carry: gate flags come from the freezes — neither a frozen slow loop nor paused gates run the scan", () => {
  const frozenFrom = (kind: "SLOW_LOOP" | "GATES") => {
    const dir = join(tmp, `frz-${dirs++}`);
    const records = writeSegment(dir, GENESIS, genesis(CONFIG, DEV_HEAD), []);
    appendTo(records, [manualFreeze(kind, true, "tester", GENESIS)]);
    for (const D of FORWARD.filter((d) => d <= FRIDAY)) appendTo(records, stepDay(records, D, CONFIG, makePorts(CONFIG, D, { devLedger: DEV_LEDGER })));
    return records;
  };
  const slow = frozenFrom("SLOW_LOOP");
  assert.ok(!slow.some((r) => r.type === "ProposalSubmitted" || r.type === "GateVerdict"));
  const gates = frozenFrom("GATES");
  assert.ok(!gates.some((r) => r.type === "ProposalSubmitted"), "no scan while gates are paused");
  // INCOMPLETE_RATE does not release a manual GATES freeze.
  assert.ok(gates.some((r) => r.type === "MonitorChecked" && r.payload.monitor === "INCOMPLETE_RATE"));
  assert.ok(!gates.some((r) => r.type === "EvolutionFrozen" && r.payload.on === false));
});

test("segments are canonical and the head of one is the prevHash of the next", () => {
  const segs = [...main.segments.values()];
  for (let i = 1; i < segs.length; i++) assert.equal(segs[i]![0]!.prevHash, segs[i - 1]!.at(-1)!.hash);
  const text = readFileSync(segmentPath(main.dir, FORWARD[0]!), "utf8");
  assert.equal(text, main.segments.get(FORWARD[0]!)!.map((r) => canonicalJson(r) + "\n").join(""));
});

test("carry: the budget instruction takes playbook hashes from the version, so an active playbook with a share is executed", () => {
  // Promote R05-D-a by hand (effective the next day) on top of the main run, with development priors that switch it on.
  // Up to Thursday; the promotion takes effect on Friday, so the weekly scan finds no shadow playbook with results.
  const upTo = FORWARD[2]!, D = FORWARD[3]!, E = FORWARD[4]!;
  const base = run(FORWARD.slice(0, 3), CONFIG, () => ({ devLedger: DEV_LEDGER }), genesis(CONFIG, DEV_HEAD));
  const records = base.records.filter((r) => r.seq <= base.segments.get(upTo)!.at(-1)!.seq);
  const cur = foldVersions(records).current();
  const scope = "playbook:R05-D-a", was = cur.scopes[scope]!;
  assert.ok(was.kind === "playbook");
  appendTo(records, [{ type: "VersionRegistered", payload: promoteScope(cur, scope, { ...was, status: "active" }, { proposalId: "p-hand", effectiveDate: D }) }]);
  const ports = (d: IsoDate) => makePorts(CONFIG, d, { devLedger: DEV_LEDGER });
  appendTo(records, stepDay(records, D, CONFIG, ports(D)));
  const events = stepDay(records, E, CONFIG, ports(E));
  const frozen = events.find((e) => e.type === "AllocationFrozen");
  assert.ok(frozen?.type === "AllocationFrozen");
  const share = Object.values(frozen.payload.applied.shares["R05-D-a"] ?? {}).some((x) => x > 0);
  assert.ok(share, "the active playbook has a positive applied share");
  const signals = events.flatMap((e) => (e.type === "SignalEmitted" ? [e.payload] : []));
  const label = events.find((e) => e.type === "MarketStateLabeled");
  assert.ok(label?.type === "MarketStateLabeled");
  const want = instructionHash(buildInstruction(frozen.payload, signals, CONFIG.ruler.slotsPerPlaybook, label.payload.state, new Map([["R05-D-a", hashA], ["R06-D-b", reg.entries[1]!.compiled!.playbookHash]])));
  const ref = events.at(-1);
  assert.ok(ref?.type === "ExecutionRef");
  assert.equal(ref.payload.instructionHash, want);
  assert.equal(ref.payload.receipt, `shadow:${want}`);
});

test("fix 1 (I2): the genesis pins the development ledger and every day refuses another one", () => {
  assert.throws(() => stepDay(main.records, "2027-03-02", CONFIG, makePorts(CONFIG, FORWARD.at(-1)!, { devLedger: DEV_LEDGER })), /development ledger/);
  const pinned = run(FORWARD.slice(0, 1), CONFIG, () => ({ devLedger: DEV_LEDGER }), genesis(CONFIG, DEV_HEAD));
  assert.throws(() => stepDay(pinned.records, FORWARD[1]!, CONFIG, makePorts(CONFIG, FORWARD[1]!)), StepDayError);
  assert.throws(() => stepDay(pinned.records, FORWARD[1]!, CONFIG, makePorts(CONFIG, FORWARD[1]!, { devLedger: DEV_LEDGER.slice(0, -1) })), StepDayError);
  assert.doesNotThrow(() => stepDay(pinned.records, FORWARD[1]!, CONFIG, makePorts(CONFIG, FORWARD[1]!, { devLedger: DEV_LEDGER })));
});

test("fix 1 (I1): verify reports a changed dataset as data drift before comparing the logic", () => {
  const D = FORWARD[7]!;
  const drift = (d: IsoDate) => (d === D ? { ...makePorts(CONFIG, d), datasetHash: "f".repeat(64) } : makePorts(CONFIG, d));
  assert.deepEqual(verifyEvolution(main.dir, CONFIG, drift), { ok: false, firstMismatch: D, reason: "DATA_DRIFT" });
  // The as-of hash ignores later calendar days and later listings; the plain datasetHash does not.
  const store = storeUpTo(D);
  const later = storeFromBars(ROWS.filter((r) => r.date <= D), [...SECS, sec("sh600999", "2027-06-01")], [...CALENDAR, "2028-01-03"]);
  assert.equal(later.datasetHashAsOf!(D), store.datasetHashAsOf!(D));
  assert.notEqual(later.datasetHash, store.datasetHash);
  const listedBefore = storeFromBars(ROWS.filter((r) => r.date <= D), [...SECS, sec("sh600999", "2027-01-04")], CALENDAR);
  assert.notEqual(listedBefore.datasetHashAsOf!(D), store.datasetHashAsOf!(D));
});

test("final review I2: every SegmentStarted binds r1-e4 and r1-e5; verify reports addendum drift distinctly", () => {
  for (const r of main.records) {
    if (r.type !== "SegmentStarted") continue;
    assert.deepEqual([r.payload.addendum4Hash, r.payload.addendum5Hash], [CONFIG.addendum4Hash, CONFIG.addendum5Hash]);
  }
  assert.deepEqual(verifyEvolution(main.dir, CONFIG, (d) => makePorts(CONFIG, d)), { ok: true, firstMismatch: null, reason: null });
  // A re-signed r1-e4 (another duplicate window) is ADDENDUM_DRIFT at the first runner day, not a LOGIC mismatch.
  const add4 = { ...CONFIG.addendum4, duplicateWindowDays: CONFIG.addendum4.duplicateWindowDays + 1 };
  const e4 = { ...CONFIG, addendum4: add4, addendum4Hash: addendumHash(add4) };
  assert.deepEqual(verifyEvolution(main.dir, e4, (d) => makePorts(e4, d)), { ok: false, firstMismatch: FORWARD[0], reason: "ADDENDUM_DRIFT" });
  // So is another signed r1-e5 ...
  const add5 = { ...CONFIG.addendum5!, archive: { minCleanSealedWeeks: 9, minReviewedSignals: 40 } };
  const e5 = { ...CONFIG, addendum5: add5, addendum5Hash: addendumHash(add5) };
  assert.equal(verifyEvolution(main.dir, e5, (d) => makePorts(e5, d)).reason, "ADDENDUM_DRIFT");
  // ... and r1-e5 removed after days were written under it.
  const none = { ...CONFIG, addendum5: null, addendum5Hash: null };
  assert.equal(verifyEvolution(main.dir, none, (d) => makePorts(none, d)).reason, "ADDENDUM_DRIFT");
  // Days written while r1-e5 was unsigned verify after it is signed: they are recomputed with addendum5 null.
  const before = run(FORWARD.slice(0, 3), none, () => ({}), genesis(none));
  assert.ok(before.records.filter((r) => r.type === "SegmentStarted").every((r) => r.type === "SegmentStarted" && r.payload.addendum5Hash === null));
  assert.deepEqual(verifyEvolution(before.dir, CONFIG, (d) => makePorts(CONFIG, d)), { ok: true, firstMismatch: null, reason: null });
});

test("fix 1 (I4): a G2 verdict from advanceGates sits after the monitors and before the allocation table", () => {
  const k = 4, at = FORWARD[k]!, next = FORWARD[k + 1]!;
  const records = main.records.filter((r) => r.seq <= main.segments.get(at)!.at(-1)!.seq);
  const p = activationProposal({
    scope: "playbook:R05-D-a", version: foldVersions(records).current(), submittedOn: at, source: "ACTIVATION_SCAN", // WITH_REPLAY: it has a G1
    basis: { ledgerRefs: [], tags: [], passages: [] }, stats: CONFIG.ruler.stats,
  });
  const verdict = (gate: "G0" | "G1"): LedgerEvent => ({
    type: "GateVerdict",
    payload: {
      proposalId: p.proposalId, gate, date: at, outcome: "PASS", reasons: [], stats: {}, alphaUsed: null, trialIndex: gate === "G1" ? 1 : null,
      prediction: gate === "G1" ? { mean: [0, 0.01], signalsPerDay: [0.5, 2], fillRate: [0.5, 1] } : null,
    },
  });
  appendTo(records, [{ type: "ProposalSubmitted", payload: { proposal: p } }, verdict("G0"), verdict("G1")]);
  const events = stepDay(records, next, CONFIG, makePorts(CONFIG, next));
  const types = events.map((e) => e.type);
  const g2 = events.findIndex((e) => e.type === "GateVerdict" && e.payload.gate === "G2");
  assert.ok(g2 >= 0, "advanceGates wrote a G2 verdict");
  assert.ok(types.lastIndexOf("MonitorChecked") < g2);
  assert.ok(g2 < types.indexOf("AllocationFrozen"));
});

// --- E4 Task 5: G1 routes each operator to its evidence; local and global replays are granted first. ---

type Call = { method: "activation" | "local" | "global"; p: Proposal; args: unknown[]; records: readonly LedgerRecord[]; grant: HiddenReplayGranted | null };

/** Records up to FORWARD[4] plus a proposal that passed G0 there; G1 runs on FORWARD[5]. */
function inG1(draft: Omit<ProposalDraft, "basis" | "hypothesis">): { records: LedgerRecord[]; p: Proposal; next: IsoDate } {
  const k = 4, at = FORWARD[k]!, next = FORWARD[k + 1]!;
  const records = main.records.filter((r) => r.seq <= main.segments.get(at)!.at(-1)!.seq);
  const p = buildProposal({ ...draft, hypothesis: { text: "h", direction: draft.operator === "ablate" ? "NONINFERIOR" : "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] } },
    { source: "LLM", submittedOn: at, version: foldVersions(records).current(), defs: foldDefinitions(records, CONFIG.ruler), ruler: CONFIG.ruler, stats: CONFIG.ruler.stats });
  appendTo(records, [{ type: "ProposalSubmitted", payload: { proposal: p } }, {
    type: "GateVerdict", payload: { proposalId: p.proposalId, gate: "G0", date: at, outcome: "PASS", reasons: [], stats: {}, alphaUsed: null, trialIndex: null, prediction: null },
  }]);
  return { records, p, next };
}

/** A port that records every call and returns `pair` (30 equal days unless given) as validation and sealed evidence. */
function recording(date: IsoDate, calls: Call[], pair = (() => {
  const days = FORWARD.slice(0, 30).map((d, k) => ({ date: d, score: (k % 3) * 0.01 - 0.01, complete: true }));
  return { challenger: days, incumbent: days };
})()): ReplayEvidencePort {
  const ev = (p: Proposal, trialIndex: number): G1Evidence => ({
    input: {
      val: pair, valConservative: pair, sealed: [pair], trialIndex, neighborMeans: [], byState: [], screens: { pass: true },
      valCounts: { days: 30, signals: 30, filled: 27, unfillable: 3 },
    },
    sealedAccess: { proposalId: p.proposalId, scope: p.scope, roles: ["SEALED"], ranges: [["2026-01-05", "2026-03-02"]], date },
    ledgers: [], heads: { "val-base-new.jsonl": "h-new" },
  });
  return {
    activationEvidence: (p, def, records, t) => { calls.push({ method: "activation", p, args: [def], records: [...records], grant: null }); return ev(p, t); },
    localEvidence: (p, o, n, records, t, g) => { calls.push({ method: "local", p, args: [o, n], records: [...records], grant: g }); return ev(p, t); },
    globalEvidence: (p, v, _d, records, t, g) => { calls.push({ method: "global", p, args: [v], records: [...records], grant: g }); return ev(p, t); },
  };
}

/** The G1 block of a day's events must be HiddenReplayGranted, SealedAccessed, GateVerdict(G1), Notice(G1_EVIDENCE) in a row. */
function g1Block(events: readonly LedgerEvent[], p: Proposal): Extract<LedgerEvent, { type: "GateVerdict" }>["payload"] {
  const i = events.findIndex((e) => e.type === "HiddenReplayGranted");
  assert.ok(i >= 0, "a grant is written");
  assert.deepEqual(events.slice(i, i + 4).map((e) => e.type), ["HiddenReplayGranted", "SealedAccessed", "GateVerdict", "Notice"]);
  const v = events[i + 2]!, n = events[i + 3]!;
  assert.ok(v.type === "GateVerdict" && v.payload.gate === "G1" && v.payload.proposalId === p.proposalId);
  assert.ok(n.type === "Notice" && n.payload.code === "G1_EVIDENCE");
  return v.payload;
}

test("E4 T5: a local change is granted the old and new hashes, then replayed new against old; the day re-runs to the same events", () => {
  const { records, p, next } = inG1({ scope: "playbook:R05-D-a", operator: "exit_policy_patch", diff: { exit: { maxHoldDays: 1 } } });
  assert.ok(p.newDef.kind === "playbook" && p.newDef.playbookHash !== hashA);
  const calls: Call[] = [];
  const events = stepDay(records, next, CONFIG, makePorts(CONFIG, next, { replay: recording(next, calls) }));
  assert.deepEqual(calls.map((c) => c.method), ["local"]);
  const [oldDef, newDef] = calls[0]!.args as { playbookHash: string }[];
  assert.equal(oldDef!.playbookHash, hashA);
  assert.equal(newDef!.playbookHash, p.newDef.playbookHash);
  const want = grantFor(p, [hashA, p.newDef.playbookHash], next);
  assert.deepEqual(calls[0]!.grant, want);
  // The grant is on the ledger before the replay starts.
  const last = calls[0]!.records.at(-1)!;
  assert.ok(last.type === "HiddenReplayGranted");
  assert.deepEqual(last.payload, want);
  const grantEvent = events.find((e) => e.type === "HiddenReplayGranted");
  assert.deepEqual(grantEvent?.payload, want);
  const v = g1Block(events, p);
  assert.equal(v.trialIndex, 1);
  assert.equal(v.alphaUsed, CONFIG.ruler.stats.g1.alpha); // runG1, not the ablation verdict
  // Same-date idempotency: the same prior gives the same events.
  assert.deepEqual(stepDay(records, next, CONFIG, makePorts(CONFIG, next, { replay: recording(next, []) })), events);
});

test("E4 T5: a state_rule_patch goes to global evidence with the active hashes granted", () => {
  const { records, p, next } = inG1({ scope: "state_rules", operator: "state_rule_patch", diff: { rules: { confirmDays: 3 } } });
  const calls: Call[] = [];
  const events = stepDay(records, next, CONFIG, makePorts(CONFIG, next, { replay: recording(next, calls) }));
  assert.deepEqual(calls.map((c) => c.method), ["global"]);
  const version = foldVersions(records).current();
  assert.deepEqual(calls[0]!.args[0], version);
  const active = Object.values(version.scopes).flatMap((d) => (d.kind === "playbook" && d.status === "active" ? [d.playbookHash] : []));
  assert.deepEqual(calls[0]!.grant, grantFor(p, active, next));
  g1Block(events, p);
});

test("E4 T5: an ablate is replayed as a local change and judged by runG1Ablate (decision 4); a retire by runG1", () => {
  const ab = inG1({ scope: "playbook:R05-D-a", operator: "ablate", diff: { target: { kind: "playbook" } } });
  const calls: Call[] = [];
  const v = g1Block(stepDay(ab.records, ab.next, CONFIG, makePorts(CONFIG, ab.next, { replay: recording(ab.next, calls) })), ab.p);
  assert.deepEqual(calls.map((c) => c.method), ["local"]);
  const [o, n] = calls[0]!.args as { playbookHash: string }[];
  assert.deepEqual([o!.playbookHash, n!.playbookHash], [hashA, hashA]);
  assert.deepEqual(calls[0]!.grant!.playbookHashes, [hashA]);
  // Equal days: non-inferior, so PASS with a prediction; the alpha is the non-inferiority alpha.
  assert.deepEqual([v.outcome, v.reasons], ["PASS", []]);
  assert.equal(v.alphaUsed, CONFIG.ruler.stats.nonInferiority.alpha);
  assert.notEqual(v.prediction, null);

  const rt = inG1({ scope: "playbook:R05-D-a", operator: "playbook_retire", diff: {} });
  const calls2: Call[] = [];
  const v2 = g1Block(stepDay(rt.records, rt.next, CONFIG, makePorts(CONFIG, rt.next, { replay: recording(rt.next, calls2) })), rt.p);
  assert.deepEqual(calls2.map((c) => c.method), ["local"]);
  // runG1 on equal days: the validation difference is not significant.
  assert.deepEqual([v2.outcome, v2.alphaUsed], ["VETO", CONFIG.ruler.stats.g1.alpha]);
  assert.ok(v2.reasons.includes("VAL_NOT_SIGNIFICANT"));
});

test("E4 T5 fix 1 (Critical): an in-flight challenger emits but never enters the budget instruction", () => {
  // R05-D-a active from D (as in the instruction carry test). A challenger of it passed G0 on D; a GATES freeze keeps it
  // in G1 (PAUSED), so it keeps emitting. Every day's ExecutionRef must equal the run without the challenger.
  const upTo = FORWARD[2]!, D = FORWARD[3]!, days = FORWARD.slice(4, 7);
  const base = run(FORWARD.slice(0, 3), CONFIG, () => ({ devLedger: DEV_LEDGER }), genesis(CONFIG, DEV_HEAD));
  const plain = base.records.filter((r) => r.seq <= base.segments.get(upTo)!.at(-1)!.seq);
  const cur = foldVersions(plain).current();
  const scope = "playbook:R05-D-a", was = cur.scopes[scope]!;
  assert.ok(was.kind === "playbook");
  appendTo(plain, [{ type: "VersionRegistered", payload: promoteScope(cur, scope, { ...was, status: "active" }, { proposalId: "p-hand", effectiveDate: D }) }]);
  appendTo(plain, stepDay(plain, D, CONFIG, makePorts(CONFIG, D, { devLedger: DEV_LEDGER })));
  appendTo(plain, [manualFreeze("GATES", true, "tester", D)]);
  const p = buildProposal({ scope, operator: "exit_policy_patch", diff: { exit: { maxHoldDays: 1 } }, hypothesis: { text: "h", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] } },
    { source: "LLM", submittedOn: D, version: foldVersions(plain).current(), defs: foldDefinitions(plain, CONFIG.ruler), ruler: CONFIG.ruler, stats: CONFIG.ruler.stats });
  assert.ok(p.newDef.kind === "playbook");
  const challengerHash = p.newDef.playbookHash;
  const withC = [...plain];
  appendTo(withC, [{ type: "ProposalSubmitted", payload: { proposal: p } }, {
    type: "GateVerdict", payload: { proposalId: p.proposalId, gate: "G0", date: D, outcome: "PASS", reasons: [], stats: {}, alphaUsed: null, trialIndex: null, prediction: null },
  }]);
  const hashes = new Map([["R05-D-a", hashA], ["R06-D-b", reg.entries[1]!.compiled!.playbookHash]]);
  const signals = (es: readonly LedgerEvent[]) => es.flatMap((e) => (e.type === "SignalEmitted" ? [e.payload] : []));
  let emitted = false, executed = false;
  for (const E of days) {
    const a = stepDay(plain, E, CONFIG, makePorts(CONFIG, E, { devLedger: DEV_LEDGER }));
    const b = stepDay(withC, E, CONFIG, makePorts(CONFIG, E, { devLedger: DEV_LEDGER }));
    const ref = (es: readonly LedgerEvent[]) => es.find((e) => e.type === "ExecutionRef")!;
    assert.deepEqual(ref(b).payload, ref(a).payload, `instruction on ${E}`);
    const frozen = b.find((e) => e.type === "AllocationFrozen"), label = b.find((e) => e.type === "MarketStateLabeled");
    assert.ok(frozen?.type === "AllocationFrozen" && label?.type === "MarketStateLabeled");
    const all = buildInstruction(frozen.payload, signals(b), CONFIG.ruler.slotsPerPlaybook, label.payload.state, hashes);
    const incumbentOnly = buildInstruction(frozen.payload, signals(b).filter((s) => s.playbookHash !== challengerHash), CONFIG.ruler.slotsPerPlaybook, label.payload.state, hashes);
    assert.deepEqual(all, incumbentOnly);
    if (signals(b).some((s) => s.playbookHash === challengerHash)) emitted = true;
    if (all.entries.some((x) => x.playbookId === "R05-D-a")) executed = true;
    appendTo(plain, a);
    appendTo(withC, b);
  }
  assert.ok(emitted, "the challenger emitted on some day");
  assert.ok(executed, "the incumbent was executed on some day");
});

test("E4 T5 fix 1: a local change whose scope definition moved since its base version is vetoed BASE_MOVED, reading nothing", () => {
  const { records, p, next } = inG1({ scope: "playbook:R05-D-a", operator: "exit_policy_patch", diff: { exit: { maxHoldDays: 1 } } });
  const cur = foldVersions(records).current(), was = cur.scopes["playbook:R05-D-a"]!;
  assert.ok(was.kind === "playbook");
  // A version (effective later, so today's facts still use the old one) that replaced the playbook's definition.
  appendTo(records, [{ type: "VersionRegistered", payload: promoteScope(cur, "playbook:R05-D-a", { ...was, playbookHash: "moved" }, { proposalId: "p-other", effectiveDate: FORWARD[20]! }) }]);
  const calls: Call[] = [];
  const events = stepDay(records, next, CONFIG, makePorts(CONFIG, next, { replay: recording(next, calls) }));
  assert.equal(calls.length, 0);
  assert.ok(!events.some((e) => e.type === "HiddenReplayGranted" || e.type === "SealedAccessed"));
  const v = events.find((e) => e.type === "GateVerdict" && e.payload.gate === "G1");
  assert.ok(v?.type === "GateVerdict");
  assert.deepEqual([v.payload.proposalId, v.payload.outcome, v.payload.reasons], [p.proposalId, "VETO", ["BASE_MOVED"]]);
});

test("final review I1: after a local promotion arm:literal still scores the genesis definition, not the evolved hash in force", () => {
  const k = 4, at = FORWARD[k]!;
  const records = main.records.filter((r) => r.seq <= main.segments.get(at)!.at(-1)!.seq);
  const version = foldVersions(records).current(), defs = foldDefinitions(records, CONFIG.ruler);
  const p = buildProposal({ scope: "playbook:R05-D-a", operator: "exit_policy_patch", diff: { exit: { maxHoldDays: 1 } }, hypothesis: { text: "h", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] } },
    { source: "LLM", submittedOn: at, version, defs, ruler: CONFIG.ruler, stats: CONFIG.ruler.stats });
  assert.ok(p.newDef.kind === "playbook" && p.newDef.playbookHash !== hashA);
  const stored = promotedDefinition(p, foldVersions(records), defs, CONFIG.ruler)!;
  const promoted = promoteScope(version, "playbook:R05-D-a", p.newDef, { proposalId: p.proposalId, effectiveDate: FORWARD[k + 1]! });
  appendTo(records, [{ type: "DefinitionStored", payload: stored }, { type: "VersionRegistered", payload: promoted }]);
  for (const D of FORWARD.slice(k + 1, k + 12)) appendTo(records, stepDay(records, D, CONFIG, makePorts(CONFIG, D)));
  const dayScore = new Map(records.flatMap((r) => (r.type === "PlaybookDayScored" ? [[`${r.payload.playbookHash}|${r.payload.decisionDate}`, r.payload.score] as const] : [])));
  const literal = records.flatMap((r) => (r.type === "ArmDayScored" && r.payload.armId === "arm:literal" && r.payload.decisionDate > FORWARD[k + 2]! ? [r.payload] : []));
  const checked = literal.flatMap((a) => a.components.filter((c) => c.playbookId === "R05-D-a").map((c) => ({ D: a.decisionDate, score: c.score })));
  assert.ok(checked.length > 0, "the literal arm has R05-D-a components after the promotion");
  const newHash = p.newDef.playbookHash;
  let differs = 0;
  for (const { D, score } of checked) {
    assert.ok(dayScore.has(`${hashA}|${D}`), `the genesis definition still shadow-emits on ${D}`);
    assert.equal(score, dayScore.get(`${hashA}|${D}`), `literal on ${D} uses the genesis hash`);
    if (dayScore.has(`${newHash}|${D}`) && dayScore.get(`${newHash}|${D}`) !== dayScore.get(`${hashA}|${D}`)) differs += 1;
  }
  assert.ok(differs > 0, "on some day the evolved definition scores differently, so the test can tell them apart");
});

test("final review C1/C2: a proposal whose G1 evidence throws is vetoed with a whitelisted reason and a notice; the next 3 days run", () => {
  for (const thrown of [new TypeError("Cannot read properties of undefined (reading 'state')"), new G1EvidenceFailure("REPLAY_INTERRUPTED", "x")]) {
    const { records, p, next } = inG1({ scope: "playbook:R05-D-a", operator: "exit_policy_patch", diff: { exit: { maxHoldDays: 1 } } });
    const throwing: ReplayEvidencePort = { ...NO_REPLAY, localEvidence: () => { throw thrown; } };
    const events = stepDay(records, next, CONFIG, makePorts(CONFIG, next, { replay: throwing }));
    const want = thrown instanceof G1EvidenceFailure ? thrown.code : "EVIDENCE_ERROR";
    const i = events.findIndex((e) => e.type === "HiddenReplayGranted");
    assert.ok(i >= 0, "the grant is written before the replay");
    assert.deepEqual(events.slice(i, i + 3).map((e) => e.type), ["HiddenReplayGranted", "GateVerdict", "Notice"]);
    const v = events[i + 1]!, n = events[i + 2]!;
    assert.ok(v.type === "GateVerdict" && n.type === "Notice");
    assert.deepEqual([v.payload.proposalId, v.payload.gate, v.payload.outcome, v.payload.reasons, v.payload.trialIndex], [p.proposalId, "G1", "VETO", [want], 1]);
    assert.deepEqual([n.payload.code, n.payload.level, JSON.parse(n.payload.text)], ["EVIDENCE_FAILURE", "WARN", { proposalId: p.proposalId, gate: "G1", reason: want, error: thrown.name }]);
    assert.ok(!events.some((e) => e.type === "SealedAccessed"));
    // The same prior gives the same events (verify recomputes the verdict from the archived failure).
    assert.deepEqual(stepDay(records, next, CONFIG, makePorts(CONFIG, next, { replay: throwing })), events);
    appendTo(records, events);
    assert.equal(foldInFlight(records).find((f) => f.proposal.proposalId === p.proposalId)!.phase, "DONE");
    // The next three days run (the throwing port is never asked again).
    const k = FORWARD.indexOf(next);
    for (const D of FORWARD.slice(k + 1, k + 4)) appendTo(records, stepDay(records, D, CONFIG, makePorts(CONFIG, D, { replay: throwing })));
    assert.equal(records.filter((r) => r.type === "SegmentStarted").at(-1)!.payload.date, FORWARD[k + 3]);
  }
  // A ledger or wiring error stays loud.
  const { records, next } = inG1({ scope: "playbook:R05-D-a", operator: "exit_policy_patch", diff: { exit: { maxHoldDays: 1 } } });
  assert.throws(() => stepDay(records, next, CONFIG, makePorts(CONFIG, next, { replay: { ...NO_REPLAY, localEvidence: () => { throw new G1ArchiveError("corrupt"); } } })), G1ArchiveError);
});

test("E5 T9 (hold removed): an agent_patch that G0 passes enters G2, its days get an agent phase and a challenger arm, and verify passes", () => {
  // Genesis with R05-D-a active, so the development ledger gives the global testability a positive rate and G0 passes.
  const gen = genesis(CONFIG, DEV_HEAD).map((e): LedgerEvent => {
    if (e.type !== "VersionRegistered") return e;
    const scopes = structuredClone(e.payload.scopes), a = scopes["playbook:R05-D-a"]!;
    assert.ok(a.kind === "playbook");
    scopes["playbook:R05-D-a"] = { ...a, status: "active" };
    return { type: "VersionRegistered", payload: genesisVersion({ scopes, rulerHash: e.payload.rulerHash, riskPolicyVersion: e.payload.riskPolicyVersion, effectiveDate: e.payload.effectiveDate }) };
  });
  const ports = (d: IsoDate) => makePorts(CONFIG, d, { devLedger: DEV_LEDGER });
  const dir = join(tmp, `run-${dirs++}`);
  const records = writeSegment(dir, GENESIS, gen, []);
  const write = (path: string, events: readonly LedgerEvent[]): LedgerRecord[] => {
    const last = records.at(-1)!;
    const w = LedgerWriter.create(path, { prevHash: last.hash, firstSeq: last.seq + 1 });
    const out = events.map((e) => w.append(e));
    w.commit();
    records.push(...out);
    return out;
  };
  // The agent phase of every day that needs one: no recording exists, so the challenger is unavailable (never a crash).
  const snapshots = join(tmp, `ns-${dirs}`, AGENT_SNAPSHOT_DIR);
  const agentPorts = (D: IsoDate): AgentPhasePorts => ({
    store: pinStore(storeUpTo(D), D), agents: { lookup: () => null }, snapshotsDir: snapshots, execution: SHADOW_EXECUTION, nextTradingDay: (d) => storeUpTo(D).nextTradingDay(d)!,
  });
  const day = (D: IsoDate) => {
    const main = write(segmentPath(dir, D), stepDay(records, D, CONFIG, ports(D)));
    return agentPhaseNeeded(records, D) ? [...main, ...write(segmentPath(dir, D, "agent"), stepAgentPhase(records, D, CONFIG, agentPorts(D)))] : main;
  };
  const [d0, d1] = FORWARD as [IsoDate, IsoDate];
  day(d0);
  // A human agent_patch, written as `propose` writes it: a manual segment of the last runner day, judged at G0 the next day.
  const config = {
    schema: "agent-config/1", systemPrompt: "Review the given signals only.", sections: [{ id: "role", text: "Confirm or veto each signal." }],
    tools: ["read_review_batch", "read_playbook_specs", "submit_reviews"], requestedModel: "deepseek-flash", modelCutoff: null,
    reasoningEffort: "low", maxSteps: 4, maxToolCalls: 6,
  };
  const p = buildProposal({ scope: "agent", operator: "agent_patch", diff: { config }, hypothesis: { text: "a reviewer helps", direction: "UP", magnitude: null, states: [] },
    basis: { ledgerRefs: [], tags: [], passages: [] } }, { source: "HUMAN", submittedOn: d1, version: foldVersions(records).current(), defs: foldDefinitions(records, CONFIG.ruler), ruler: CONFIG.ruler, stats: CONFIG.ruler.stats });
  assert.equal(p.newDef.kind, "agent");
  write(segmentPath(dir, d0, { manual: 1 }), [
    { type: "Notice", payload: { date: d0, level: "INFO", code: HUMAN_PROPOSAL, text: canonicalJson({ by: "tester", proposalId: p.proposalId }) } },
    { type: "ProposalSubmitted", payload: { proposal: p } },
  ]);
  // At least three more days, through the weekly day (scans, weekly report).
  const later = FORWARD.filter((d) => d > d0 && d <= FRIDAY);
  assert.ok(later.length >= 3);
  const segs = later.map(day);
  assert.ok(segs.flat().some((r) => r.type === "WeeklyReportWritten"));
  const verdicts = segs.flat().flatMap((r) => (r.type === "GateVerdict" && r.payload.proposalId === p.proposalId ? [r.payload] : []));
  assert.deepEqual([verdicts[0]!.gate, verdicts[0]!.date, verdicts[0]!.outcome], ["G0", d1, "PASS"]);
  // NO_REPLAY (human): straight to G2, judged every later day; no hidden replay, no sealed read.
  assert.ok(verdicts.length > 1 && verdicts.slice(1).every((v) => v.gate === "G2"));
  assert.equal(foldInFlight(records).find((f) => f.proposal.proposalId === p.proposalId)?.phase, "G2");
  assert.ok(!segs.flat().some((r) => r.type === "SealedAccessed" || r.type === "HiddenReplayGranted"));
  // Every day from d1 on needs an agent phase: the agent segment archives the snapshot and writes the ExecutionRef.
  assert.ok(later.every((D) => readSegments(dir).segments.some((x) => x.path === segmentPath(dir, D, "agent"))));
  const unavailable = segs.flat().flatMap((r) => (r.type === "AgentUnavailable" ? [r.payload] : []));
  assert.ok(unavailable.length >= 1 && unavailable.every((u) => u.role === "CHALLENGER" && u.proposalId === p.proposalId));
  // Its arm is scored (INCOMPLETE: it never reviewed) and never feeds the live arms.
  const arm = segs.flat().flatMap((r) => (r.type === "ArmDayScored" && r.payload.armId === challengerArmId(p.proposalId) ? [r.payload] : []));
  assert.ok(arm.length >= 1 && arm.every((a) => a.status === "INCOMPLETE"));
  assert.deepEqual(verifyEvolution(dir, CONFIG, (D) => ports(D), (D) => ({ ...agentPorts(D), archive: undefined })), { ok: true, firstMismatch: null, reason: null });
});

test("§8.7 fix round 2: on a revision's effective day stepDay reports a historical monitor trigger and takes no action", () => {
  // R05-D-a active from FORWARD[2] with development priors that give it a share, so arm:incumbent carries its day scores.
  const records: LedgerRecord[] = [];
  appendTo(records, genesis(CONFIG, DEV_HEAD));
  appendTo(records, [manualFreeze("GATES", true, "tester", GENESIS)]); // no scan proposals: this test is about the monitors
  const ports = (c: EvolutionConfig, d: IsoDate, dev: LedgerRecord[] = DEV_LEDGER) => makePorts(c, d, { devLedger: dev });
  for (const D of FORWARD.slice(0, 2)) appendTo(records, stepDay(records, D, CONFIG, ports(CONFIG, D)));
  const cur = foldVersions(records).current(), scope = "playbook:R05-D-a", was = cur.scopes[scope]!;
  assert.ok(was.kind === "playbook");
  appendTo(records, [{ type: "VersionRegistered", payload: promoteScope(cur, scope, { ...was, status: "active" }, { proposalId: "p-hand", effectiveDate: FORWARD[2]! }) }]);
  const n = CONFIG.ruler.stats.monitor.minDays + 4;
  for (const D of FORWARD.slice(2, n)) appendTo(records, stepDay(records, D, CONFIG, ports(CONFIG, D)));
  assert.ok(records.some((r) => r.type === "ArmDayScored" && r.payload.armId === INCUMBENT_ARM_ID && (r.payload.score ?? 0) !== 0), "the incumbent carries scores");
  assert.ok(!records.some((r) => r.type === "MonitorChecked" && r.payload.monitor === "INCUMBENT_VS_CASH" && r.payload.status === "TRIGGERED"));
  // A revision to a ruler whose slippage makes every fill a loss, with the DEV ledger of its caliber.
  const BIG = revisedConfig(CONFIG, { slippageBps: { base: 200, conservative: 300, extreme: 400 } });
  const devBig = DEV_LEDGER.map((r) => (r.type === "OutcomeSettled" ? { ...r, payload: { ...r.payload, rulerHash: BIG.rulerHash } } : r)) as LedgerRecord[];
  const last = FORWARD[n - 1]!, E = FORWARD[n]!;
  appendTo(records, [{ type: "RulerRevised", payload: {
    date: last, from: chainOf(CONFIG), to: chainOf(BIG), signatureRef: rulerArchivePath(chainOf(BIG)), effectiveFrom: E, by: "tester", devLedgerHead: devLedgerHead(devBig),
  } }]);
  const events = stepDay(records, E, BIG, ports(BIG, E, devBig));
  const check = events.find((e) => e.type === "MonitorChecked" && e.payload.monitor === "INCUMBENT_VS_CASH");
  assert.notEqual((check!.payload as { status: string }).status, "TRIGGERED");
  const notes = events.flatMap((e) => (e.type === "Notice" && e.payload.code === MONITOR_HISTORICAL_TRIGGER ? [JSON.parse(e.payload.text) as { monitor: string; day: string }] : []));
  assert.ok(notes.length > 0, "the revision reveals a trigger on an earlier decision day");
  assert.ok(notes.some((x) => x.monitor === "INCUMBENT_VS_CASH") && notes.every((x) => x.day < E));
  assert.ok(!events.some((e) => e.type === "VersionRegistered" || e.type === "EvolutionFrozen"), "no automatic action follows");
  assert.ok(!events.some((e) => e.type === "MonitorChecked" && e.payload.status === "TRIGGERED"));
});
