import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { buildSplit, splitHash } from "#data/split.ts";
import { loadStore } from "#data/store.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import type { Ruler } from "#evaluation/ruler.ts";
import { buildR1Candidate, rulerV1Hash } from "#evaluation/ruler-v1.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import { createStateLabeler } from "#features/state-labeler.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { RISK_POLICY_PAPER_V0, testEvolutionConfig } from "#evolution/config.ts";
import type { LedgerEvent, LedgerRecord, Proposal, Signal } from "#ledger/types.ts";
import { foldDefinitions } from "#evolution/definitions.ts";
import { activationProposal, buildProposal, expectedDaysOf, g0Decide } from "#evolution/proposals.ts";
import { g0Lambda } from "#evolution/step-day.ts";
import { StoreCoverageError, storeReplayEvidence } from "#evolution/replay-evidence.ts";
import { LOOKBACK_DAYS, daysBefore, pinStore, runnerPorts } from "#evolution/runner-ports.ts";
import { canonicalJson } from "#data/hash.ts";
import { settlePending } from "#replay/driver.ts";
import { genesisVersion } from "#evolution/versions.ts";
import { bar, sec, writeStoreDir } from "../../data/test/helpers.ts";
import { BATCH, weekdays } from "./runner-fixture.ts";

// All data here is synthetic. A short split history (2025-01..2025-06) whose VAL and SEALED days lie more than
// LOOKBACK_DAYS before the run day, as they do for the real r1 split.
const CALENDAR = weekdays("2025-01-01", "2026-12-31");
const D = "2026-09-01";
const A = "sh600010", B = "sh600011";

function path(code: string, every: number, offset: number): DailyBar[] {
  let pc = 1000;
  return CALENDAR.filter((d) => d <= D).map((d, i) => {
    const up = i % every === offset;
    const c = up ? Math.floor((pc * 110 + 50) / 100) : Math.round(pc * 0.995);
    const b = bar(code, d, { o: up ? Math.round(pc * 1.03) : pc, h: Math.max(pc, c) + 3, l: Math.min(pc, c) - 5, c, pc });
    pc = c;
    return b;
  });
}

const base: Ruler = { ...RULER_R0_DRAFT, split: { ...RULER_R0_DRAFT.split, historyStart: "2025-01-01", historyEnd: "2025-06-30", embargoTradingDays: 3 } };
const ruler = buildR1Candidate({ base, stats: STATS_R1_INITIAL, certification: { certified: true, split_hash: splitHash(base.split) }, calibrationReport: "synthetic" });
const config = testEvolutionConfig({ ruler, rulerHash: rulerV1Hash(ruler) });
const reg = buildRegistry(BATCH);
const lock = makeLock(reg, stateRulesVersion(STATE_RULES_V1), "tester", D);
const compiled = reg.entries[0]!.compiled!;
const scope = `playbook:${compiled.playbookId}`;

