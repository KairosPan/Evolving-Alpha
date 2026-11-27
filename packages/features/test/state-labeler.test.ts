import { test } from "node:test";
import assert from "node:assert/strict";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { FutureDataAccessError } from "#data/as-of-view.ts";
import { MarketFeatureCache } from "#features/market.ts";
import { STATE_RULES_V1, classifySeries, stateRulesVersion } from "#features/state-rules.ts";
import type { StateRules } from "#features/state-rules.ts";
import { createStateLabeler } from "#features/state-labeler.ts";
import { bar, sec } from "../../data/test/helpers.ts";
import { scenario } from "../../replay/test/fixtures.ts";

// 80 weekdays from 2025-01-06.
const DAYS: IsoDate[] = Array.from({ length: 80 }, (_, i) => {
  const d = new Date(Date.UTC(2025, 0, 6 + i + 2 * Math.floor(i / 5)));
  return d.toISOString().slice(0, 10);
});
const CODES = ["sh600010", "sh600020", "sh600030"];
const RULES: StateRules = { ...structuredClone(STATE_RULES_V1), minUniverse: 1, minWindowDays: 1 };

/** Three flat stocks; `early` extra days of limit-up streaks on sh600020 only in the first `early` days. */
function build(earlyBoards: boolean) {
  const rows: DailyBar[] = [];
  DAYS.forEach((d, i) => {
    for (const c of CODES) {
      const up = c === "sh600020" && (earlyBoards ? i < 15 : false) || (c === "sh600030" && i >= 70 && i % 2 === 0);
      rows.push(up
        ? bar(c, d, { o: 10200, h: 11000, l: 10100, c: 11000, pc: 10000 })
        : bar(c, d, { o: 10000, h: 10050, l: 9950, c: 10000, pc: 10000 }));
    }
  });
  return scenario(rows, { securities: CODES.map((c) => sec(c)), days: DAYS });
}

test("a label depends only on the last 61 trading days", () => {
  const a = build(true), b = build(false);
  const last = DAYS[79] as IsoDate;
  // The earlier history really differs ...
  assert.notDeepEqual(new MarketFeatureCache(a).get(DAYS[5] as IsoDate), new MarketFeatureCache(b).get(DAYS[5] as IsoDate));
  // ... but the last 61 days (index 19..79) are identical, so the final label is too.
  const la = createStateLabeler(a, RULES).label(last), lb = createStateLabeler(b, RULES).label(last);
  assert.deepEqual(la, lb);
  assert.equal(la.ruleVersion, stateRulesVersion(RULES));
  // The label is the last item of classifySeries over exactly that window.
  const cache = new MarketFeatureCache(a);
  const expected = classifySeries(DAYS.slice(-61).map((d) => cache.get(d)), RULES).at(-1)!;
  assert.deepEqual({ state: la.state, candidate: la.candidate }, expected);
});

test("labels reuse cached market features and handle the start of the store", () => {
  const store = build(true);
  const cache = new MarketFeatureCache(store);
  const labeler = createStateLabeler(store, RULES, cache);
  const first = labeler.label(DAYS[0] as IsoDate);
  assert.equal(first.date, DAYS[0]);
  assert.equal(first.state, "UNKNOWN");
  for (const d of DAYS) labeler.label(d);
  assert.equal(cache.get(DAYS[40] as IsoDate), cache.get(DAYS[40] as IsoDate)); // same object: computed once
});

test("labelling past the last data day throws FutureDataAccessError", () => {
  const store = build(false);
  assert.throws(() => createStateLabeler(store, RULES).label("2030-01-01"), FutureDataAccessError);
});
