import { test } from "node:test";
import assert from "node:assert/strict";
import type { Code, DailyBar, IsoDate } from "#data/types.ts";
import type { DailyStore } from "#data/store.ts";
import { FutureDataAccessError } from "#data/as-of-view.ts";
import { MarketFeatureCache } from "#features/market.ts";
import { STATE_RULES_V1, classifySeries, stateRulesVersion } from "#features/state-rules.ts";
import type { StateRules } from "#features/state-rules.ts";
import { createStateLabeler } from "#features/state-labeler.ts";
import { bar, sec } from "../../data/test/helpers.ts";
import { scenario } from "../../replay/test/fixtures.ts";

// 101 weekdays from 2025-01-06 (index 0..100).
const DAYS: IsoDate[] = (() => {
  const out: IsoDate[] = [];
  for (let t = Date.UTC(2025, 0, 6); out.length < 101; t += 86_400_000) {
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
})();
const N = DAYS.length;
const code = (i: number): Code => `sh6${String(i).padStart(5, "0")}`;
const range = (from: number, n: number): Code[] => Array.from({ length: n }, (_, i) => code(from + i));
const G = [range(0, 5), range(5, 5)]; // alternating base "strong" groups
const P = [range(10, 65), range(75, 65)]; // ignition-day limit-up groups
const L = range(140, 25); // early limit-down group
const ALL = range(0, 165);
const RULES: StateRules = { ...structuredClone(STATE_RULES_V1), minUniverse: 1, minWindowDays: 1 };

const FLAT = { o: 10000, h: 10000, l: 10000, c: 10000, pc: 10000 };
const LIMIT_UP = { o: 10200, h: 11000, l: 10100, c: 11000, pc: 10000 };
const ret = (c: number) => ({ o: 10000, h: Math.max(10000, c), l: Math.min(10000, c), c, pc: 10000 });

/**
 * Days 2-4: a RETREAT shock (limit-down wave, strong stocks -12%) establishing RETREAT immediately; then quiet
 * days (strong stocks -1.5%, nothing triggers) so a whole-history machine stays in RETREAT; then three ignition
 * days (97 base, 98: P0 limit-up, 99: P1 limit-up with P0 +0.5%, 100: P0 limit-up with P1 +0.5%).
 * A 61-day window starts UNKNOWN so IGNITION (allowed from UNKNOWN, not from RETREAT) is confirmed on day 100.
 */
function rowsFor(): DailyBar[] {
  const rows: DailyBar[] = [];
  for (let i = 0; i < N; i++) {
    const d = DAYS[i] as IsoDate;
    const spec = new Map<Code, { o: number; h: number; l: number; c: number; pc: number }>();
    if (i <= 97) {
      for (const c of G[i % 2] as Code[]) spec.set(c, LIMIT_UP);
      const prevG = G[(i + 1) % 2] as Code[]; // strong yesterday (limit-up on i-1), moves today
      for (const c of prevG) spec.set(c, ret(i >= 2 && i <= 4 ? 8800 : 9850));
      if (i >= 2 && i <= 4) for (const c of L) spec.set(c, { o: 9500, h: 9500, l: 9000, c: 9000, pc: 10000 });
    } else if (i === 98) {
      for (const c of P[0] as Code[]) spec.set(c, LIMIT_UP);
      for (const c of G[(i + 1) % 2] as Code[]) spec.set(c, ret(9850));
    } else {
      const up = P[i % 2 === 1 ? 1 : 0] as Code[], down = P[i % 2 === 1 ? 0 : 1] as Code[];
      for (const c of up) spec.set(c, LIMIT_UP);
      for (const c of down) spec.set(c, ret(10050));
    }
    for (const c of ALL) rows.push(bar(c, d, spec.get(c) ?? FLAT));
  }
  return rows;
}
const ROWS = rowsFor();
const storeFrom = (start: number) =>
  scenario(ROWS.filter((b) => b.date >= (DAYS[start] as IsoDate)), { securities: ALL.map((c) => sec(c)), days: DAYS.slice(start) });

test("a label depends only on the last 61 trading days", () => {
  const last = DAYS[N - 1] as IsoDate;
  const full = storeFrom(0);
  const labels = [0, 30, N - 61].map((start) => createStateLabeler(storeFrom(start), RULES).label(last));
  const lf = createStateLabeler(full, RULES).label(last);
  assert.equal(lf.state, "IGNITION"); // not vacuous: the window really reaches a non-UNKNOWN state
  assert.equal(lf.candidate, "IGNITION");
  assert.equal(lf.ruleVersion, stateRulesVersion(RULES));
  for (const l of labels) assert.deepEqual(l, lf); // same label whatever history precedes the window
  // The label is the last item of classifySeries over exactly that window.
  const cache = new MarketFeatureCache(full);
  const win = classifySeries(DAYS.slice(-61).map((d) => cache.get(d)), RULES).at(-1)!;
  assert.deepEqual({ state: lf.state, candidate: lf.candidate }, win);
  // Negative control: a whole-history state machine sits in RETREAT (memory from before the window), so it disagrees.
  const whole = classifySeries(DAYS.map((d) => cache.get(d)), RULES);
  assert.equal(whole[2]?.state, "RETREAT");
  assert.equal(whole.at(-1)?.state, "RETREAT");
  assert.notEqual(whole.at(-1)?.state, lf.state);
});

test("a label early in a short store uses what history there is", () => {
  const first = createStateLabeler(storeFrom(0), RULES).label(DAYS[2] as IsoDate);
  assert.equal(first.state, "RETREAT");
  assert.throws(() => createStateLabeler(storeFrom(10), RULES).label(DAYS[5] as IsoDate), RangeError);
  assert.throws(() => createStateLabeler(storeFrom(0), RULES).label("2025-01-11"), RangeError); // a Saturday
});

/** Counts codesOn reads per date (every per-day feature computation reads the universe of that day). */
function spy(store: DailyStore): { store: DailyStore; reads: Map<IsoDate, number> } {
  const reads = new Map<IsoDate, number>();
  const proxy = new Proxy(store, {
    get(t, p) {
      if (p === "codesOn") return (d: IsoDate) => { reads.set(d, (reads.get(d) ?? 0) + 1); return t.codesOn(d); };
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { store: proxy, reads };
}

test("labelling every day computes each day's market features exactly once, through the shared cache", () => {
  // Baseline: reads of one feature computation per day.
  const base = spy(storeFrom(0));
  const baseCache = new MarketFeatureCache(base.store);
  for (const d of DAYS) baseCache.get(d);
  assert.ok((base.reads.get(DAYS[50] as IsoDate) ?? 0) >= 1);

  const s = spy(storeFrom(0));
  const cache = new MarketFeatureCache(s.store);
  const labeler = createStateLabeler(s.store, RULES, cache);
  for (const d of DAYS) labeler.label(d);
  assert.deepEqual(s.reads, base.reads); // identical per-date reads to computing each day exactly once
  const total = [...s.reads.values()].reduce((a, b) => a + b, 0);
  for (const d of DAYS) cache.get(d); // the labeler filled the very cache it was given
  assert.equal([...s.reads.values()].reduce((a, b) => a + b, 0), total);
  // Relabelling does not recompute either.
  labeler.label(DAYS[N - 1] as IsoDate);
  assert.equal([...s.reads.values()].reduce((a, b) => a + b, 0), total);
});

test("labelling past the last data day throws FutureDataAccessError", () => {
  assert.throws(() => createStateLabeler(storeFrom(0), RULES).label("2030-01-01"), FutureDataAccessError);
});
