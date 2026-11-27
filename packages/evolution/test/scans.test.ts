import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { buildSplit, splitHash } from "#data/split.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import type { Ruler } from "#evaluation/ruler.ts";
import { buildR1Candidate } from "#evaluation/ruler-v1.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import { readLedger } from "#ledger/ledger.ts";
import type { LedgerEvent, LedgerRecord, Outcome, Proposal, ProposalDraft, ScopeDef, ScopeStatus, Signal, VersionRegistered } from "#ledger/types.ts";
import type { Expr, PlaybookDef } from "#playbooks/types.ts";
import { e3AddendumInitial } from "#evolution/config.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import type { InFlight } from "#evolution/gates.ts";
import { applyOperator } from "#evolution/operators.ts";
import { buildProposal } from "#evolution/proposals.ts";
import { genesisVersion, promoteScope } from "#evolution/versions.ts";
import { SCAN_SOURCE, isMonthlyDay, revivalScan, sensitivityDiagnostics, subtractionScan } from "#evolution/scans.ts";
import type { SensitivityRow } from "#evolution/scans.ts";
import { bar, sec } from "../../data/test/helpers.ts";
import { scenario } from "../../replay/test/fixtures.ts";

// All data here is synthetic.

function weekdays(from: IsoDate, n: number): IsoDate[] {
  const out: IsoDate[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); out.length < n; t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

const cmp = (feature: "consecutive_boards" | "pct_change" | "upper_shadow_pct", param: string): Expr =>
  ({ cmp: "gte", left: { feature }, right: { param } }) as Expr;
const def = (id: string, over: Partial<PlaybookDef> = {}): PlaybookDef => ({
  id, family: "R05", title: "t", sources: ["P0001"], dataTier: "D", allowedStates: ["REPAIR"], params: { minBoards: 1 },
  when: cmp("consecutive_boards", "minBoards"),
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "", ...over,
});
const pb = (d: PlaybookDef, status: ScopeStatus): ScopeDef => ({ kind: "playbook", playbookId: d.id, playbookHash: defHashOf("playbook", d), status });

let seq = 0;
const rec = (e: LedgerEvent): LedgerRecord => ({ ...e, seq: seq++, prevHash: "p", hash: `h${seq}` }) as LedgerRecord;
const stored = (...ds: PlaybookDef[]): LedgerRecord[] =>
  ds.map((d) => rec({ type: "DefinitionStored", payload: { defHash: defHashOf("playbook", d), kind: "playbook", body: d } }));
const flight = (scope: string, phase: InFlight["phase"]): InFlight => ({
  proposal: { proposalId: `p-${scope}`, scope } as Proposal, phase, registeredOn: "2025-01-01", prediction: null, promotedOn: null,
});

// ---- Subtraction (decision 5) ----

const THREE = def("three", {
  params: { minBoards: 1, minPct: 0.01, maxShadow: 0.05 },
  when: { all: [cmp("consecutive_boards", "minBoards"), cmp("pct_change", "minPct"), cmp("upper_shadow_pct", "maxShadow")] },
});
const ONE = def("one", { when: { all: [cmp("consecutive_boards", "minBoards")] } });
const BARE = def("bare");
const SHADOW = def("shadowed");
const BUSY = def("busy", { when: { all: [cmp("consecutive_boards", "minBoards"), cmp("pct_change", "minBoards")] } });
const subVersion = genesisVersion({
  scopes: {
    "playbook:three": pb(THREE, "active"), "playbook:one": pb(ONE, "active"), "playbook:bare": pb(BARE, "active"),
    "playbook:shadowed": pb(SHADOW, "shadow"), "playbook:busy": pb(BUSY, "active"),
  },
  rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: "2026-01-05",
});
const subDefs = foldDefinitions(stored(THREE, ONE, BARE, SHADOW, BUSY));
const RULER = buildR1Candidate({
  base: RULER_R0_DRAFT, stats: STATS_R1_INITIAL, certification: { certified: true, split_hash: splitHash(RULER_R0_DRAFT.split) }, calibrationReport: "test",
});
const subtract = (monthOrdinal: number, inflight: InFlight[] = [flight("playbook:busy", "G2")]): ProposalDraft[] => subtractionScan({
  version: subVersion, defs: subDefs, inflight, date: "2026-01-30", monthOrdinal, ruler: RULER, stats: STATS_R1_INITIAL,
});

test("subtraction removes the top-level predicate monthOrdinal mod count, in turn, as a non-inferiority ablation", () => {
  const removed = [0, 1, 2, 3].map((m) => {
    const d = subtract(m).find((x) => x.scope === "playbook:three")!;
    assert.equal(d.operator, "ablate");
    assert.equal(d.hypothesis.direction, "NONINFERIOR");
    return (d.diff as { target: { kind: string; index: number } }).target;
  });
  assert.deepEqual(removed, [0, 1, 2, 0].map((index) => ({ kind: "predicate", index })));

  // The draft applies: the playbook loses exactly that predicate.
  const d = subtract(1).find((x) => x.scope === "playbook:three")!;
  const applied = applyOperator(d, subVersion, subDefs, RULER);
  const body = applied.stored!.body as PlaybookDef;
  assert.deepEqual((body.when as { all: Expr[] }).all, [(THREE.when as { all: Expr[] }).all[0], (THREE.when as { all: Expr[] }).all[2]]);
});

test("a single-predicate playbook is retired instead; shadow and in-flight scopes are skipped", () => {
  const drafts = subtract(0);
  assert.deepEqual(drafts.map((d) => d.scope), ["playbook:bare", "playbook:one", "playbook:three"]);
  for (const scope of ["playbook:one", "playbook:bare"]) {
    const d = drafts.find((x) => x.scope === scope)!;
    assert.deepEqual(d.diff, { target: { kind: "playbook" } });
    assert.equal(d.hypothesis.direction, "NONINFERIOR");
    // ablate on a playbook target is playbook_retire.
    const applied = applyOperator(d, subVersion, subDefs, RULER);
    assert.deepEqual(applied, applyOperator({ scope, operator: "playbook_retire", diff: {} }, subVersion, subDefs, RULER));
    assert.equal((applied.newDef as Extract<ScopeDef, { kind: "playbook" }>).status, "retired");
  }
  // A finished proposal does not hold its scope.
  assert.ok(subtract(0, [flight("playbook:busy", "DONE")]).some((d) => d.scope === "playbook:busy"));
  // Built with the scan's source, the draft is a valid WITH_REPLAY proposal.
  const p = buildProposal(drafts[2]!, { source: SCAN_SOURCE.subtraction, submittedOn: "2026-01-30", version: subVersion, defs: subDefs, ruler: RULER, stats: STATS_R1_INITIAL });
  assert.equal(p.source, "SUBTRACTION_SCAN");
  assert.equal(p.channel, "WITH_REPLAY");
  assert.throws(() => subtract(-1), RangeError);
  assert.throws(() => subtract(1.5), RangeError);
});

test("the monthly day is the last trading day of its month", () => {
  assert.equal(isMonthlyDay("2026-01-30", "2026-02-02"), true);
  assert.equal(isMonthlyDay("2026-01-29", "2026-01-30"), false);
  assert.equal(isMonthlyDay("2026-12-31", "2027-01-04"), true);
});

// ---- Revival (decision 6) ----

const CAL = weekdays("2025-01-01", 320);
const split = buildSplit(CAL, {
  historyStart: CAL[0]!, historyEnd: CAL[149]!, devFraction: 0.5, valFraction: 0.25, embargoTradingDays: 2, sealedWeekSalt: "s", sealedWeekShare: 0.5,
});
const DEV = CAL.filter((d) => split.roleOf(d) === "DEV"), VAL = CAL.filter((d) => split.roleOf(d) === "VAL");
const GENESIS = CAL[150]!, RETIRED_ON = CAL[170]!, PATCHED_ON = CAL[175]!;
const PUBLIC = CAL.filter((d) => d >= RETIRED_ON && d >= PATCHED_ON && split.roleOf(d) === "FORWARD_PUBLIC");
const SEALED_FWD = CAL.filter((d) => d >= PATCHED_ON && split.roleOf(d) === "FORWARD_SEALED");
const BEFORE = CAL.filter((d) => d >= GENESIS && d < RETIRED_ON && split.roleOf(d) === "FORWARD_PUBLIC");
for (const [name, days] of Object.entries({ DEV, VAL, PUBLIC, SEALED_FWD, BEFORE })) assert.ok(days.length >= 5, `fixture: ${name} has days`);

const RA = def("ra"); // retired at RETIRED_ON
const PB0 = def("pb"), PB1 = def("pb", { params: { minBoards: 2 } }); // params patched at PATCHED_ON
const PC0 = def("pc"), PC1 = def("pc", { params: { minBoards: 2 }, exit: { maxHoldDays: 3, stopLossPct: null, takeProfitPct: null } });
const PD = def("pd"); // in flight
const hashOf = (d: PlaybookDef): string => defHashOf("playbook", d);

const v0 = genesisVersion({
  scopes: { "playbook:ra": pb(RA, "active"), "playbook:pb": pb(PB0, "active"), "playbook:pc": pb(PC0, "active"), "playbook:pd": pb(PD, "retired") },
  rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: GENESIS,
});
const v1 = promoteScope(v0, "playbook:ra", pb(RA, "retired"), { proposalId: "p-retire", effectiveDate: RETIRED_ON });
const v2 = promoteScope(v1, "playbook:pb", pb(PB1, "active"), { proposalId: "p-pb", effectiveDate: PATCHED_ON });
const v3 = promoteScope(v2, "playbook:pc", pb(PC1, "active"), { proposalId: "p-pc", effectiveDate: PATCHED_ON });
const versionRecords = [v0, v1, v2, v3].map((v) => rec({ type: "VersionRegistered", payload: v }));
const revDefs = foldDefinitions(stored(RA, PB0, PB1, PC0, PC1, PD));

function filled(id: string, d: PlaybookDef, date: IsoDate, r: number, tags: string[] = []): LedgerRecord[] {
  const s = {
    signalId: id, playbookId: d.id, playbookHash: hashOf(d), code: "000001", signalDate: date, decisionDate: date, priority: 1,
    entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
    state: { state: "UNKNOWN", ruleVersion: "none" }, snapshotId: "x", env: "shadow",
  } as unknown as Signal;
  const o = { signalId: id, status: "FILLED", r, tags, touchedDates: [date, date] } as unknown as Outcome;
  return [rec({ type: "SignalEmitted", payload: s }), rec({ type: "OutcomeSettled", payload: o })];
}
const many = (n: number, d: PlaybookDef, days: IsoDate[], r: number, prefix: string, tags: string[] = ["x"]): LedgerRecord[] =>
  Array.from({ length: n }, (_, k) => filled(`${prefix}${k}`, d, days[k % days.length]!, r, tags)).flat();
/** Hidden-role sentinels on every revival candidate: validation outcomes and forward sealed ones after the changes. */
const SENTINELS = [RA, PB0, PC0, PD].flatMap((d) => [
  ...many(25, d, VAL, 777, `val-${d.id}`, ["SENTINEL"]), ...many(25, d, SEALED_FWD, 777, `fs-${d.id}`, ["SENTINEL"]),
]);

const revive = (records: LedgerRecord[], over: { version?: VersionRegistered; inflight?: InFlight[]; devLedger?: LedgerRecord[] } = {}) => revivalScan({
  records: [...versionRecords, ...records], devLedger: over.devLedger ?? [], split, version: over.version ?? v3, defs: revDefs,
  inflight: over.inflight ?? [], addendum: e3AddendumInitial("h"), allocation: ALLOCATION_CONFIG_INITIAL, date: CAL[300]!,
});

test("a retired playbook whose last twenty visible outcomes since retirement are positive is proposed for activation", () => {
  const { drafts, notices } = revive(many(20, RA, PUBLIC, 0.01, "a"));
  assert.deepEqual(notices, []);
  assert.equal(drafts.length, 1);
  const d = drafts[0]!;
  assert.equal(d.scope, "playbook:ra");
  assert.equal(d.operator, "playbook_activate");
  assert.deepEqual(d.diff, { status: { from: "retired", to: "active" } });
  assert.equal(d.hypothesis.direction, "UP");
  assert.equal(d.basis.ledgerRefs.length, 5);
  assert.deepEqual(d.basis.tags, ["x"]);
  assert.equal(applyOperator(d, v3, revDefs, RULER).newDef.kind, "playbook");
  assert.equal(SCAN_SOURCE.revival, "REVIVAL_SCAN");
});

test("nineteen are not enough, and outcomes from before the retirement or from the development ledger never count", () => {
  assert.deepEqual(revive(many(19, RA, PUBLIC, 0.01, "a")), { drafts: [], notices: [] });
  assert.deepEqual(revive([...many(19, RA, PUBLIC, 0.01, "a"), ...many(10, RA, BEFORE, 0.01, "b")]), { drafts: [], notices: [] });
  assert.deepEqual(revive(many(19, RA, PUBLIC, 0.01, "a"), { devLedger: many(30, RA, DEV, 0.01, "d") }), { drafts: [], notices: [] });
  // Negative recent outcomes: no proposal.
  assert.deepEqual(revive(many(20, RA, PUBLIC, -0.01, "a")).drafts, []);
  // Only the most recent twenty count: five old losses followed by twenty gains still revive.
  assert.equal(revive([...many(5, RA, PUBLIC.slice(0, 5), -0.05, "l"), ...many(20, RA, PUBLIC.slice(5), 0.01, "a")]).drafts.length, 1);
});

test("a replaced hash one operator away is restored by that operator; two operators away is a notice", () => {
  const { drafts, notices } = revive([...many(20, PB0, PUBLIC, 0.01, "b"), ...many(20, PC0, PUBLIC, 0.01, "c")]);
  assert.equal(drafts.length, 1);
  const d = drafts[0]!;
  assert.equal(d.scope, "playbook:pb");
  assert.equal(d.operator, "param_patch");
  assert.deepEqual(d.diff, { params: { minBoards: 1 } });
  assert.equal(d.hypothesis.direction, "UP");
  const applied = applyOperator(d, v3, revDefs, RULER);
  assert.equal((applied.newDef as Extract<ScopeDef, { kind: "playbook" }>).playbookHash, hashOf(PB0));

  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.code, "REVIVAL_NOT_EXPRESSIBLE");
  assert.equal(notices[0]!.date, CAL[300]);
  assert.match(notices[0]!.text, /playbook:pc/);

  // The replaced hash's outcomes from before it was replaced do not count.
  const before = CAL.filter((x) => x >= GENESIS && x < PATCHED_ON && split.roleOf(x) === "FORWARD_PUBLIC");
  assert.deepEqual(revive([...many(19, PB0, PUBLIC, 0.01, "b"), ...many(5, PB0, before, 0.01, "e")]), { drafts: [], notices: [] });
});

