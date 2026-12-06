import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { storeFromBars } from "#data/store.ts";
import { RULER_R0_DRAFT, rulerHash } from "#evaluation/ruler.ts";
import type { Ruler } from "#evaluation/ruler.ts";
import type { StateLabeler } from "#features/state-labeler.ts";
import { LedgerWriter, readLedger } from "#ledger/ledger.ts";
import type { LedgerEvent, LedgerRecord, MarketState } from "#ledger/types.ts";
import { compilePlaybook } from "#playbooks/compile.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { registrySources } from "#replay/playbook-source.ts";
import { runReplay } from "#replay/driver.ts";
import { FactsDateError, foldPending, storeFactsSource } from "#evolution/facts.ts";
import { bar, sec } from "../../data/test/helpers.ts";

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
const LAST = "2025-04-04";
const LONG = "2025-04-30";
const DATA_DAYS = CALENDAR.filter((d) => d <= LONG);
const FIRST = DATA_DAYS[0] as IsoDate;
const CUTOFF = "2025-03-24"; // signals up to here have every baseline resolved before LAST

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
const ROWS = [
  ...path(A, ["2025-03-03", "2025-03-12", "2025-03-20"]),
  ...path(B, ["2025-03-03", "2025-03-05", "2025-03-14", "2025-03-27", "2025-04-02"]),
  ...path(GEM),
];
const SECS = [sec(A), sec(B), sec(GEM)];
const storeUpTo = (D: IsoDate) => storeFromBars(ROWS.filter((r) => r.date <= D), SECS, CALENDAR);
const fullStore = storeUpTo(LAST);

const ruler: Ruler = { ...RULER_R0_DRAFT, split: { ...RULER_R0_DRAFT.split, historyStart: "2025-02-26", historyEnd: "2025-12-31", embargoTradingDays: 3 } };

const def = (id: string, exit: PlaybookDef["exit"]): PlaybookDef => ({
  id, family: id.slice(0, 3), title: "t", sources: ["P0001"], dataTier: "D", allowedStates: ["REPAIR", "EXPANSION"], params: { minBoards: 1 },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit, priority: { feature: "consecutive_boards" }, notes: "",
});
// The second playbook leaves at the first +0.5% close of a three-day hold, so its outcome is final before its baseline is.
const reg = buildRegistry({
  schema: "playbook-batch/1", batchId: "b-facts",
  playbooks: [def("R05-D-a", { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null }), def("R06-D-b", { maxHoldDays: 3, stopLossPct: null, takeProfitPct: 0.005 })],
});
const compiled = reg.entries.flatMap((e) => (e.compiled === null ? [] : [e.compiled]));
const labeler: StateLabeler = {
  ruleVersion: "fixed-v1",
  label: (date) => ({ date, state: (date >= "2025-03-10" && date <= "2025-03-18" ? "EXPANSION" : "REPAIR") as MarketState, candidate: "HOLD", ruleVersion: "fixed-v1" }),
};

