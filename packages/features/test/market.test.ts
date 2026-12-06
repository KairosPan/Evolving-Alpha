import { test } from "node:test";
import assert from "node:assert/strict";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { FutureDataAccessError, asOf } from "#data/as-of-view.ts";
import { MarketFeatureCache, isStrongMember, marketDay, strongMembersOn } from "#features/market.ts";
import { strongPortfolio } from "#replay/reference-pool.ts";
import { bar, sec } from "../../data/test/helpers.ts";
import { scenario } from "../../replay/test/fixtures.ts";

const DAYS: IsoDate[] = ["2025-03-03", "2025-03-04", "2025-03-05", "2025-03-06"];
const [DM1, D0, D1] = ["2025-03-04", "2025-03-05", "2025-03-06"] as [IsoDate, IsoDate, IsoDate];
const flat = (c: number, pc: number) => ({ o: c, h: c, l: c, c, pc });

const CODES = ["sh600010", "sh600020", "sh600030", "sh600040", "sh600050", "sh600060", "sh600070", "sh600080", "sz300750"];

function rows(): DailyBar[] {
  return [
    // A: limit-up close on DM1 and D0 (not one-word), limit-up again on D1 -> 3 boards.
    bar("sh600010", DM1, { o: 10200, h: 11000, l: 10100, c: 11000, pc: 10000 }),
    bar("sh600010", D0, { o: 11500, h: 12100, l: 11400, c: 12100, pc: 11000 }),
    bar("sh600010", D1, { o: 12500, h: 13310, l: 12400, c: 13310, pc: 12100 }),
    // E: limit-up close on D0 (not one-word), +2% on D1.
    bar("sh600050", D0, { o: 10300, h: 11000, l: 10300, c: 11000, pc: 10000 }),
    bar("sh600050", D1, { o: 11100, h: 11300, l: 11000, c: 11220, pc: 11000 }),
    // B one-word limit-up, C broken board closing +5%, D limit-down, F -1%, G suspended.
    bar("sh600020", D1, flat(11000, 10000)),
    bar("sh600030", D1, { o: 10000, h: 11000, l: 10000, c: 10500, pc: 10000 }),
    bar("sh600040", D1, { o: 9500, h: 9500, l: 9000, c: 9000, pc: 10000 }),
    bar("sh600060", D1, { o: 10000, h: 10000, l: 9900, c: 9900, pc: 10000 }),
    bar("sh600070", D1, { ...flat(10000, 10000), v: 0, s: "SUSPENDED" }),
    // H risk-warned limit-up and I ChiNext limit-up are outside the universe.
    bar("sh600080", D1, { o: 10000, h: 10500, l: 10000, c: 10500, pc: 10000, rw: true }),
    bar("sz300750", D1, { o: 10000, h: 12000, l: 10000, c: 12000, pc: 10000 }),
  ];
}

function marketStore(last: IsoDate = D1) {
  return scenario(rows().filter((b) => b.date <= last), {
    securities: CODES.map((c) => sec(c)),
    days: DAYS.filter((d) => d <= last),
  });
}

test("market features count only the eligible universe", () => {
  const { prevStrongReturn, ...rest } = marketDay(asOf(marketStore(), D1));
  assert.deepEqual(rest, {
    date: D1, universe: 6, limitUp: 2, limitDown: 1, oneWord: 1, broken: 1, brokenRate: 1 / 3,
    maxHeight: 3, breadth: 4 / 6, prevStrongCount: 2,
  });
  assert.ok(Math.abs(prevStrongReturn! - 0.06) < 1e-12);
});

test("an earlier date can be asked of a later view", () => {
  const v = asOf(marketStore(), D1);
  assert.deepEqual(strongMembersOn(v, D0), ["sh600010", "sh600050"]);
  assert.equal(isStrongMember(v, "sh600010", D0), true);
  assert.equal(isStrongMember(v, "sh600020", D1), false); // one-word
  assert.equal(isStrongMember(v, "sh600030", D1), false); // broken board
  assert.deepEqual(marketDay(v, D0), marketDay(asOf(marketStore(D0), D0)));
  assert.throws(() => marketDay(v, "2025-03-02"), RangeError);
});

test("the first day has no previous strong portfolio", () => {
  const f = marketDay(asOf(marketStore(), "2025-03-03"));
  assert.equal(f.prevStrongReturn, null);
  assert.equal(f.prevStrongCount, 0);
  assert.equal(f.universe, 0);
  assert.equal(f.brokenRate, null);
  assert.equal(f.breadth, null);
});

test("strong portfolio in replay is the same rule", () => {
  const v = asOf(marketStore(), D0);
  assert.deepEqual(strongPortfolio(v), strongMembersOn(v, D0));
  assert.deepEqual(strongPortfolio(v), ["sh600010", "sh600050"]);
});

test("cache returns identical objects for the same date and never reads ahead", () => {
  const cache = new MarketFeatureCache(marketStore());
  assert.deepEqual(cache.get(D1), cache.get(D1));
  assert.equal(cache.get(D1), cache.get(D1));
  const early = new MarketFeatureCache(marketStore(D0));
  assert.equal(early.get(D0).prevStrongCount, 1); // A was strong on DM1
  assert.throws(() => early.get(D1), FutureDataAccessError);
  assert.deepEqual(cache.get(D0), early.get(D0));
});
