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
import type { LedgerEvent, LedgerRecord, Outcome, PlaybookDayScore, Signal } from "#ledger/types.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { REFERENCE_ARM_ID } from "#replay/arms.ts";
import { ADAPTIVE_ARM_ID, INCUMBENT_ARM_ID, STATIC_ARM_ID } from "#evolution/allocation-layer.ts";
import { requireLiveConfig, testEvolutionConfig, TestConfigError } from "#evolution/config.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { manualFreeze } from "#evolution/monitor-wiring.ts";
import { buildInstruction, instructionHash } from "#evolution/execution-port.ts";
import { foldVersions, promoteScope } from "#evolution/versions.ts";
import type { G1Evidence, ReplayEvidencePort } from "#evolution/replay-evidence.ts";
import { genesisEvents, stepDay, StepDayError } from "#evolution/step-day.ts";
import type { Ports } from "#evolution/step-day.ts";
import { encodeSegment, verifyEvolution } from "#evolution/verify.ts";
import { BATCH, DAYS, GENESIS, appendTo, makePorts, storeUpTo } from "./runner-fixture.ts";

const reg = buildRegistry(BATCH);
const lock = makeLock(reg, stateRulesVersion(STATE_RULES_V1), "t", GENESIS);
const CONFIG = testEvolutionConfig();

const tmp = mkdtempSync(join(tmpdir(), "stepday-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
let dirs = 0;

function genesis(config: EvolutionConfig = CONFIG): LedgerEvent[] {
  return genesisEvents({ registry: reg, lock, config, effectiveDate: GENESIS, stateRuleVersion: stateRulesVersion(STATE_RULES_V1), datasetHash: storeUpTo(GENESIS).datasetHash });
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

const FORWARD = DAYS.slice(1);
const main = run(FORWARD);

test("Review Focus 3: replaying stepDay from genesis reproduces every segment byte for byte", () => {
  assert.deepEqual(readSegments(main.dir).records, main.records);
  assert.deepEqual(verifyEvolution(main.dir, CONFIG, (D) => makePorts(CONFIG, D)), { ok: true, firstMismatch: null });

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
    assert.deepEqual(verifyEvolution(main.dir, CONFIG, (d) => makePorts(CONFIG, d)), { ok: false, firstMismatch: D });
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
  const devDays = ["2019-03-04", "2019-03-05", "2019-03-06", "2019-03-07", "2019-03-08", "2019-03-11", "2019-03-12", "2019-03-13", "2019-03-14",
    "2019-03-15", "2019-03-18", "2019-03-19", "2019-03-20", "2019-03-21", "2019-03-22"];
  devDays.forEach((d, i) => {
    const selected: string[] = [];
    for (const code of ["sh600001", "sh600002"]) {
      const signalId = `dev-${d}-${code}`;
      selected.push(signalId);
      const s: Signal = {
        signalId, playbookId: "R05-D-a", playbookHash: hashA, code, signalDate: d, decisionDate: devDays[i + 1] ?? "2019-03-25", priority: 1,
        entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
        state: { state: "UNKNOWN", ruleVersion: "none" }, snapshotId: "dev", env: "replay",
      };
      const r = code === "sh600001" ? 0.05 : -0.01;
      const o: Outcome = {
        signalId, rulerHash: "r", profile: "base", status: "FILLED", fillModel: "D_OPEN_APPROX", entry: null, exit: null, blockedDays: 0,
        corporateActionFactor: 1, r, b: 0, a: r, tags: [], touchedDates: [d, d],
      };
      out.push({ type: "SignalEmitted", payload: s }, { type: "OutcomeSettled", payload: o });
    }
    const day: PlaybookDayScore = { playbookId: "R05-D-a", playbookHash: hashA, decisionDate: d, profile: "base", status: "SCORED", score: 0.02, selected };
    out.push({ type: "PlaybookDayScored", payload: day });
  });
  return out.map(fake);
})();

const FRIDAY = "2027-01-08", MONDAY = "2027-01-11";
const toMonday = FORWARD.filter((d) => d <= MONDAY);

function evidence(date: IsoDate, trialIdx = 1): ReplayEvidencePort & { calls: number } {
  const port = {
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
        ledgers: [],
      };
    },
  };
  return port;
}

test("carry: the weekly scan writes ProposalSubmitted before its G0 verdict; G1 writes SealedAccessed before its verdict", () => {
  const ports = (D: IsoDate): Partial<Ports> => ({ devLedger: DEV_LEDGER, replay: evidence(D) });
  const r = run(toMonday, CONFIG, ports);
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
  assert.equal(monday[sealed + 1], "GateVerdict");
  const g1 = r.segments.get(MONDAY)![sealed + 1]!;
  assert.ok(g1.type === "GateVerdict");
  assert.deepEqual([g1.payload.gate, g1.payload.outcome, g1.payload.trialIndex], ["G1", "VETO", 1]);
  assert.ok(g1.payload.reasons.includes("SEALED_MISSING"));
  assert.deepEqual(verifyEvolution(r.dir, CONFIG, (D) => makePorts(CONFIG, D, ports(D))), { ok: true, firstMismatch: null });
});

test("carry: a sealed access dated other than the G1 day is refused", () => {
  const ports = (D: IsoDate): Partial<Ports> => ({ devLedger: DEV_LEDGER, replay: evidence(D) });
  const r = run(toMonday.slice(0, -1), CONFIG, ports);
  assert.throws(() => stepDay(r.records, MONDAY, CONFIG, makePorts(CONFIG, MONDAY, { devLedger: DEV_LEDGER, replay: evidence(FRIDAY) })), StepDayError);
});

test("carry: gate flags come from the freezes — neither a frozen slow loop nor paused gates run the scan", () => {
  const frozenFrom = (kind: "SLOW_LOOP" | "GATES") => {
    const dir = join(tmp, `frz-${dirs++}`);
    const records = writeSegment(dir, GENESIS, genesis(), []);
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
  const upTo = FORWARD[4]!, D = FORWARD[5]!, E = FORWARD[6]!;
  const records = main.records.filter((r) => r.seq <= main.segments.get(upTo)!.at(-1)!.seq);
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
