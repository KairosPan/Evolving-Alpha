// Shared synthetic world for the stepDay and CLI tests. All data here is synthetic.
import type { DailyBar, IsoDate } from "#data/types.ts";
import { storeFromBars } from "#data/store.ts";
import type { DailyStore } from "#data/store.ts";
import { buildSplit } from "#data/split.ts";
import { createStateLabeler } from "#features/state-labeler.ts";
import type { LedgerEvent, LedgerRecord } from "#ledger/types.ts";
import type { PlaybookBatch, PlaybookDef } from "#playbooks/types.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { addendumHash } from "#evolution/config.ts";
import { rulerV1Hash } from "#evaluation/ruler-v1.ts";
import type { RulerV1 } from "#evaluation/ruler-v1.ts";
import { SHADOW_EXECUTION } from "#evolution/execution-port.ts";
import { storeFactsSource } from "#evolution/facts.ts";
import type { ReplayEvidencePort } from "#evolution/replay-evidence.ts";
import type { Ports } from "#evolution/step-day.ts";
import { encodeSegment } from "#evolution/verify.ts";
import { pinStore } from "#evolution/runner-ports.ts";
import { storeRevisionSource } from "#evolution/revision.ts";
import { bar, sec } from "../../data/test/helpers.ts";

export const A = "sh600010", B = "sh600011", GEM = "sz300750";

export function weekdays(from: IsoDate, to: IsoDate): IsoDate[] {
  const out: IsoDate[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/** Forward days (after r0's historyEnd 2026-11-27): ten data days before the genesis day, then 30 runner days. */
export const CALENDAR = weekdays("2027-01-04", "2027-12-31");
export const DAYS = CALENDAR.slice(0, 41);
export const GENESIS = DAYS[10]!; // 2027-01-18
export const FORWARD = DAYS.slice(11);
/** Split calendar reaching back over the r0 history, so DEV dates resolve to a role. */
export const SPLIT_DAYS = weekdays("2024-01-02", "2027-12-31");

function path(code: string, limitUpOn: IsoDate[] = []): DailyBar[] {
  let pc = 1000;
  return DAYS.map((d) => {
    const up = limitUpOn.includes(d);
    const c = up ? Math.floor((pc * 110 + 50) / 100) : Math.round(pc * 1.01);
    const b = bar(code, d, { o: up ? Math.round(pc * 1.05) : pc, h: c, l: Math.min(pc, c) - 5, c, pc });
    pc = c;
    return b;
  });
}
export const ROWS: DailyBar[] = [
  ...path(A, ["2027-01-05", "2027-01-12", "2027-01-20", "2027-02-02", "2027-02-10", "2027-02-22"]),
  ...path(B, ["2027-01-06", "2027-01-07", "2027-01-14", "2027-01-27", "2027-02-04", "2027-02-16"]),
  ...path(GEM),
];
export const SECS = [sec(A), sec(B), sec(GEM)];

export const def = (id: string, exit: PlaybookDef["exit"]): PlaybookDef => ({
  id, family: id.slice(0, 3), title: "t", sources: ["P0001"], dataTier: "D", allowedStates: ["REPAIR", "EXPANSION", "UNKNOWN"], params: { minBoards: 1 },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit, priority: { feature: "consecutive_boards" }, notes: "",
});
export const BATCH: PlaybookBatch = {
  schema: "playbook-batch/1", batchId: "b-runner",
  playbooks: [def("R05-D-a", { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null }), def("R06-D-b", { maxHoldDays: 3, stopLossPct: null, takeProfitPct: 0.005 })],
};

const stores = new Map<IsoDate, DailyStore>();
export function storeUpTo(D: IsoDate): DailyStore {
  let s = stores.get(D);
  if (s === undefined) {
    s = storeFromBars(ROWS.filter((r) => r.date <= D), SECS, CALENDAR);
    stores.set(D, s);
  }
  return s;
}

const noG1 = (): never => { throw new Error("no G1 expected in this test"); };
export const NO_REPLAY: ReplayEvidencePort = { activationEvidence: noG1, localEvidence: noG1, globalEvidence: noG1 };

/**
 * NO_REPLAY, except that a local change (e.g. the monthly subtraction scan's ablate, E4 Task 13) gets empty evidence and
 * is vetoed at G1: for runner tests that cross a month end but are not about the subtraction scan.
 */
export const EMPTY_LOCAL_REPLAY: ReplayEvidencePort = {
  ...NO_REPLAY,
  localEvidence(p, _old, _new, records, trialIndex) {
    const started = records.findLast((r) => r.type === "SegmentStarted");
    if (started?.type !== "SegmentStarted") throw new Error("G1 needs the runner day's SegmentStarted");
    const none = { challenger: [], incumbent: [] };
    return {
      input: { val: none, valConservative: none, sealed: [], trialIndex, neighborMeans: [], byState: [], screens: { pass: true }, valCounts: { days: 0, signals: 0, filled: 0, unfillable: 0 } },
      sealedAccess: { proposalId: p.proposalId, scope: p.scope, roles: ["SEALED"], ranges: [], date: started.payload.date }, ledgers: [], heads: {},
    };
  },
};

export function makePorts(config: EvolutionConfig, D: IsoDate, over: Partial<Ports> = {}): Ports {
  const store = pinStore(storeUpTo(D), D);
  const next = (d: IsoDate): IsoDate => {
    const n = store.nextTradingDay(d);
    if (n === null) throw new Error(`no trading day after ${d}`);
    return n;
  };
  return {
    facts: storeFactsSource({ store, ruler: config.ruler, rulerHash: config.rulerHash, profile: config.profile, labeler: createStateLabeler(store), env: "shadow", referenceAfter: GENESIS }),
    replay: NO_REPLAY, execution: SHADOW_EXECUTION, split: buildSplit(SPLIT_DAYS, config.ruler.split),
    nextTradingDay: next, prevTradingDay: (d) => store.prevTradingDay(d), decisionDayIndex: (d) => CALENDAR.indexOf(d),
    devLedger: [], datasetHash: store.datasetHash,
    revision: storeRevisionSource({ store, ruler: config.ruler, rulerHash: config.rulerHash, profile: config.profile }), ...over,
  };
}

/** Appends events to an in-memory chain exactly as the segment writer would. */
export function appendTo(records: LedgerRecord[], events: readonly LedgerEvent[]): LedgerRecord[] {
  const last = records[records.length - 1];
  const { records: added } = encodeSegment(events, last?.hash ?? "0".repeat(64), (last?.seq ?? 0) + 1);
  records.push(...added);
  return added;
}

/** §8.7 tests: `base` with a changed r1 and its addenda chain re-bound to it (what the user signs). */
export function revisedConfig(base: EvolutionConfig, patch: Partial<RulerV1>): EvolutionConfig {
  const ruler = { ...structuredClone(base.ruler), ...patch } as RulerV1;
  const rulerHash = rulerV1Hash(ruler);
  const addendum = { ...base.addendum, parentRulerHash: rulerHash };
  const addendum4 = { ...base.addendum4, parentAddendumHash: addendumHash(addendum) };
  const addendum5 = base.addendum5 === null ? null : { ...base.addendum5, parentAddendumHash: addendumHash(addendum4) };
  return {
    ...base, ruler, rulerHash, addendum, addendumHash: addendumHash(addendum), addendum4, addendum4Hash: addendumHash(addendum4),
    addendum5, addendum5Hash: addendum5 === null ? null : addendumHash(addendum5),
  };
}
