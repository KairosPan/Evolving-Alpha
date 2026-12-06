import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import type { Ruler } from "#evaluation/ruler.ts";
import type { StateLabeler } from "#features/state-labeler.ts";
import { readLedger } from "#ledger/ledger.ts";
import type { LedgerRecord, MarketState } from "#ledger/types.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry, toRegistrations } from "#playbooks/registry.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { cashArm, literalArm } from "#replay/arms.ts";
import { UnfrozenPlaybooksError, computeRunId, runReplay } from "#replay/driver.ts";
import type { ReplayOptions } from "#replay/driver.ts";
import { verifyFold, verifyReferenceArm } from "#replay/fold.ts";
import { DEMO_SOURCES } from "#replay/demo-sources.ts";
import { registrySources } from "#replay/playbook-source.ts";
import { bar, sec } from "../../data/test/helpers.ts";
import { scenario } from "./fixtures.ts";

// All data here is synthetic.
const A = "sh600010", B = "sh600011", GEM = "sz300750";

function weekdays(from: IsoDate, to: IsoDate): IsoDate[] {
  const out: IsoDate[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
const CALENDAR = weekdays("2025-02-26", "2025-12-31");
const DATA_DAYS = CALENDAR.filter((d) => d <= "2025-03-11");
const LAST = "2025-03-11";

function path(code: string, limitUpOn: IsoDate[] = []): DailyBar[] {
  let pc = 1000;
  return DATA_DAYS.map((d) => {
    const up = limitUpOn.includes(d);
    const c = up ? Math.floor((pc * 110 + 50) / 100) : Math.round(pc * 1.01);
    const b = bar(code, d, { o: up ? Math.round(pc * 1.05) : pc, h: c, l: Math.min(pc, c) - 5, c, pc });
    pc = c;
    return b;
  });
}

const testRuler: Ruler = {
  ...RULER_R0_DRAFT,
  split: { ...RULER_R0_DRAFT.split, historyStart: "2025-02-26", historyEnd: "2025-12-31", embargoTradingDays: 3 },
};
const testStore = scenario([...path(A, ["2025-03-03"]), ...path(B, ["2025-03-03", "2025-03-05"]), ...path(GEM)], {
  securities: [sec(A), sec(B), sec(GEM)], days: CALENDAR,
});

const defD = (id: string, allowedStates: MarketState[]): PlaybookDef => ({
  id, family: id.slice(0, 3), title: "t", sources: ["P0001"], dataTier: "D", allowedStates, params: { minBoards: 1 },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null },
  exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "",
});
const reg = buildRegistry({
  schema: "playbook-batch/1", batchId: "b-test",
  playbooks: [defD("R05-D-a", ["REPAIR", "EXPANSION"]), defD("R06-D-b", ["REPAIR"])],
});

/** Labels by a date table; days not in the table are REPAIR. */
function fixedLabeler(table: Record<IsoDate, MarketState> = { "2025-03-04": "EXPANSION", "2025-03-06": "EXPANSION" }, ruleVersion = "fixed-v1"): StateLabeler {
  return { ruleVersion, label: (date) => ({ date, state: table[date] ?? "REPAIR", candidate: "HOLD", ruleVersion }) };
}

const dir = mkdtempSync(join(tmpdir(), "replay-e1-"));
let n = 0;
const tmpPath = () => join(dir, `ledger-${n++}.jsonl`);

function e1Opts(over: Partial<ReplayOptions> = {}): ReplayOptions {
  const cash = cashArm(), literal = literalArm(reg);
  return {
    store: testStore, ruler: testRuler, sources: registrySources(reg), arms: [cash.spec, literal.spec],
    armRegistrations: [cash.registration, literal.registration], referenceArm: true, stateLabeler: fixedLabeler(),
    registrations: toRegistrations(reg), start: "2025-02-26", end: LAST, profile: "base", ledgerPath: tmpPath(), ...over,
  };
}

const tamper = (recs: LedgerRecord[], i: number, delta: number): LedgerRecord[] =>
  recs.map((r, j) => (j === i && r.type === "ArmDayScored" ? { ...r, payload: { ...r.payload, score: (r.payload.score as number) + delta } } : r));

test("registrations, arm registrations and state labels are written in order", () => {
  const recs = readLedger(runReplay(e1Opts()).ledgerPath);
  assert.deepEqual(recs.slice(0, 6).map((r) => r.type),
    ["RunStarted", "PlaybookRegistered", "PlaybookRegistered", "ArmRegistered", "ArmRegistered", "ArmRegistered"]);
  assert.deepEqual(recs.slice(3, 6).flatMap((r) => (r.type === "ArmRegistered" ? [r.payload.armId] : [])), ["arm:cash", "arm:literal", "arm:reference-pool"]);
  const sig = recs.find((r) => r.type === "SignalEmitted")!;
  assert.ok(sig.type === "SignalEmitted");
  const lab = recs.find((r) => r.type === "MarketStateLabeled" && r.payload.date === sig.payload.signalDate)!;
  assert.ok(lab.type === "MarketStateLabeled");
  assert.ok(recs.indexOf(lab) < recs.indexOf(sig));
  assert.equal(sig.payload.state.state, lab.payload.state);
  assert.equal(sig.payload.state.ruleVersion, "fixed-v1");
  assert.equal(sig.payload.env, "replay");
});

test("cash, literal and reference arms are scored and fold back", () => {
  const sum = runReplay(e1Opts()), recs = readLedger(sum.ledgerPath);
  const armIds = new Set(recs.filter((r) => r.type === "ArmDayScored").map((r) => r.type === "ArmDayScored" ? r.payload.armId : ""));
  assert.deepEqual([...armIds].sort(), ["arm:cash", "arm:literal", "arm:reference-pool"]);
  const of = (id: string) => recs.flatMap((r) => (r.type === "ArmDayScored" && r.payload.armId === id ? [r.payload] : []));
  assert.ok(of("arm:cash").every((p) => p.score === 0));
  assert.ok(of("arm:literal").some((p) => p.score !== 0 && p.score !== null), "literal arm should earn something on the limit-up days");
  assert.ok(of("arm:reference-pool").some((p) => p.score !== 0 && p.score !== null));
  // The state recorded on an arm day is the previous trading day's label.
  assert.ok(of("arm:literal").some((p) => p.state === "EXPANSION") && of("arm:literal").some((p) => p.state === "REPAIR"));
  const exp = of("arm:literal").find((p) => p.decisionDate === "2025-03-05");
  assert.equal(exp?.state, "EXPANSION");
  assert.deepEqual(exp?.components.map((c) => [c.playbookId, c.share]), [["R05-D-a", 1], ["R06-D-b", 0]]);
  assert.deepEqual(verifyFold(recs, testRuler), { ok: true, mismatches: [] });
  assert.deepEqual(verifyReferenceArm(recs, testStore, testRuler), { ok: true, mismatches: [] });
});

test("Review Focus 5: a tampered literal arm score fails the fold", () => {
  const recs = readLedger(runReplay(e1Opts()).ledgerPath);
  const i = recs.findIndex((r) => r.type === "ArmDayScored" && r.payload.armId === "arm:literal" && r.payload.score !== null && r.payload.score !== 0);
  assert.ok(i >= 0);
  const rec = recs[i]!;
  assert.ok(rec.type === "ArmDayScored");
  const res = verifyFold(tamper(recs, i, 1e-9), testRuler);
  assert.equal(res.ok, false);
  assert.ok(res.mismatches.some((m) => m.includes("arm:literal") && m.includes(rec.payload.decisionDate)));
});

test("fold catches a tampered cash arm, a wrong arm state, and a missing or extra arm record", () => {
  const recs = readLedger(runReplay(e1Opts()).ledgerPath);
  const iCash = recs.findIndex((r) => r.type === "ArmDayScored" && r.payload.armId === "arm:cash");
  assert.equal(verifyFold(tamper(recs, iCash, 1e-9), testRuler).ok, false);
  const iLit = recs.findIndex((r) => r.type === "ArmDayScored" && r.payload.armId === "arm:literal");
  const wrongState = recs.map((r, j) => (j === iLit && r.type === "ArmDayScored" ? { ...r, payload: { ...r.payload, state: "RETREAT" as const } } : r));
  assert.equal(verifyFold(wrongState, testRuler).ok, false);
  assert.equal(verifyFold(recs.filter((_, j) => j !== iLit), testRuler).ok, false);
  assert.equal(verifyFold([...recs, recs[iLit]!], testRuler).ok, false);
});

test("a tampered reference arm score fails verifyReferenceArm", () => {
  const recs = readLedger(runReplay(e1Opts()).ledgerPath);
  const i = recs.findIndex((r) => r.type === "ArmDayScored" && r.payload.armId === "arm:reference-pool" && r.payload.score !== 0);
  assert.ok(i >= 0);
  const res = verifyReferenceArm(tamper(recs, i, 1e-9), testStore, testRuler);
  assert.equal(res.ok, false);
  assert.ok(res.mismatches[0]!.includes("arm:reference-pool"));
  assert.equal(verifyReferenceArm(recs.filter((_, j) => j !== i), testStore, testRuler).ok, false);
});

test("a day whose playbook score is pending gets no arm record", () => {
  const recs = readLedger(runReplay(e1Opts()).ledgerPath);
  const decided = new Set(recs.flatMap((r) => (r.type === "PlaybookDayScored" ? [r.payload.decisionDate] : [])));
  for (const r of recs) if (r.type === "ArmDayScored" && r.payload.armId !== "arm:reference-pool") assert.ok(decided.has(r.payload.decisionDate));
});

test("Review Focus 4: hidden roles without a lock are refused before any file is written", () => {
  const ruler: Ruler = { ...testRuler, split: { ...testRuler.split, historyEnd: "2025-03-05", embargoTradingDays: 1 } };
  const range = { ruler, start: "2025-03-03", end: "2025-03-05", allowHiddenRoles: true };
  const p = tmpPath();
  assert.throws(() => runReplay(e1Opts({ ...range, ledgerPath: p, lock: null })), UnfrozenPlaybooksError);
  assert.equal(existsSync(p) || existsSync(p + ".tmp"), false);

  const full = makeLock(reg, "fixed-v1", "tester", "2025-01-01");
  const partial = { ...full, playbooks: full.playbooks.filter((x) => x.playbookId !== "R06-D-b") };
  const p2 = tmpPath();
  assert.throws(() => runReplay(e1Opts({ ...range, ledgerPath: p2, lock: partial })), (e: unknown) => e instanceof UnfrozenPlaybooksError && e.message.includes("R06-D-b") && !e.message.includes("R05-D-a"));
  assert.equal(existsSync(p2) || existsSync(p2 + ".tmp"), false);

  const stale = { ...full, playbooks: full.playbooks.map((x) => ({ ...x, playbookHash: "other" })) };
  assert.throws(() => runReplay(e1Opts({ ...range, lock: stale })), UnfrozenPlaybooksError);

  const ok = runReplay(e1Opts({ ...range, lock: full }));
  assert.equal(readLedger(ok.ledgerPath).at(-1)?.type, "RunCompleted");

  const demo = DEMO_SOURCES.get("demo:limit-up-follow")!;
  const demoRun = { store: testStore, ruler, sources: [demo], start: range.start, end: range.end, profile: "base" as const, allowHiddenRoles: true };
  const p3 = tmpPath();
  assert.throws(() => runReplay({ ...demoRun, ledgerPath: p3 }), (e: unknown) => e instanceof UnfrozenPlaybooksError && e.message.includes("demo:limit-up-follow"));
  assert.equal(existsSync(p3) || existsSync(p3 + ".tmp"), false);
  const demoLock = { ...full, playbooks: [{ playbookId: demo.playbookId, playbookHash: demo.playbookHash }] };
  const d = runReplay({ ...demoRun, ledgerPath: tmpPath(), lock: demoLock });
  assert.equal(readLedger(d.ledgerPath).at(-1)?.type, "RunCompleted");
});

test("env shadow is recorded and runId depends on labeler and arms", () => {
  const a = runReplay(e1Opts({ env: "shadow" }));
  const recs = readLedger(a.ledgerPath);
  assert.ok(recs[0]?.type === "RunStarted" && recs[0].payload.env === "shadow");
  const sigs = recs.flatMap((r) => (r.type === "SignalEmitted" ? [r.payload] : []));
  assert.ok(sigs.length > 0 && sigs.every((s) => s.env === "shadow"));
  const base = runReplay(e1Opts());
  const otherLabeler = runReplay(e1Opts({ stateLabeler: fixedLabeler(undefined, "fixed-v2") }));
  const noReference = runReplay(e1Opts({ referenceArm: false }));
  const ids = [a, base, otherLabeler, noReference].map((s) => s.runId);
  assert.equal(new Set(ids).size, 4);
  assert.equal(computeRunId(e1Opts()), base.runId);
});

test("the same inputs still produce a byte-identical ledger", () => {
  const a = runReplay(e1Opts()), b = runReplay(e1Opts());
  assert.equal(readFileSync(a.ledgerPath, "utf8"), readFileSync(b.ledgerPath, "utf8"));
  assert.equal(a.headHash, b.headHash);
});

test("without a labeler the labels stay UNKNOWN and no label records are written (E0 behaviour)", () => {
  const recs = readLedger(runReplay(e1Opts({ stateLabeler: undefined })).ledgerPath);
  assert.equal(recs.some((r) => r.type === "MarketStateLabeled"), false);
  assert.ok(recs.every((r) => r.type !== "SignalEmitted" || (r.payload.state.state === "UNKNOWN" && r.payload.state.ruleVersion === "none")));
  assert.ok(recs.every((r) => r.type !== "ArmDayScored" || r.payload.state === "UNKNOWN"));
  assert.deepEqual(verifyFold(recs, testRuler), { ok: true, mismatches: [] });
});

test("armRegistrations that do not match arms are refused before a ledger exists", () => {
  const p = tmpPath();
  assert.throws(() => runReplay(e1Opts({ ledgerPath: p, armRegistrations: [cashArm().registration] })), /one to one/);
  assert.equal(existsSync(p) || existsSync(p + ".tmp"), false);
});

test("arms without armRegistrations are refused before a ledger exists", () => {
  const p = tmpPath();
  assert.throws(() => runReplay(e1Opts({ ledgerPath: p, armRegistrations: undefined })), /without armRegistrations/);
  assert.equal(existsSync(p) || existsSync(p + ".tmp"), false);
});

test("verifyReferenceArm flags a record on an unexpected day, even with no sources", () => {
  const recs = readLedger(runReplay(e1Opts({ sources: [], arms: [], armRegistrations: [], registrations: [] })).ledgerPath);
  assert.deepEqual(verifyReferenceArm(recs, testStore, testRuler), { ok: true, mismatches: [] });
  assert.ok(recs.some((r) => r.type === "ArmDayScored"));
  const i = recs.findIndex((r) => r.type === "ArmDayScored");
  const extra = recs.map((r, j) => (j === i && r.type === "ArmDayScored" ? { ...r, payload: { ...r.payload, decisionDate: "2025-06-02" } } : r));
  const res = verifyReferenceArm(extra, testStore, testRuler);
  assert.equal(res.ok, false);
  assert.ok(res.mismatches.some((m) => m.includes("2025-06-02") && m.includes("unexpected")));
});