test("in-flight scopes are skipped", () => {
  const recs = [...many(20, RA, PUBLIC, 0.01, "a"), ...many(20, PB0, PUBLIC, 0.01, "b"), ...many(20, PD, PUBLIC, 0.01, "d")];
  assert.deepEqual(revive(recs).drafts.map((d) => d.scope), ["playbook:pb", "playbook:pd", "playbook:ra"]);
  const busy = revive(recs, { inflight: [flight("playbook:ra", "G1"), flight("playbook:pb", "OBSERVATION"), flight("playbook:pd", "DONE")] });
  assert.deepEqual(busy.drafts.map((d) => d.scope), ["playbook:pd"]);
});

test("Review Focus 1: hidden-role sentinels change no conclusion", () => {
  const cases = [
    many(20, RA, PUBLIC, 0.01, "a"),
    many(19, RA, PUBLIC, 0.01, "a"),
    many(20, RA, PUBLIC, -0.01, "a"),
    [...many(20, PB0, PUBLIC, 0.01, "b"), ...many(20, PC0, PUBLIC, 0.01, "c")],
    [...many(19, PB0, PUBLIC, 0.01, "b"), ...many(19, PC0, PUBLIC, 0.01, "c")],
  ];
  for (const recs of cases) {
    const plain = revive(recs), sentinel = revive([...recs, ...SENTINELS]);
    assert.deepEqual(sentinel, plain);
    assert.ok(!JSON.stringify(sentinel).includes("SENTINEL"));
    assert.ok(!JSON.stringify(sentinel).includes("777"));
  }
  // Sentinels alone revive nothing.
  assert.deepEqual(revive(SENTINELS), { drafts: [], notices: [] });
});