const dir = mkdtempSync(join(tmpdir(), "facts-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

const source = (store: ReturnType<typeof storeUpTo>) =>
  storeFactsSource({ store, ruler, rulerHash: rulerHash(ruler), profile: "base", labeler, env: "shadow" });

/** Runs the daily steps from the first day through `last`, folding the accumulated ledger before each step. */
function dailySteps(last: IsoDate, name: string): { records: LedgerRecord[]; perDay: Map<IsoDate, ReturnType<ReturnType<typeof source>["factsFor"]>> } {
  const writer = LedgerWriter.create(join(dir, `${name}.jsonl`));
  const records: LedgerRecord[] = [];
  const perDay = new Map<IsoDate, ReturnType<ReturnType<typeof source>["factsFor"]>>();
  try {
    for (const D of DATA_DAYS.filter((d) => d <= last)) {
      const store = storeUpTo(D);
      const f = source(store).factsFor(D, compiled, foldPending(records, (d) => store.nextTradingDay(d)), compiled);
      perDay.set(D, f);
      const events: LedgerEvent[] = [
        ...f.signals.map((payload): LedgerEvent => ({ type: "SignalEmitted", payload })),
        ...f.outcomes.map((payload): LedgerEvent => ({ type: "OutcomeSettled", payload })),
        ...f.playbookDays.map((payload): LedgerEvent => ({ type: "PlaybookDayScored", payload })),
        ...f.referenceDays.map((payload): LedgerEvent => ({ type: "ArmDayScored", payload })),
      ];
      for (const e of events) records.push(writer.append(e));
    }
  } finally {
    writer.abort();
  }
  return { records, perDay };
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function replayLedger(last: IsoDate, name: string): LedgerRecord[] {
  const replayPath = join(dir, `${name}.jsonl`);
  runReplay({
    store: storeUpTo(last), ruler, sources: registrySources(reg), start: FIRST, end: last, profile: "base", ledgerPath: replayPath,
    env: "shadow", stateLabeler: labeler, referenceArm: true, allowHiddenRoles: true,
    lock: { schema: "playbook-lock/1", batchId: reg.batchId, batchHash: reg.batchHash, featureLibrary: "x", stateRulesVersion: "fixed-v1",
      playbooks: compiled.map((c) => ({ playbookId: c.playbookId, playbookHash: c.playbookHash })), confirmedBy: "t", confirmedOn: "2025-01-01" },
  });
  return readLedger(replayPath);
}

test("ten daily steps produce the same signals, outcomes and day scores as one replay", () => {
  const replay = replayLedger(LAST, "replay");
  const { records: daily } = dailySteps(LAST, "daily");

  // The snapshot id names the dataset the signal was read from, so it legitimately differs under truncation.
  const sigs = (rs: readonly LedgerRecord[]) => rs.flatMap((r) => (r.type === "SignalEmitted" && r.payload.signalDate <= CUTOFF ? [{ ...r.payload, snapshotId: "" }] : []))
    .sort((x, y) => cmp(x.signalId, y.signalId));
  const outs = (rs: readonly LedgerRecord[], keep: Set<string>) => rs.flatMap((r) => (r.type === "OutcomeSettled" && keep.has(r.payload.signalId) ? [r.payload] : []))
    .sort((x, y) => cmp(x.signalId, y.signalId));
  const days = (rs: readonly LedgerRecord[]) => rs.flatMap((r) => (r.type === "PlaybookDayScored" && r.payload.decisionDate <= "2025-03-25" ? [r.payload] : []))
    .sort((x, y) => cmp(`${x.playbookHash}|${x.decisionDate}`, `${y.playbookHash}|${y.decisionDate}`));
  const refs = (rs: readonly LedgerRecord[]) => rs.flatMap((r) => (r.type === "ArmDayScored" && r.payload.decisionDate <= "2025-03-25" ? [r.payload] : []))
    .sort((x, y) => cmp(x.decisionDate, y.decisionDate));

  const replaySigs = sigs(replay);
  assert.ok(replaySigs.length >= 6, "the scenario should produce signals from both playbooks");
  assert.deepEqual(sigs(daily), replaySigs);
  const keep = new Set(replaySigs.map((s) => s.signalId));
  const replayOuts = outs(replay, keep);
  assert.equal(replayOuts.length, keep.size, "every early signal settles");
  assert.ok(replayOuts.some((o) => o.status === "FILLED" && o.b !== null), "baselines are attached");
  assert.deepEqual(outs(daily, keep), replayOuts);
  const replayDays = days(replay);
  assert.ok(replayDays.length >= 20 && replayDays.some((d) => d.score !== 0 && d.score !== null) && replayDays.some((d) => d.score === 0));
  assert.deepEqual(days(daily), replayDays);
  const replayRefs = refs(replay);
  assert.ok(replayRefs.length >= 10);
  assert.deepEqual(refs(daily), replayRefs);
  // Each outcome and each day score is written exactly once.
  const once = (rs: readonly LedgerRecord[], type: string, key: (r: LedgerRecord) => string) => {
    const keys = rs.filter((r) => r.type === type).map(key);
    return keys.length === new Set(keys).size;
  };
  assert.ok(once(daily, "OutcomeSettled", (r) => (r.type === "OutcomeSettled" ? r.payload.signalId : "")));
  assert.ok(once(daily, "PlaybookDayScored", (r) => (r.type === "PlaybookDayScored" ? `${r.payload.playbookHash}|${r.payload.decisionDate}` : "")));
  assert.ok(once(daily, "ArmDayScored", (r) => (r.type === "ArmDayScored" ? r.payload.decisionDate : "")));
});

test("facts refuse a date other than the last stored day", () => {
  const store = storeUpTo("2025-03-12");
  assert.throws(() => source(store).factsFor(store.prevTradingDay(store.lastDate) as IsoDate, compiled, foldPending([]), compiled), FactsDateError);
  assert.throws(() => source(store).factsFor("2025-03-13", compiled, foldPending([]), compiled), FactsDateError);
});

test("a signal on the last day stays pending and is settled on a later day", () => {
  const sigDay = "2025-03-03"; // both playbooks signal here
  const early = dailySteps(sigDay, "early");
  const day0 = early.perDay.get(sigDay)!;
  assert.ok(day0.signals.length >= 2);
  assert.deepEqual(day0.outcomes, []);
  const ids = new Set(day0.signals.map((s) => s.signalId));
  const settledOn = [...dailySteps("2025-03-12", "later").perDay].flatMap(([d, f]) => f.outcomes.filter((o) => ids.has(o.signalId)).map((o) => [d, o.signalId] as const));
  assert.equal(settledOn.length, ids.size, "each signal is settled once");
  assert.ok(settledOn.every(([d]) => d > sigDay));
  assert.equal(new Set(settledOn.map(([, id]) => id)).size, ids.size);
});

test("foldPending keeps what is unsettled or unscored and resolves a null decisionDate with nextDay", () => {
  // Drop the latest day scores so some settled signals are still unscored.
  const records = dailySteps("2025-03-20", "fold").records.filter((r) => !(r.type === "PlaybookDayScored" && r.payload.decisionDate >= "2025-03-13"));
  const next = (d: IsoDate) => fullStore.nextTradingDay(d);
  const book = foldPending(records, next);
  const emittedSigs = records.flatMap((r) => (r.type === "SignalEmitted" ? [r.payload] : []));
  const settledIds = new Set(records.flatMap((r) => (r.type === "OutcomeSettled" ? [r.payload.signalId] : [])));
  const kept = new Set(book.signals.map((s) => s.signalId));
  const scored = (s: (typeof emittedSigs)[number]) => book.scoredDays.has(`${s.playbookHash}|${s.decisionDate}`);
  assert.ok(emittedSigs.some((s) => !settledIds.has(s.signalId)), "scenario has unsettled signals");
  assert.ok(emittedSigs.some((s) => settledIds.has(s.signalId) && !scored(s)), "scenario has settled but unscored signals");
  assert.ok(emittedSigs.some((s) => settledIds.has(s.signalId) && scored(s)), "scenario has fully done signals");
  for (const s of emittedSigs) {
    const done = settledIds.has(s.signalId) && scored(s);
    assert.equal(kept.has(s.signalId), !done, `${s.signalId} retention`);
    if (kept.has(s.signalId) && settledIds.has(s.signalId)) assert.ok(book.outcomes.has(s.signalId));
  }
  // Signals emitted with decisionDate null: only nextDay lets the fold see that they are done.
  const nulled = records.map((r): LedgerRecord => (r.type === "SignalEmitted" ? { ...r, payload: { ...r.payload, decisionDate: null } } : r));
  assert.deepEqual(foldPending(nulled, next).signals.map((s) => s.signalId), book.signals.map((s) => s.signalId));
  assert.ok(foldPending(nulled).signals.length > book.signals.length);
});

test("a definition entering emitting today owes no zero score; an existing one without signals does", () => {
  const D = "2025-03-07"; // no signal on 2025-03-06, so decision day D has no signals for anyone
  const x = compilePlaybook(def("R07-D-x", { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null }));
  const before = dailySteps("2025-03-06", "enter");
  const store = storeUpTo(D);
  const f = source(store).factsFor(D, [...compiled, x], foldPending(before.records, (d) => store.nextTradingDay(d)), compiled);
  const onD = f.playbookDays.filter((p) => p.decisionDate === D);
  assert.deepEqual(onD.map((p) => p.playbookHash).sort(), compiled.map((c) => c.playbookHash).sort());
  assert.ok(onD.every((p) => p.status === "SCORED" && p.score === 0));
  assert.ok(!f.playbookDays.some((p) => p.playbookHash === x.playbookHash));
});

test("a reference day left unscored far back is still scored, never dropped", () => {
  const store = fullStore;
  const decisionDays = DATA_DAYS.filter((d) => d > FIRST && d <= LAST);
  const old = "2025-03-05";
  const scoredDays = new Set(decisionDays.filter((d) => d !== old).map((d) => `arm:reference-pool|${d}`));
  const f = source(store).factsFor(LAST, compiled, { signals: [], outcomes: new Map(), scoredDays }, compiled);
  assert.ok(decisionDays.indexOf(LAST) - decisionDays.indexOf(old) > ruler.maxHoldDays + ruler.referenceHoldDays + 5);
  assert.deepEqual(f.referenceDays.map((r) => r.decisionDate), [old]);
});

test("an earlier unscored reference day is scored although a later one is already scored", () => {
  const decisionDays = DATA_DAYS.filter((d) => d > FIRST && d <= LAST);
  const scoredDays = new Set(decisionDays.filter((d) => d > "2025-03-05").map((d) => `arm:reference-pool|${d}`));
  const f = source(fullStore).factsFor(LAST, compiled, { signals: [], outcomes: new Map(), scoredDays }, compiled);
  assert.deepEqual(f.referenceDays.map((r) => r.decisionDate), decisionDays.filter((d) => d <= "2025-03-05"));
});

test("outcomes held back at the tail are emitted later with the same b as a longer replay", () => {
  const longReplay = replayLedger(LONG, "replay-long");
  const outsOf = (rs: readonly LedgerRecord[]) => new Map(rs.flatMap((r) => (r.type === "OutcomeSettled" ? [[r.payload.signalId, r.payload] as const] : [])));
  const atLast = outsOf(dailySteps(LAST, "tail-last").records);
  const atLong = outsOf(dailySteps(LONG, "tail-long").records);
  const expected = outsOf(longReplay);
  const late = [...expected.keys()].filter((id) => !atLast.has(id));
  assert.ok(late.length >= 2, "some outcomes are not final at LAST");
  assert.ok(late.some((id) => expected.get(id)!.b !== null));
  for (const id of late) assert.deepEqual(atLong.get(id), expected.get(id));
  for (const [id, o] of atLast) assert.deepEqual(o, expected.get(id)); // already-emitted ones are never changed
});
