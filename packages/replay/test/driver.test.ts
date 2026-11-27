import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { asOf } from "#data/as-of-view.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import type { Ruler } from "#evaluation/ruler.ts";
import { readLedger } from "#ledger/ledger.ts";
import { HiddenRoleRangeError, ReplayAbortedError, runReplay } from "#replay/driver.ts";
import type { ReplayOptions } from "#replay/driver.ts";
import { verifyFold } from "#replay/fold.ts";
import { DEMO_SOURCES } from "#replay/demo-sources.ts";
import { strongPortfolio } from "#replay/reference-pool.ts";
import type { SignalDraft, SignalSource } from "#replay/signal-source.ts";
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

/** Quiet code that opens at the previous close and drifts up 1% a day, except `limitUpOn` closes at the limit. */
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

function store() {
  return scenario([...path(A, ["2025-03-03"]), ...path(B, ["2025-03-03", "2025-03-05"]), ...path(GEM)], {
    securities: [sec(A), sec(B), sec(GEM)],
    days: CALENDAR,
  });
}

function fixedSource(id: string, byDate: Record<IsoDate, SignalDraft[]>): SignalSource {
  return { playbookId: id, playbookHash: `hash-${id}`, emit: (v) => byDate[v.asOf] ?? [] };
}
const draft = (code: string, priority = 1): SignalDraft => ({
  code, priority, entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
});

const dir = mkdtempSync(join(tmpdir(), "replay-"));
let n = 0;
const tmpPath = () => join(dir, `ledger-${n++}.jsonl`);

function baseOpts(over: Partial<ReplayOptions> = {}): ReplayOptions {
  return {
    store: store(),
    ruler: testRuler,
    sources: [fixedSource("fx", { "2025-03-03": [draft(B, 5), draft(A, 3)], "2025-03-05": [draft(A)] })],
    arms: [{ armId: "all", share: () => 1 }],
    armRegistrations: [{ armId: "all", kind: "LITERAL", shares: [{ state: "UNKNOWN", playbookId: "fx", share: 1 }], holdDays: null }],
    start: "2025-02-26",
    end: LAST,
    profile: "base",
    ledgerPath: tmpPath(),
    ...over,
  };
}

test("a replay writes a valid ledger whose day scores fold back exactly", () => {
  const sum = runReplay(baseOpts());
  const recs = readLedger(sum.ledgerPath);
  assert.equal(recs[0]?.type, "RunStarted");
  assert.equal(recs.at(-1)?.type, "RunCompleted");
  assert.deepEqual(verifyFold(recs, testRuler), { ok: true, mismatches: [] });
  assert.ok(recs.some((r) => r.type === "PlaybookDayScored" && r.payload.score === 0));
  assert.ok(recs.some((r) => r.type === "PlaybookDayScored" && r.payload.score !== 0 && r.payload.score !== null));
  assert.ok(recs.some((r) => r.type === "ArmDayScored"));
  assert.equal(sum.signals, 3);
  assert.equal(sum.headHash, recs.at(-1)?.hash);
});

test("the same inputs produce a byte-identical ledger", () => {
  const a = runReplay(baseOpts({ ledgerPath: tmpPath() })), b = runReplay(baseOpts({ ledgerPath: tmpPath() }));
  assert.equal(readFileSync(a.ledgerPath, "utf8"), readFileSync(b.ledgerPath, "utf8"));
  assert.equal(a.headHash, b.headHash);
});

test("a source that reads the future aborts the run and leaves no ledger", () => {
  const peek: SignalSource = { playbookId: "peek", playbookHash: "h", emit: (v) => { v.bar(A, LAST); return []; } };
  const p = tmpPath();
  assert.throws(() => runReplay(baseOpts({ sources: [peek], ledgerPath: p })), ReplayAbortedError);
  assert.equal(existsSync(p) || existsSync(p + ".tmp"), false);
});

test("ineligible drafts are recorded as rejected, not dropped", () => {
  const bad = { ...draft(A), exit: { maxHoldDays: 99, stopLossPct: null, takeProfitPct: null } };
  const src = fixedSource("fx", { "2025-03-03": [draft(GEM), bad, draft(B)] });
  const sum = runReplay(baseOpts({ sources: [src] }));
  const rej = readLedger(sum.ledgerPath).flatMap((r) => (r.type === "SignalRejected" ? [r.payload] : []));
  assert.deepEqual(rej.map((r) => [r.code, r.reason]), [[A, "INVALID_EXIT"], [GEM, "NOT_MAIN_BOARD"]]);
  assert.equal(sum.rejected, 2);
  assert.equal(sum.signals, 1);
});

test("Review Focus 3: a signal on the last stored day stays pending", () => {
  const src = fixedSource("fx", { [LAST]: [draft(A)] });
  const sum = runReplay(baseOpts({ sources: [src] }));
  const recs = readLedger(sum.ledgerPath);
  const sig = recs.find((r) => r.type === "SignalEmitted");
  assert.ok(sig?.type === "SignalEmitted" && sig.payload.decisionDate === "2025-03-12");
  assert.equal(recs.some((r) => r.type === "OutcomeSettled"), false);
  assert.equal(recs.some((r) => r.type === "PlaybookDayScored" && r.payload.decisionDate === "2025-03-12"), false);
  assert.ok(sum.pending >= 1);
});