const root = mkdtempSync(join(tmpdir(), "runner-ports-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
const storeDir = join(root, "store");
const days: Record<IsoDate, DailyBar[]> = {};
for (const b of [...path(A, 9, 2), ...path(B, 11, 5)]) (days[b.date] ??= []).push(b);
writeStoreDir(storeDir, { calendar: CALENDAR, securities: [sec(A), sec(B)], days });

const proposal = () => activationProposal({
  scope, submittedOn: D, source: "HUMAN", basis: { ledgerRefs: [], tags: [], passages: [] }, stats: STATS_R1_INITIAL,
  version: genesisVersion({
    scopes: { [scope]: { kind: "playbook", playbookId: compiled.playbookId, playbookHash: compiled.playbookHash, status: "shadow" } },
    rulerHash: config.rulerHash, riskPolicyVersion: "risk-paper-v0", effectiveDate: D,
  }),
});

test("fix 1 (C1): the runner's G1 replays the hidden segments years before the facts window", () => {
  assert.ok(daysBefore(D, LOOKBACK_DAYS) > "2025-06-30", "VAL and SEALED lie before the facts window");
  const workDir = join(root, "run");
  const ports = runnerPorts({ storeDir, date: D, config, lock, devLedger: [], workDir, genesisDate: "2026-08-03" });
  const p = proposal();
  const ev = ports.replay.activationEvidence(p, compiled, [], 1);
  assert.ok(ev.input.valCounts.days > 10, `VAL replayed (${ev.input.valCounts.days} days)`);
  assert.ok(ev.input.valCounts.signals > 0);
  assert.equal(ev.input.sealed.length, 1);
  assert.ok(ev.input.sealed[0]!.challenger.length > 0);
  assert.deepEqual(ev.sealedAccess.roles, ["SEALED"]);
  assert.equal(ev.sealedAccess.date, D);
  assert.deepEqual(ports.g1Archive!(p.proposalId), ev);

  // What the runner used to do: replay over the facts store. It is now refused before anything is read or written.
  const facts = loadStore(storeDir, { from: daysBefore(D, LOOKBACK_DAYS), to: D });
  const empty = join(root, "old");
  assert.throws(() => storeReplayEvidence({ store: facts, labeler: createStateLabeler(facts), ruler, lock, workDir: empty, forwardSealedMinDays: 5 })
    .activationEvidence(p, compiled, [], 1), StoreCoverageError);
  assert.ok(!existsSync(empty) || readdirSync(empty).length === 0);
});

test("fix round 2 (E4 T3 C1): the runner's split is built from the whole calendar, and G0 testability reads dev days years before the window", () => {
  const ports = runnerPorts({ storeDir, date: D, config, lock, devLedger: [], workDir: join(root, "split"), genesisDate: "2026-08-03" });
  const full = buildSplit(CALENDAR, ruler.split), windowStart = daysBefore(D, LOOKBACK_DAYS);
  for (const d of CALENDAR) assert.equal(ports.split.roleOf(d), full.roleOf(d), d);
  const dev = CALENDAR.filter((d) => full.roleOf(d) === "DEV"), val = CALENDAR.filter((d) => full.roleOf(d) === "VAL");
  assert.ok(dev.at(-1)! < windowStart && val.length > 0, "DEV and VAL lie before the facts window");
  // What a window-built split would do: history dates are not trading days of the window, so roleOf throws.
  assert.throws(() => buildSplit(CALENDAR.filter((d) => d >= windowStart), ruler.split).roleOf(dev[5]!));

  // A development ledger: two selections on each of ten DEV decision days, nine on a VAL day (which must never count).
  let seq = 0;
  const rec = (e: LedgerEvent): LedgerRecord => ({ ...e, seq: seq++, prevHash: "p", hash: `d${seq}` }) as LedgerRecord;
  const scoredOn = (decisionDate: IsoDate, n: number): LedgerRecord[] => {
    const signalDate = CALENDAR[CALENDAR.indexOf(decisionDate) - 1]!;
    const sigs = Array.from({ length: n }, (_, k) => ({
      signalId: `s-${decisionDate}-${k}`, playbookId: compiled.playbookId, playbookHash: compiled.playbookHash, code: `sh60${String(k).padStart(4, "0")}`,
      signalDate, decisionDate, priority: 1, entry: { mode: "OPEN_MARKETABLE", upperBound: null } as never,
      exit: compiled.def.exit, state: { state: "UNKNOWN", ruleVersion: "none" }, snapshotId: "s", env: "replay",
    } as Signal));
    return [...sigs.map((payload) => rec({ type: "SignalEmitted", payload })), rec({ type: "PlaybookDayScored", payload: {
      playbookId: compiled.playbookId, playbookHash: compiled.playbookHash, decisionDate, profile: "base", status: "SCORED", score: 0, selected: sigs.map((x) => x.signalId),
    } })];
  };
  const devLedger = [...dev.slice(20, 30).flatMap((d) => scoredOn(d, 2)), ...scoredOn(val[3]!, 9)];
  const live = runnerPorts({ storeDir, date: D, config, lock, devLedger, workDir: join(root, "lambda"), genesisDate: "2026-08-03" });
  const version = genesisVersion({
    scopes: { [scope]: { kind: "playbook", playbookId: compiled.playbookId, playbookHash: compiled.playbookHash, status: "shadow" } },
    rulerHash: config.rulerHash, riskPolicyVersion: "risk-paper-v0", effectiveDate: D,
  });
  const defs = foldDefinitions([rec({ type: "DefinitionStored", payload: { defHash: compiled.playbookHash, kind: "playbook", body: compiled.def } })], ruler);
  const ctx = (q: Proposal) => ({
    version, defs, records: [], stats: ruler.stats, ruler, riskPolicy: RISK_POLICY_PAPER_V0, addendum4: config.addendum4, decisionDayIndex: (d: IsoDate) => CALENDAR.indexOf(d),
    testability: (x: Proposal) => ({ expectedDays: expectedDaysOf(g0Lambda(x, { version, defs, ruler, records: [], ports: live }), x.preregistration) }),
  });
  const act = activationProposal({ scope, version, submittedOn: D, source: "ACTIVATION_SCAN", basis: { ledgerRefs: [], tags: [], passages: [] }, stats: ruler.stats });
  assert.equal(g0Lambda(act, { version, defs, ruler, records: [], ports: live }), 2, "only DEV days count");
  assert.deepEqual([g0Decide(act, ctx(act)).outcome, g0Decide(act, ctx(act)).stats], ["PASS", { expectedDays: 10 }]);
  // A definition change goes through the real visibleSignals port over the same dev days.
  const patch = buildProposal({ scope, operator: "param_patch", diff: { params: { minBoards: 3 } }, hypothesis: act.hypothesis, basis: act.basis },
    { source: "LLM", submittedOn: D, version, defs, ruler, stats: ruler.stats });
  const lambda = g0Lambda(patch, { version, defs, ruler, records: [], ports: live });
  assert.ok(Number.isFinite(lambda) && lambda >= 0);
  assert.ok(["PASS", "BACKLOG"].includes(g0Decide(patch, ctx(patch)).outcome));
  assert.throws(() => live.visibleSignals!(compiled, [val[3]!]), /VAL/, "the port refuses hidden signal days");
});

test("E4 T7: labelerFor labels any runner day as on its own day — over the full history when its warm-up reaches before the facts window", () => {
  const ports = runnerPorts({ storeDir, date: D, config, lock, devLedger: [], workDir: join(root, "relabel"), genesisDate: "2026-08-03" });
  // Rules that see this two-security market (V1 needs a universe of 500 and calls every day UNKNOWN).
  const rules = { ...STATE_RULES_V1, minUniverse: 1, minWindowDays: 1, immediate: ["UNKNOWN", "RETREAT", "CLIMAX", "CHAOS"],
    climax: { limitUpMin: 1, heightMin: 1 }, chaos: { heightMax: 3, limitUpMax: 40, strongMa3AbsMax: 1 } } as typeof STATE_RULES_V1;
  const full = loadStore(storeDir, { from: "2025-01-01", to: D }), facts = loadStore(storeDir, { from: daysBefore(D, LOOKBACK_DAYS), to: D });
  const want = createStateLabeler(full, rules), got = ports.labelerFor!(rules);
  assert.equal(got.ruleVersion, stateRulesVersion(rules));
  const days = CALENDAR.filter((d) => d >= "2025-04-01" && d <= D);
  const states = days.map((d) => got.label(d).state);
  assert.deepEqual(states, days.map((d) => want.label(d).state));
  assert.ok(new Set(states).size > 1, "the rules tell days apart");
  // Over the facts store alone an old day is not a trading day, and one near the window's start has a short warm-up.
  const old = days[0]!, edge = CALENDAR.find((d) => d >= facts.firstDate)!;
  assert.throws(() => createStateLabeler(facts, rules).label(old), RangeError);
  assert.equal(got.label(edge).state, want.label(edge).state);
});

test("E4 T7 fix 1 (I1): a board streak straddling the facts window's start — a day whose window reads it is labelled over the full history", () => {
  // C: four limit-up closes in a row, the last two the facts window's first two days; A and B as before (single boards).
  const firstFacts = CALENDAR.findIndex((d) => d >= daysBefore(D, LOOKBACK_DAYS));
  const streak = new Set(CALENDAR.slice(firstFacts - 2, firstFacts + 2));
  const C = "sh600012";
  let pc = 1000;
  const cBars = CALENDAR.filter((d) => d <= D).map((d) => {
    const up = streak.has(d);
    const c = up ? Math.floor((pc * 110 + 50) / 100) : Math.round(pc * 1.001);
    const b = bar(C, d, { o: pc, h: Math.max(pc, c) + 3, l: Math.min(pc, c) - 5, c, pc });
    pc = c;
    return b;
  });
  const dir = join(root, "streak-store");
  const byDay: Record<IsoDate, DailyBar[]> = {};
  for (const b of [...path(A, 9, 2), ...path(B, 11, 5), ...cBars]) (byDay[b.date] ??= []).push(b);
  writeStoreDir(dir, { calendar: CALENDAR, securities: [sec(A), sec(B), sec(C)], days: byDay });
  // Only a height of 3 or more is CLIMAX; every other day holds the state (UNKNOWN before the first CLIMAX).
  const rules = { ...STATE_RULES_V1, minUniverse: 1, minWindowDays: 1, immediate: ["UNKNOWN", "RETREAT", "CLIMAX"],
    climax: { limitUpMin: 1, heightMin: 3 }, ignition: { ...STATE_RULES_V1.ignition, limitUpMin: 1000 },
    chaos: { heightMax: 3, limitUpMax: 40, strongMa3AbsMax: 0 } } as typeof STATE_RULES_V1;
  const ports = runnerPorts({ storeDir: dir, date: D, config, lock, devLedger: [], workDir: join(root, "streak"), genesisDate: "2026-08-03" });
  const full = createStateLabeler(loadStore(dir, { from: "2025-01-01", to: D }), rules);
  const truncated = createStateLabeler(loadStore(dir, { from: daysBefore(D, LOOKBACK_DAYS), to: D }), rules);
  // The day whose 60-day window starts at the window's first day: the old guard (warm-up only) labelled it over the facts store.
  const t = CALENDAR[firstFacts + rules.warmupDays]!;
  assert.equal(full.label(t).state, "CLIMAX", "over the full history the streak reaches height 3 inside the window");
  assert.equal(truncated.label(t).state, "UNKNOWN", "over the facts store alone the streak is cut to two boards");
  assert.equal(ports.labelerFor!(rules).label(t).state, "CLIMAX");
  const got = ports.labelerFor!(rules);
  for (const d of CALENDAR.slice(firstFacts, CALENDAR.indexOf(D) + 1)) assert.equal(got.label(d).state, full.label(d).state, d);
});

test("E5 T9 fix round 1 (I1): an agent G1's conservative outcomes settle over the full history, even for archive days older than LOOKBACK_DAYS", () => {
  // Archived signal days well before the facts window (D − LOOKBACK_DAYS): as an archive that has grown for over a year.
  const old = CALENDAR.filter((d) => d >= "2025-03-03" && d <= "2025-03-14");
  assert.ok(old.every((t) => t < daysBefore(D, LOOKBACK_DAYS)));
  const next = (t: IsoDate): IsoDate => CALENDAR[CALENDAR.indexOf(t) + 1]!;
  const signals: Signal[] = old.flatMap((t) => [A, B].map((code, k): Signal => ({
    signalId: `old-${code}-${t}`, playbookId: compiled.playbookId, playbookHash: compiled.playbookHash, code, signalDate: t, decisionDate: next(t), priority: k,
    entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
    state: { state: "UNKNOWN", ruleVersion: "none" }, snapshotId: "synthetic", env: "shadow",
  })));
  const ports = runnerPorts({ storeDir, date: D, config, lock, devLedger: [], workDir: join(root, "cons"), genesisDate: "2026-08-03" });
  const got = ports.conservativeOutcomes!(signals);
  // Fully settled (every signal has a terminal outcome), conservative, and equal to a full-history settlement.
  assert.equal(got.size, signals.length);
  assert.ok([...got.values()].every((o) => o.profile === "conservative" && o.status !== "OPEN" && o.status !== "EXIT_BLOCKED"));
  const full = pinStore(loadStore(storeDir, { from: config.ruler.split.historyStart, to: D }), D);
  const want = settlePending(signals, { store: full, ruler: config.ruler, rulerHash: config.rulerHash, profile: "conservative" });
  assert.equal(want.pending, 0);
  assert.equal(canonicalJson(signals.map((s) => got.get(s.signalId))), canonicalJson(signals.map((s) => want.outcomes.find((o) => o.signalId === s.signalId))));
  // Non-vacuous: over the facts store (what the port used to read) these signals do not settle.
  const facts = pinStore(loadStore(storeDir, { from: daysBefore(D, LOOKBACK_DAYS), to: D }), D);
  let settled = 0;
  try {
    settled = settlePending(signals, { store: facts, ruler: config.ruler, rulerHash: config.rulerHash, profile: "conservative" }).outcomes.filter((o) => o.status === "FILLED").length;
  } catch { settled = 0; }
  assert.ok(settled < [...got.values()].filter((o) => o.status === "FILLED").length, "the facts window leaves them unsettled or missing");
  // verify builds its ports with runnerPorts too: a second instance (fresh caches) gives the same outcomes.
  const again = runnerPorts({ storeDir, date: D, config, lock, devLedger: [], workDir: join(root, "cons2"), genesisDate: "2026-08-03" }).conservativeOutcomes!(signals);
  assert.equal(canonicalJson([...again.entries()]), canonicalJson([...got.entries()]));
});
