import test from "node:test";
import assert from "node:assert/strict";
import { AUCTION_INDICES, limitUpPrice, readAuction } from "../auction-look.mjs";

const q = (symbol, { open = null, last = open, previousClose = 10, quality = "current" } = {}) => ({ symbol, open, last, previousClose, quality });
function quotesOf(bySymbol) {
  const asked = [];
  return {
    asked,
    quotes: async (symbols) => {
      asked.push(symbols);
      return { quotes: symbols.map((symbol) => bySymbol[symbol] ?? q(symbol, { quality: "missing" })) };
    },
  };
}
const indices = (open) => Object.fromEntries(AUCTION_INDICES.map(([symbol]) => [symbol, q(symbol, { open, last: open ?? 3010, previousClose: 3000 })]));
const member = (symbol, name = "甲", streak = 1) => ({ symbol, name, streak });

test("the limit-up price by board and ST, rounded to the cent", () => {
  assert.equal(limitUpPrice("sh600001", "甲", 10.01), 11.01);
  assert.equal(limitUpPrice("sz002001", "甲", 7.35), 8.09);
  assert.equal(limitUpPrice("sz300001", "乙", 10), 12);
  assert.equal(limitUpPrice("sh688001", "乙", 25.55), 30.66);
  assert.equal(limitUpPrice("sz000001", "*ST丙", 3.33), 3.5);
  assert.equal(limitUpPrice("sz000001", "丙", 0), null);
});

test("after 9:25 the auction is read from opening prices: average, up, down, flat and 一字", async () => {
  const source = quotesOf({
    ...indices(3030),
    sh600001: q("sh600001", { open: 11, previousClose: 10 }),
    sz000002: q("sz000002", { open: 10.2, last: 10.6 }),
    sz000003: q("sz000003", { open: 9.9 }),
    sz000004: q("sz000004", { open: 10 }),
  });
  const { auction, complete, missing } = await readAuction({ quotes: source.quotes, members: ["sh600001", "sz000002", "sz000003", "sz000004"].map((s) => member(s)), date: "2026-12-04" });
  assert.deepEqual(auction.indices.map((index) => [index.name, Math.round(index.changePercent * 1e9) / 1e9, index.settled]), [["上证指数", 1, true], ["深证成指", 1, true], ["创业板指", 1, true]]);
  const { avg, ...rest } = auction.yesterday;
  assert.deepEqual(rest, { date: "2026-12-04", count: 4, quoted: 4, up: 2, down: 1, flat: 1, sealed: 1, settled: true });
  assert.ok(Math.abs(avg - (10 + 2 - 1 + 0) / 4) < 1e-9);
  assert.deepEqual([complete, missing], [true, []]);
});

test("before 9:25 the live price stands in and the figures say they are not settled", async () => {
  const source = quotesOf({ ...indices(null), sh600001: q("sh600001", { open: null, last: 10.5 }) });
  const { auction, complete, missing } = await readAuction({ quotes: source.quotes, members: [member("sh600001")], date: "2026-12-04" });
  assert.deepEqual(auction.indices.map((index) => index.settled), [false, false, false]);
  assert.ok(Math.abs(auction.indices[0].changePercent - (3010 / 3000 - 1) * 100) < 1e-9);
  assert.deepEqual([auction.yesterday.settled, auction.yesterday.sealed, auction.yesterday.up], [false, null, 1]);
  assert.equal(complete, false);
  assert.ok(missing.includes("指数的竞价"));
});

test("a stock without a quote of today is left out and said; no members, no yesterday block", async () => {
  const source = quotesOf({ ...indices(3030), sh600001: q("sh600001", { open: 10.5 }), sh600002: q("sh600002", { open: 10.5, quality: "stale" }) });
  const one = await readAuction({ quotes: source.quotes, members: [member("sh600001"), member("sh600002")], date: "2026-12-04" });
  assert.deepEqual([one.auction.yesterday.count, one.auction.yesterday.quoted, one.complete], [2, 1, true], "said, not waited for");
  assert.deepEqual(one.missing, ["1 只没有报价"]);
  const none = await readAuction({ quotes: source.quotes, members: null, date: "2026-12-04" });
  assert.equal(none.auction.yesterday, null);
  assert.deepEqual(none.missing, ["上一交易日的涨停池"]);
});

test("more than 100 members are quoted in requests of at most 100", async () => {
  const members = Array.from({ length: 130 }, (_, i) => member(`sz${String(i + 1).padStart(6, "0")}`));
  const source = quotesOf(indices(3030));
  await readAuction({ quotes: source.quotes, members, date: "2026-12-04" });
  assert.deepEqual(source.asked.map((symbols) => symbols.length), [3, 100, 30]);
});