test("a range touching hidden roles is refused before any file is written", () => {
  const ruler: Ruler = { ...testRuler, split: { ...testRuler.split, historyEnd: "2025-03-05", embargoTradingDays: 1 } };
  const p = tmpPath();
  assert.throws(() => runReplay(baseOpts({ ruler, ledgerPath: p, start: "2025-03-03", end: "2025-03-05" })), HiddenRoleRangeError);
  assert.equal(existsSync(p) || existsSync(p + ".tmp"), false);
  // Hidden roles also need a freeze lock covering every source (E1, design 11.5).
  const lock = { schema: "playbook-lock/1" as const, batchId: "b", batchHash: "h", featureLibrary: "f", stateRulesVersion: "s",
    playbooks: [{ playbookId: "fx", playbookHash: "hash-fx" }], confirmedBy: "t", confirmedOn: "2025-01-01" };
  const ok = runReplay(baseOpts({ ruler, start: "2025-03-03", end: "2025-03-05", allowHiddenRoles: true, lock }));
  assert.equal(readLedger(ok.ledgerPath).at(-1)?.type, "RunCompleted");
});

test("fold verification catches a changed day score", () => {
  const recs = readLedger(runReplay(baseOpts()).ledgerPath);
  const i = recs.findIndex((r) => r.type === "PlaybookDayScored" && r.payload.score !== 0);
  const rec = recs[i];
  assert.ok(rec?.type === "PlaybookDayScored");
  const tampered = recs.map((r, j) => (j === i && r.type === "PlaybookDayScored" ? { ...r, payload: { ...r.payload, score: 0.5 } } : r));
  const res = verifyFold(tampered, testRuler);
  assert.equal(res.ok, false);
  assert.ok(res.mismatches.length > 0);
  assert.equal(verifyFold(recs, { ...testRuler, id: "other", slotsPerPlaybook: 3 }).ok, false);
});

test("demo source follows the strong portfolio", () => {
  const s = store();
  const src = DEMO_SOURCES.get("demo:limit-up-follow");
  assert.ok(src);
  for (const t of ["2025-03-03", "2025-03-05", "2025-03-07"]) {
    const view = asOf(s, t);
    const drafts = src.emit(view);
    assert.deepEqual(drafts.map((d) => d.code).sort(), strongPortfolio(view));
    assert.ok(drafts.every((d) => d.exit.maxHoldDays === 1 && d.priority === view.bar(d.code)?.amount));
  }
  assert.deepEqual(strongPortfolio(asOf(s, "2025-03-03")), [A, B]);
});

test("the demo source replays end to end", () => {
  const src = DEMO_SOURCES.get("demo:limit-up-follow") as SignalSource;
  const sum = runReplay(baseOpts({
    sources: [src],
    armRegistrations: [{ armId: "all", kind: "LITERAL", shares: [{ state: "UNKNOWN", playbookId: src.playbookId, share: 1 }], holdDays: null }],
  }));
  assert.ok(sum.signals >= 3 && sum.settled >= 2);
  assert.deepEqual(verifyFold(readLedger(sum.ledgerPath), testRuler), { ok: true, mismatches: [] });
});

test("fix: duplicate drafts and non-finite priorities are rejected, not double counted", () => {
  const src = fixedSource("fx", { "2025-03-03": [draft(A, 3), draft(A, 4), draft(B, Number.NaN)] });
  const sum = runReplay(baseOpts({ sources: [src] }));
  const recs = readLedger(sum.ledgerPath);
  const rej = recs.flatMap((r) => (r.type === "SignalRejected" ? [[r.payload.code, r.payload.reason]] : []));
  assert.deepEqual(rej, [[A, "DUPLICATE_SIGNAL"], [B, "INVALID_PRIORITY"]]);
  assert.equal(sum.signals, 1);
  assert.equal(recs.filter((r) => r.type === "OutcomeSettled").length, 1);
});

test("fix: two sources with one playbookId are refused before a ledger exists", () => {
  const p = tmpPath();
  const s1 = fixedSource("same", {}), s2 = fixedSource("same", {});
  assert.throws(() => runReplay(baseOpts({ sources: [s1, s2], ledgerPath: p })), /share a playbookId/);
  assert.equal(existsSync(p) || existsSync(p + ".tmp"), false);
});

test("fix: fold verification catches a missing or extra day record", () => {
  const recs = readLedger(runReplay(baseOpts()).ledgerPath);
  const i = recs.findIndex((r) => r.type === "PlaybookDayScored" && r.payload.score !== 0);
  assert.ok(i >= 0);
  assert.equal(verifyFold(recs.filter((_, j) => j !== i), testRuler).ok, false);
  assert.equal(verifyFold([...recs, recs[i]!], testRuler).ok, false);
});