// ---- Sensitivity diagnostics (§11.1: diagnostics only, never proposals) ----

// Type level: no element of the result can be a proposal or a draft.
type Assert<T extends true> = T;
type Row = ReturnType<typeof sensitivityDiagnostics>[number];
export type NoProposalInDiagnostics = Assert<[Extract<Row, Proposal | ProposalDraft>] extends [never] ? true : false>;
export type NoOperatorField = Assert<"operator" extends keyof Row ? false : true>;
export type RowIsSensitivityRow = Assert<Row extends SensitivityRow ? (SensitivityRow extends Row ? true : false) : false>;

const SCAL = weekdays("2025-01-01", 261);
const DATA_DAYS = SCAL.filter((d) => d <= "2025-07-31");
const SA = "sh600010", SB = "sh600011";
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
const store = scenario([...path(SA, 5, 1), ...path(SB, 7, 3)], { securities: [sec(SA), sec(SB)], days: SCAL });
const sbase: Ruler = {
  ...RULER_R0_DRAFT, maxHoldDays: 3,
  split: { ...RULER_R0_DRAFT.split, historyStart: "2025-01-01", historyEnd: "2025-06-30", embargoTradingDays: 3 },
};
const sruler = buildR1Candidate({ base: sbase, stats: STATS_R1_INITIAL, certification: { certified: true, split_hash: splitHash(sbase.split) }, calibrationReport: "synthetic" });
const ssplit = buildSplit(SCAL, sruler.split);

const SX = def("sx", { params: { minBoards: 1, minPct: 0.05 }, when: { all: [cmp("consecutive_boards", "minBoards"), cmp("pct_change", "minPct")] }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null } });
const SY = def("sy", { exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null } });
const SZ = def("sz"); // retired: no rows
const sVersion = genesisVersion({
  scopes: { "playbook:sx": pb(SX, "active"), "playbook:sy": pb(SY, "shadow"), "playbook:sz": pb(SZ, "retired") },
  rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: "2025-08-01",
});
const sDefs = foldDefinitions(stored(SX, SY, SZ));

test("sensitivity replays each neighbour on the development segment only and yields two rows per parameter", () => {
  const workDir = mkdtempSync(join(tmpdir(), "scans-sens-"));
  const rows: SensitivityRow[] = sensitivityDiagnostics({ store, ruler: sruler, version: sVersion, defs: sDefs, workDir });
  assert.deepEqual(rows.map((r) => [r.playbookId, r.param]), [
    ["sx", "minBoards"], ["sx", "minBoards"], ["sx", "minPct"], ["sx", "minPct"], ["sy", "minBoards"], ["sy", "minBoards"],
  ]);
  assert.deepEqual(rows.filter((r) => r.param === "minBoards").map((r) => r.value), [0, 2, 0, 2]);
  const pct = rows.filter((r) => r.param === "minPct").map((r) => r.value);
  assert.ok(Math.abs(pct[0]! - 0.045) < 1e-12 && Math.abs(pct[1]! - 0.055) < 1e-12);
  assert.ok(rows.some((r) => r.devMeanDayScore !== null && r.devMeanDayScore !== 0), "neighbours trade on DEV");
  for (const r of rows) assert.deepEqual(Object.keys(r).sort(), ["devMeanDayScore", "param", "playbookId", "value"]);

  // Everything written sits under <workDir>/sensitivity, and every replayed day is a DEV day.
  assert.deepEqual(readdirSync(workDir), ["sensitivity"]);
  const files = readdirSync(join(workDir, "sensitivity"));
  assert.equal(files.length, rows.length);
  for (const f of files) {
    for (const r of readLedger(join(workDir, "sensitivity", f))) {
      const days = r.type === "RunStarted" ? [r.payload.start, r.payload.end]
        : r.type === "SignalEmitted" ? [r.payload.signalDate, r.payload.decisionDate!]
        : r.type === "OutcomeSettled" ? r.payload.touchedDates ?? []
        : r.type === "PlaybookDayScored" ? [r.payload.decisionDate] : [];
      for (const d of days) assert.equal(ssplit.roleOf(d), "DEV", `${f}: ${r.type} on ${d}`);
      assert.ok(!["ProposalSubmitted", "GateVerdict", "HiddenReplayGranted", "SealedAccessed"].includes(r.type));
    }
  }

  // A second run reuses the replay ledgers and gives the same rows.
  assert.deepEqual(sensitivityDiagnostics({ store, ruler: sruler, version: sVersion, defs: sDefs, workDir }), rows);
  assert.equal(readdirSync(join(workDir, "sensitivity")).length, files.length);
});
